'use strict'

const encoding = require('lib0/encoding')

const Y = require('yjs')
const {
  Awareness,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} = require('y-protocols/awareness')
const { WebSocket } = require('ws')
const syncProtocol = require('y-protocols/sync')

const { env } = require('../config/env')
const { logger } = require('../utils/logger')
const persistence = require('./persistence')

const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1

/**
 * In-memory registry of open documents.
 *
 * Each entry is one `Y.Doc` + its awareness state + the sockets currently
 * attached. Updates are broadcast to peers immediately and buffered for a
 * debounced Mongo flush. A document is flushed, snapshotted and dropped from
 * memory shortly after its last connection closes.
 */
const entries = new Map()
const loading = new Map()

function encodeUpdateMessage(update) {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MESSAGE_SYNC)
  syncProtocol.writeUpdate(encoder, update)
  return encoding.toUint8Array(encoder)
}

function encodeAwarenessMessage(awareness, clientIds) {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MESSAGE_AWARENESS)
  encoding.writeVarUint8Array(encoder, encodeAwarenessUpdate(awareness, clientIds))
  return encoding.toUint8Array(encoder)
}

function broadcast(entry, payload, origin) {
  for (const conn of entry.conns) {
    if (conn === origin || conn.closed) continue
    if (conn.ws.readyState !== WebSocket.OPEN) continue
    conn.send(payload)
  }
}

function clearFlushTimer(entry) {
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer)
    entry.flushTimer = null
  }
}

function clearEvictionTimer(entry) {
  if (entry.evictTimer) {
    clearTimeout(entry.evictTimer)
    entry.evictTimer = null
  }
}

/** Serializes persistence work per document. Failures are logged, not thrown. */
function enqueueWrite(entry, task) {
  entry.writeChain = entry.writeChain.then(async () => {
    try {
      await task()
    } catch (error) {
      entry.lastError = error
      logger.error({ err: error, docId: entry.docId }, 'Realtime persistence failed')
    }
  })
  return entry.writeChain
}

function flushAndMaybeCompact(entry) {
  return enqueueWrite(entry, async () => {
    await persistence.flushPending(entry)
    if (persistence.shouldCompact(entry)) {
      await persistence.takeSnapshot(entry)
    }
  })
}

function scheduleFlush(entry) {
  if (entry.flushTimer || entry.closed) return
  entry.flushTimer = setTimeout(() => {
    entry.flushTimer = null
    void flushAndMaybeCompact(entry)
  }, env.FLUSH_INTERVAL_MS)
  entry.flushTimer.unref?.()
}

/** Writes every buffered update, including updates that arrived mid-flush. */
async function drain(entry) {
  clearFlushTimer(entry)

  let rounds = 0
  do {
    await flushAndMaybeCompact(entry)
    rounds += 1
  } while (entry.pending.length > 0 && rounds < 20)
}

async function loadEntry(docId) {
  const ydoc = new Y.Doc()
  const { seq, snapshotSeq } = await persistence.loadState(docId, ydoc)
  const awareness = new Awareness(ydoc)
  // The server is a relay, not a participant; do not expose a phantom user in
  // every client's presence list.
  awareness.setLocalState(null)

  const entry = {
    docId,
    ydoc,
    awareness,
    seq,
    snapshotSeq,
    conns: new Set(),
    pending: [],
    writeChain: Promise.resolve(),
    flushTimer: null,
    evictTimer: null,
    updatesSinceSnapshot: 0,
    snapshotDirty: false,
    closed: false,
    lastError: null,
  }

  entry.updateHandler = (update, origin) => {
    if (entry.closed) return
    entry.pending.push(update)
    scheduleFlush(entry)
    broadcast(entry, encodeUpdateMessage(update), origin)
  }

  entry.awarenessHandler = ({ added, updated, removed }, origin) => {
    const changed = added.concat(updated, removed)
    if (changed.length === 0) return
    broadcast(entry, encodeAwarenessMessage(entry.awareness, changed), origin)
  }

  // Attach only after the initial replay so loading does not create a flush.
  ydoc.on('update', entry.updateHandler)
  awareness.on('update', entry.awarenessHandler)

  return entry
}

