'use strict'

const { Schema, model } = require('mongoose')

/**
 * Append-only log of Yjs updates.
 *
 * Updates are commutative, so they can be merged and replayed in any order.
 * `seq` is the per-document in-memory counter that tells a snapshot which
 * updates it already covers. Updates with a higher `seq` are replayed on load.
 */
const documentUpdateSchema = new Schema(
  {
    docId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
    seq: { type: Number, required: true, min: 1 },
    update: { type: Buffer, required: true },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  },
)

documentUpdateSchema.index({ docId: 1, seq: 1 }, { unique: true })

const DocumentUpdate = model('DocumentUpdate', documentUpdateSchema, 'document_updates')

module.exports = { DocumentUpdate }
