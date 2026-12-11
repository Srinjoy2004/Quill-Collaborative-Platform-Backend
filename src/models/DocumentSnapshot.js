'use strict'

const { Schema, model } = require('mongoose')

/**
 * Compacted Yjs state for one document. The newest snapshot is the base a
 * document is loaded from; the update log only needs to keep entries with a
 * `seq` greater than the snapshot's.
 */
const documentSnapshotSchema = new Schema(
  {
    docId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
    seq: { type: Number, required: true, min: 0 },
    state: { type: Buffer, required: true },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  },
)

documentSnapshotSchema.index({ docId: 1, seq: -1 })

const DocumentSnapshot = model(
  'DocumentSnapshot',
  documentSnapshotSchema,
  'document_snapshots',
)

module.exports = { DocumentSnapshot }