/**
 * @param {string} docId
 * @returns {Promise<object>}
 */
async function getEntry(docId) {
  const key = String(docId)

  const existing = entries.get(key)
  if (existing) return existing

  const inFlight = loading.get(key)
  if (inFlight) return inFlight

  const promise = loadEntry(key)
  loading.set(key, promise)

  try {
    const entry = await promise
    entries.set(key, entry)
    return entry
  } finally {
    if (loading.get(key) === promise) loading.delete(key)
  }
}

/** Keeps an active document in memory (cancels any pending eviction). */
function touch(entry) {
  clearEvictionTimer(entry)
}

function scheduleEviction(entry) {
  if (entry.closed || entry.evictTimer || entry.conns.size > 0) return
  entry.evictTimer = setTimeout(() => {
    entry.evictTimer = null
    void evictEntry(entry)
  }, env.DOC_EVICT_MS)
  entry.evictTimer.unref?.()
}

async function evictEntry(entry) {
  if (entry.closed || entries.get(entry.docId) !== entry || entry.conns.size > 0) {
    return
  }

  entry.lastError = null
  await drain(entry)
  await enqueueWrite(entry, () => persistence.takeSnapshot(entry))
  await entry.writeChain

  if (entry.lastError) {
    scheduleEviction(entry)
    return
  }

  // A client may have reconnected while the final flush was running.
  if (entry.conns.size > 0) return

  destroyEntry(entry)
}

function destroyEntry(entry) {
  entry.closed = true
  clearFlushTimer(entry)
  clearEvictionTimer(entry)

  entry.ydoc.off('update', entry.updateHandler)
  entry.awareness.off('update', entry.awarenessHandler)

  try {
    entry.awareness.destroy()
  } catch {
    // Awareness teardown is best-effort.
  }
  entry.ydoc.destroy()

  if (entries.get(entry.docId) === entry) entries.delete(entry.docId)
}

/**
 * Removes a closed socket from its document and drops the awareness state the
 * socket owned, so cursors and the presence list do not leak ghost users.
 */
function cleanupConnection(conn) {
  if (conn.closed) return
  conn.closed = true

  const entry = conn.entry
  entry.conns.delete(conn)

  if (conn.awarenessClientIds.size > 0) {
    try {
      removeAwarenessStates(
        entry.awareness,
        Array.from(conn.awarenessClientIds),
        conn,
      )
    } catch (error) {
      logger.debug({ err: error, docId: entry.docId }, 'Awareness cleanup failed')
    }
  }

  if (entry.conns.size === 0) scheduleEviction(entry)
}

/** Discards a document from memory without writing anything (used on delete). */
function discardDocument(docId) {
  const key = String(docId)
  const entry = entries.get(key)
  if (!entry) return

  entry.closed = true
  clearFlushTimer(entry)
  clearEvictionTimer(entry)

  for (const conn of entry.conns) {
    conn.closed = true
    conn.close(4404, 'Document deleted')
  }
  entry.conns.clear()

  destroyEntry(entry)
}

/**
 * Graceful shutdown: close every socket, flush + snapshot each open document,
 * then drop it from memory. Returns after all persistence work settles.
 */
async function flushAllAndDestroy(reason = 'Server shutting down') {
  const all = Array.from(entries.values())

  await Promise.all(
    all.map(async (entry) => {
      for (const conn of entry.conns) {
        conn.closed = true
        conn.close(1001, reason)
      }
      entry.conns.clear()

      clearFlushTimer(entry)
      clearEvictionTimer(entry)
      entry.lastError = null

      await drain(entry)
      await enqueueWrite(entry, () => persistence.takeSnapshot(entry))
      await entry.writeChain

      if (entry.lastError) {
        logger.error(
          { docId: entry.docId },
          'Document could not be fully flushed during shutdown',
        )
        return
      }

      destroyEntry(entry)
    }),
  )
}

function loadedDocumentCount() {
  return entries.size
}

module.exports = {
  getEntry,
  touch,
  scheduleEviction,
  cleanupConnection,
  discardDocument,
  flushAllAndDestroy,
  loadedDocumentCount,
}
