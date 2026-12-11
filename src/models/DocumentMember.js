'use strict'

const { Schema, model } = require('mongoose')

const ROLES = ['owner', 'editor', 'commenter', 'viewer']

/**
 * One row per user with access to a document. The owner also has a row with
 * role `owner`, so every permission check can go through the same lookup.
 */
const documentMemberSchema = new Schema(
  {
    docId: { type: Schema.Types.ObjectId, ref: 'Document', required: true, index: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    role: { type: String, enum: ROLES, required: true },
  },
  {
    timestamps: { createdAt: true, updatedAt: true },
    versionKey: false,
  },
)

documentMemberSchema.index({ docId: 1, userId: 1 }, { unique: true })

const DocumentMember = model('DocumentMember', documentMemberSchema, 'document_members')

module.exports = { DocumentMember, ROLES }
