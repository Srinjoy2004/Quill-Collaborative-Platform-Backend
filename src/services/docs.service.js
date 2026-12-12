'use strict'

const mongoose = require('mongoose')

const { Document } = require('../models/Document')
const { DocumentInvite } = require('../models/DocumentInvite')
const { DocumentMember } = require('../models/DocumentMember')
const { DocumentSnapshot } = require('../models/DocumentSnapshot')
const { DocumentUpdate } = require('../models/DocumentUpdate')
const { User } = require('../models/User')
const { Version } = require('../models/Version')
const { discardDocument } = require('../realtime/docManager')
const { env } = require('../config/env')
const mailer = require('../mail/mailer')
const { ApiError } = require('../utils/ApiError')
const { toDocumentSummary, toInvite, toMember } = require('../serializers/document')

/** Higher number = more permission. Used for `requireRole` checks. */
const ROLE_RANK = { viewer: 1, commenter: 2, editor: 3, owner: 4 }

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function documentNotFound() {
  return ApiError.notFound('Document not found.', 'DOCUMENT_NOT_FOUND')
}

function memberNotFound() {
  return ApiError.notFound('Member not found.', 'MEMBER_NOT_FOUND')
}

function inviteNotFound() {
  return ApiError.notFound('Invitation not found.', 'INVITE_NOT_FOUND')
}

function ensureObjectId(id, errorFactory) {
  if (!mongoose.isValidObjectId(id)) throw errorFactory()
  return id
}

function assertRole(membership, minimumRole) {
  if (ROLE_RANK[membership.role] < ROLE_RANK[minimumRole]) {
    throw ApiError.forbidden(
      minimumRole === 'owner'
        ? 'Only the document owner can do that.'
        : 'You do not have permission to edit this document.',
      'INSUFFICIENT_ROLE',
    )
  }
}

/**
 * Loads a document the user may see, optionally requiring a minimum role.
 * Unknown ids → 404; existing documents the user is not a member of → 403.
 *
 * @returns {Promise<{ doc: any, membership: any }>}
 */
async function requireDocument(docId, userId, minimumRole) {
  ensureObjectId(docId, documentNotFound)

  const doc = await Document.findById(docId)
  if (!doc) throw documentNotFound()

  const membership = await DocumentMember.findOne({ docId: doc._id, userId })
  if (!membership) {
    throw ApiError.forbidden('You do not have access to this document.', 'DOCUMENT_FORBIDDEN')
  }

  if (minimumRole) assertRole(membership, minimumRole)

  return { doc, membership }
}

/** All members of a document, in the `Member` shape the frontend expects. */
async function loadMembers(docId) {
  const members = await DocumentMember.find({ docId })
    .populate('userId', 'name email avatarUrl')
    .sort({ createdAt: 1 })
    .lean()

  return members
    .filter((member) => member.userId && member.userId.name)
    .map(toMember)
}

/** Pending invitations, oldest first. */
async function loadInvites(docId) {
  const invites = await DocumentInvite.find({ docId })
    .populate('invitedBy', 'name')
    .sort({ createdAt: 1 })
    .lean()

  return invites.map(toInvite)
}

/** Sends the invitation email and records the delivery outcome on the row. */
async function deliverInviteEmail(inviteId) {
  const invite = await DocumentInvite.findById(inviteId)
    .populate('docId', 'title')
    .populate('invitedBy', 'name')
    .lean()

  if (!invite || !invite.docId) return

  const result = await mailer.sendDocumentInviteEmail({
    to: invite.email,
    inviterName: invite.invitedBy?.name ?? 'A teammate',
    documentTitle: invite.docId.title,
    role: invite.role,
    inviteUrl: `${env.APP_URL.replace(/\/+$/, '')}/d/${invite.docId._id}`,
  })

  await DocumentInvite.updateOne(
    { _id: invite._id },
    {
      $set: {
        emailStatus: result.ok ? 'sent' : 'failed',
        emailSentAt: result.ok ? new Date() : null,
        emailError: result.ok
          ? null
          : String(result.error ?? 'Unknown error').slice(0, 500),
      },
      $inc: { emailAttempts: 1 },
    },
  ).catch(() => undefined)
}

/**
 * Delivery happens after the response so a slow SMTP server cannot delay or
 * fail the invite request. The status is visible on the invite row.
 */
function queueInviteEmail(inviteId) {
  setImmediate(() => {
    void deliverInviteEmail(inviteId).catch(() => undefined)
  })
}

/**
 * Existing accounts get access immediately, so there is no invite row to track
 * delivery on. They are still notified by email, fire-and-forget.
 */
