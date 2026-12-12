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

/**
 * @param {{ _id: unknown, email: string, role: string, createdAt: Date,
 *           invitedBy?: { _id: unknown, name: string } | unknown }} invite
 */
function toInvite(invite) {
  const inviter =
    invite.invitedBy && typeof invite.invitedBy === 'object' && invite.invitedBy.name
      ? invite.invitedBy
      : null

  return {
    id: String(invite._id),
    email: invite.email,
    role: invite.role,
    invitedBy: inviter ? { id: String(inviter._id), name: inviter.name } : null,
    emailStatus: invite.emailStatus ?? 'pending',
    emailSentAt: invite.emailSentAt ? toIsoString(invite.emailSentAt) : null,
    createdAt: toIsoString(invite.createdAt),
  }
}

function versionAuthor(version) {
  const author = version.createdBy

  if (author && typeof author === 'object' && author.name) {
    return { id: String(author._id), name: author.name }
  }

  return { id: author ? String(author) : '', name: 'Unknown' }
}

/**
 * History-list shape (`VersionSummary`): no document content.
 *
 * @param {{ _id: unknown, name: string, previewText?: string | null,
 *           createdAt: Date, createdBy: unknown }} version
 */
function toVersionSummary(version) {
  return {
    id: String(version._id),
    name: version.name,
    createdAt: toIsoString(version.createdAt),
    createdBy: versionAuthor(version),
    previewText: version.previewText ? version.previewText : null,
  }
}

/**
 * Full shape (`VersionDetail`) including the restorable content.
 */
function toVersionDetail(version) {
  return {
    ...toVersionSummary(version),
    previewHtml: version.previewHtml ? version.previewHtml : null,
    contentJSON: version.contentJSON ?? null,
  }
}

module.exports = {
  toDocumentSummary,
  toInvite,
  toMember,
  toVersionSummary,
  toVersionDetail,
}
