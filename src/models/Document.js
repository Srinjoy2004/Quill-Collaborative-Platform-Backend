'use strict'

const { Schema, model } = require('mongoose')

/**
 * Document metadata. The actual collaborative content lives in the Yjs update
 * log / snapshots (later layer); `previewText` is a plain-text projection the
 * client sends so the list and search stay useful without parsing Yjs state.
 */
const documentSchema = new Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
      default: 'Untitled document',
    },
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    previewText: { type: String, default: '', maxlength: 2000 },
  },
  {
    timestamps: true,
    versionKey: false,
  },
)

// Kept for future full-text search; the list endpoint currently uses a
// case-insensitive regex so partial words match too.
documentSchema.index({ title: 'text', previewText: 'text' })

const Document = model('Document', documentSchema)

module.exports = { Document }