function queueDocumentSharedEmail({ to, inviterId, docId, documentTitle, role }) {
  setImmediate(() => {
    void (async () => {
      const inviter = await User.findById(inviterId).select('name').lean()
      await mailer.sendDocumentInviteEmail({
        to,
        inviterName: inviter?.name ?? 'A teammate',
        documentTitle,
        role,
        inviteUrl: `${env.APP_URL.replace(/\/+$/, '')}/d/${docId}`,
      })
    })().catch(() => undefined)
  })
}

/** The payload returned by every member-management mutation. */
async function accessPayload(docId) {
  const [members, invites] = await Promise.all([
    loadMembers(docId),
    loadInvites(docId),
  ])
  return { members, invites }
}

/**
 * Documents the user can access, newest activity first.
 *
 * @param {string} userId
 * @param {string} [search]
 */
async function listDocuments(userId, search = '') {
  const memberships = await DocumentMember.find({ userId }).lean()
  if (memberships.length === 0) return []

  const roles = new Map(memberships.map((membership) => [String(membership.docId), membership.role]))

  const query = { _id: { $in: memberships.map((membership) => membership.docId) } }

  const term = String(search ?? '').trim().slice(0, 200)
  if (term) {
    const pattern = new RegExp(escapeRegex(term), 'i')
    query.$or = [{ title: pattern }, { previewText: pattern }]
  }

  const docs = await Document.find(query)
    .sort({ updatedAt: -1 })
    .limit(200)
    .populate('ownerId', 'name')
    .lean()

  return docs.map((doc) =>
    toDocumentSummary(doc, roles.get(String(doc._id)), doc.ownerId),
  )
}

/**
 * Creates the document and its owner membership in one step.
 *
 * @param {string} userId
 * @param {{ title?: string }} input
 */
async function createDocument(userId, input) {
  const title = input.title?.trim() || 'Untitled document'

  const doc = await Document.create({ title, ownerId: userId })

  try {
    await DocumentMember.create({ docId: doc._id, userId, role: 'owner' })
  } catch (error) {
    // Do not leave an inaccessible document behind if the membership failed.
    await Document.deleteOne({ _id: doc._id })
    throw error
  }

  const owner = await User.findById(userId).select('name').lean()
  return toDocumentSummary(doc, 'owner', owner)
}

/** Metadata plus the member list (and pending invites for the owner). */
async function getDocument(userId, docId) {
  const { doc, membership } = await requireDocument(docId, userId)

  await doc.populate('ownerId', 'name')
  const [members, invites] = await Promise.all([
    loadMembers(doc._id),
    membership.role === 'owner' ? loadInvites(doc._id) : [],
  ])

  return {
    ...toDocumentSummary(doc, membership.role, doc.ownerId),
    members,
    invites,
  }
}

/**
 * Editors and owners can rename a document and update its preview text.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {{ title?: string, previewText?: string }} input
 */
async function updateDocument(userId, docId, input) {
  const { doc, membership } = await requireDocument(docId, userId, 'editor')

  const updates = {}
  if (input.title !== undefined) updates.title = input.title
  if (input.previewText !== undefined) updates.previewText = input.previewText

  const updated = await Document.findByIdAndUpdate(
    doc._id,
    { $set: updates },
    { returnDocument: 'after', runValidators: true },
  )
    .populate('ownerId', 'name')
    .lean()

  return toDocumentSummary(updated, membership.role, updated.ownerId)
}

/** Owner only. Removes membership rows, realtime state and Yjs history. */
async function deleteDocument(userId, docId) {
  const { doc } = await requireDocument(docId, userId, 'owner')

  // Drop the in-memory Y.Doc without flushing: the document is being deleted,
  // so writing its pending updates back would leave orphan rows behind.
  discardDocument(doc._id)

  await Promise.all([
    DocumentMember.deleteMany({ docId: doc._id }),
    DocumentInvite.deleteMany({ docId: doc._id }),
    DocumentUpdate.deleteMany({ docId: doc._id }),
    DocumentSnapshot.deleteMany({ docId: doc._id }),
    Version.deleteMany({ docId: doc._id }),
    Document.deleteOne({ _id: doc._id }),
  ])
}

/**
 * Any member can read the member list. Pending invitations are only exposed to
 * the owner, who is the only person able to manage them.
 */
async function listMembers(userId, docId) {
  const { doc, membership } = await requireDocument(docId, userId)

  const [members, invites] = await Promise.all([
    loadMembers(doc._id),
    membership.role === 'owner' ? loadInvites(doc._id) : [],
  ])

  return { members, invites }
}

