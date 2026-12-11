'use strict'

const Y = require('yjs')

const { env } = require('../config/env')
const { Document } = require('../models/Document')
const { DocumentSnapshot } = require('../models/DocumentSnapshot')
const { DocumentUpdate } = require('../models/DocumentUpdate')
const { logger } = require('../utils/logger')

/**
 * Normalises whatever Mongo/Mongoose hands back into a plain Uint8Array.
 * `.lean()` queries return BSON `Binary` objects rather than Node Buffers.
 */
function toUint8Array(value) {
  if (!value) return new Uint8Array(0)
  if (value instanceof Uint8Array) return value
  if (typeof value.value === 'function') {
    const bytes = value.value()
    return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  }
  return new Uint8Array(value)
}

/**
 * Rebuilds a document from its newest snapshot plus every update written after
 * it. Snapshot + tail is the only load path, so a crash between flushes can at
 * most lose the last debounce window.
 *
 * @param {string} docId
 * @param {Y.Doc} ydoc
 * @returns {Promise<{ seq: number, snapshotSeq: number }>}
 */
async function loadState(docId, ydoc) {
  const snapshot = await DocumentSnapshot.findOne({ docId }).sort({ seq: -1 }).lean()

  let seq = 0
  if (snapshot) {
    Y.applyUpdate(ydoc, toUint8Array(snapshot.state))
    seq = snapshot.seq
  }

  const tail = await DocumentUpdate.find({ docId, seq: { $gt: seq } })
    .sort({ seq: 1 })
    .lean()

  for (const row of tail) {
    Y.applyUpdate(ydoc, toUint8Array(row.update))
    seq = Math.max(seq, row.seq)
  }

  return { seq, snapshotSeq: snapshot ? snapshot.seq : 0 }
}

/**
 * Merges everything buffered since the last flush into one update row. The
 * append-only log stays small because updates are merged before insert and the
 * covered prefix is removed by `takeSnapshot`.
 *
 * @param {object} entry
 * @returns {Promise<boolean>} whether anything was written
 */
async function flushPending(entry) {
  if (entry.pending.length === 0) return false

  const updates = entry.pending.splice(0)
  const merged = updates.length === 1 ? updates[0] : Y.mergeUpdates(updates)

  const seq = entry.seq + 1
  await DocumentUpdate.create({
    docId: entry.docId,
    seq,
    update: Buffer.from(merged),
  })

  entry.seq = seq
  entry.updatesSinceSnapshot += 1
  entry.snapshotDirty = true

  await Document.updateOne(
    { _id: entry.docId },
    { $set: { updatedAt: new Date() } },
  ).catch((error) => {
    // A deleted document must not break the flush loop; the orphan update rows
    // are removed by the delete cascade.
    logger.warn({ err: error, docId: entry.docId }, 'Could not touch document timestamp')
  })

  return true
}

/**
 * Compacts the live document into a snapshot and removes the update rows it
 * covers. Creating the snapshot before deleting the covered range is what makes
 * this crash-safe: at worst the same updates are replayed twice, which is
 * idempotent for Yjs.
 *
 * @param {object} entry
 * @returns {Promise<void>}
 */
async function takeSnapshot(entry) {
  if (!entry.snapshotDirty) return
  if (entry.seq === entry.snapshotSeq) {
    entry.snapshotDirty = false
    return
  }

  const state = Buffer.from(Y.encodeStateAsUpdate(entry.ydoc))
  const seq = entry.seq

  const snapshot = await DocumentSnapshot.create({
    docId: entry.docId,
    seq,
    state,
  })

  await DocumentUpdate.deleteMany({ docId: entry.docId, seq: { $lte: seq } })
  await DocumentSnapshot.deleteMany({
    docId: entry.docId,
    _id: { $ne: snapshot._id },
    seq: { $lte: seq },
  })

  entry.snapshotSeq = seq
  entry.updatesSinceSnapshot = 0
  entry.snapshotDirty = false
}

/** Whether the update log has grown enough to warrant a compaction. */
function shouldCompact(entry) {
  return entry.updatesSinceSnapshot >= env.SNAPSHOT_EVERY_UPDATES
}

module.exports = {
  loadState,
  flushPending,
  takeSnapshot,
  shouldCompact,
}
