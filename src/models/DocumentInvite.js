'use strict'

const { Schema, model } = require('mongoose')

const INVITE_ROLES = ['editor', 'commenter', 'viewer']

/**
 * A pending invitation for an email address that has no account yet. Once the
 * person registers (or signs in), `acceptPendingInvites` turns every matching
 * row into a real `document_members` entry.
 */
const documentInviteSchema = new Schema(
  {
    docId: { type: Schema.Types.ObjectId, ref: 'Document', required: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    role: { type: String, enum: INVITE_ROLES, required: true },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    emailStatus: {
      type: String,
      enum: ['pending', 'sent', 'failed'],
      default: 'pending',
    },
    emailSentAt: { type: Date, default: null },
    emailAttempts: { type: Number, default: 0 },
    emailError: { type: String, default: null },
  },
  {
    timestamps: { createdAt: true, updatedAt: true },
    versionKey: false,
  },
)

documentInviteSchema.index({ docId: 1, email: 1 }, { unique: true })
documentInviteSchema.index({ email: 1 })

const DocumentInvite = model('DocumentInvite', documentInviteSchema, 'document_invites')

module.exports = { DocumentInvite, INVITE_ROLES }
