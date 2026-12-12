'use strict'

const { Schema, model } = require('mongoose')

/**
 * A user-created named history point.
 *
 * `contentJSON` is the authoritative Tiptap/ProseMirror document, `previewHtml`
 * is the rendered preview and `previewText` a short plain-text snippet for the
 * history list. Restoring is a content replacement performed by the client
 * inside the collaborative Yjs document (see PLAN.md §7).
 */
const versionSchema = new Schema(
  {
    docId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    previewHtml: { type: String, default: '', maxlength: 500_000 },
    previewText: { type: String, default: '', maxlength: 2000 },
    contentJSON: { type: Schema.Types.Mixed, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  },
)

versionSchema.index({ docId: 1, createdAt: -1 })

const Version = model('Version', versionSchema, 'versions')

module.exports = { Version }
