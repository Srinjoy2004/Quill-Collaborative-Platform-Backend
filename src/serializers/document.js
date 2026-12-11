'use strict'

/**
 * The exact shapes the frontend expects (`DocumentSummary`, `Member`).
 */

function toIsoString(value) {
  return new Date(value).toISOString()
}

/**
 * @param {{ _id: unknown, title: string, previewText?: string | null,
 *           createdAt: Date, updatedAt: Date }} doc
 * @param {string} role
 * @param {{ _id: unknown, name: string } | null | undefined} owner
 */
function toDocumentSummary(doc, role, owner) {
  const ownerDoc = owner && owner.name ? owner : null

  return {
    id: String(doc._id),
    title: doc.title,
    role,
    previewText: doc.previewText ? doc.previewText : null,
    createdAt: toIsoString(doc.createdAt),
    updatedAt: toIsoString(doc.updatedAt),
    owner: ownerDoc ? { id: String(ownerDoc._id), name: ownerDoc.name } : null,
  }
}

/**
 * @param {{ userId: { _id: unknown, name: string, email: string,
 *                     avatarUrl?: string | null }, role: string }} member
 */
function toMember(member) {
  const user = member.userId

  return {
    userId: String(user._id),
    name: user.name,
    email: user.email,
    role: member.role,
    avatarUrl: user.avatarUrl ?? null,
  }
}

module.exports = { toDocumentSummary, toMember }