/**
 * Owner only. Adds an existing account immediately, or stores a pending
 * invitation that is claimed when that email registers.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {{ email: string, role: string }} input
 */
async function inviteMember(userId, docId, input) {
  const { doc } = await requireDocument(docId, userId, 'owner')
  const email = input.email.trim().toLowerCase()

  const invitee = await User.findOne({ email }).select('_id').lean()

  if (invitee) {
    const existing = await DocumentMember.findOne({
      docId: doc._id,
      userId: invitee._id,
    })
    if (existing) {
      throw ApiError.conflict(
        'That person already has access to this document.',
        'ALREADY_A_MEMBER',
      )
    }

    await DocumentMember.create({ docId: doc._id, userId: invitee._id, role: input.role })
    // Drop a stale pending invite for the same address, if one exists.
    await DocumentInvite.deleteOne({ docId: doc._id, email })
    queueDocumentSharedEmail({
      to: email,
      inviterId: userId,
      docId: doc._id,
      documentTitle: doc.title,
      role: input.role,
    })
  } else {
    const existingInvite = await DocumentInvite.findOne({ docId: doc._id, email })
    if (existingInvite) {
      throw ApiError.conflict(
        'That email has already been invited to this document.',
        'ALREADY_INVITED',
      )
    }

    const invite = await DocumentInvite.create({
      docId: doc._id,
      email,
      role: input.role,
      invitedBy: userId,
    })
    queueInviteEmail(invite._id)
  }

  return accessPayload(doc._id)
}

/**
 * Owner only. The owner's own role can never be changed.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {string} memberUserId
 * @param {string} role
 */
async function updateMemberRole(userId, docId, memberUserId, role) {
  const { doc } = await requireDocument(docId, userId, 'owner')
  ensureObjectId(memberUserId, memberNotFound)

  const membership = await DocumentMember.findOne({ docId: doc._id, userId: memberUserId })
  if (!membership) throw memberNotFound()

  if (membership.role === 'owner') {
    throw ApiError.conflict(
      'The owner role cannot be changed.',
      'OWNER_ROLE_IMMUTABLE',
    )
  }

  membership.role = role
  await membership.save()

  return accessPayload(doc._id)
}

/**
 * Owner only. Revokes a pending invitation that has not been claimed yet.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {string} inviteId
 */
async function revokeInvite(userId, docId, inviteId) {
  const { doc } = await requireDocument(docId, userId, 'owner')
  ensureObjectId(inviteId, inviteNotFound)

  const deleted = await DocumentInvite.findOneAndDelete({
    _id: inviteId,
    docId: doc._id,
  })
  if (!deleted) throw inviteNotFound()

  return accessPayload(doc._id)
}

/**
 * Owner only. Re-sends a pending invitation and returns the refreshed access
 * lists, including the new delivery status.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {string} inviteId
 */
async function resendInvite(userId, docId, inviteId) {
  const { doc } = await requireDocument(docId, userId, 'owner')
  ensureObjectId(inviteId, inviteNotFound)

  const invite = await DocumentInvite.findOne({
    _id: inviteId,
    docId: doc._id,
  })
    .select('_id')
    .lean()
  if (!invite) throw inviteNotFound()

  await deliverInviteEmail(invite._id)
  return accessPayload(doc._id)
}

/**
 * Owner can remove anyone; any member can remove themselves. The owner can
 * never be removed.
 *
 * @param {string} requesterId
 * @param {string} docId
 * @param {string} memberUserId
 */
async function removeMember(requesterId, docId, memberUserId) {
  const { doc, membership: requester } = await requireDocument(docId, requesterId)
  ensureObjectId(memberUserId, memberNotFound)

  const isSelf = String(requesterId) === String(memberUserId)
  if (requester.role !== 'owner' && !isSelf) {
    throw ApiError.forbidden(
      'Only the document owner can remove other people.',
      'INSUFFICIENT_ROLE',
    )
  }

  const target = await DocumentMember.findOne({ docId: doc._id, userId: memberUserId })
  if (!target) throw memberNotFound()

  if (target.role === 'owner') {
    throw ApiError.conflict(
      'The owner cannot be removed from the document.',
      'CANNOT_REMOVE_OWNER',
    )
  }

  await target.deleteOne()
}

module.exports = {
  ROLE_RANK,
  requireDocument,
  listDocuments,
  createDocument,
  getDocument,
  updateDocument,
  deleteDocument,
  listMembers,
  inviteMember,
  updateMemberRole,
  revokeInvite,
  resendInvite,
  removeMember,
}
