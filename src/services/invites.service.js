'use strict'

const { DocumentInvite } = require('../models/DocumentInvite')
const { DocumentMember } = require('../models/DocumentMember')

function isDuplicateKeyError(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 11_000
  )
}

/**
 * Materialises every pending invitation for a newly registered / signed-in
 * email into a real membership, then deletes the invite rows.
 *
 * Membership is written before the invite is removed, so a crash in between is
 * safe: replaying the same invite upserts the same row instead of failing.
 *
 * @param {unknown} userId
 * @param {string} email
 * @returns {Promise<number>} how many invitations were accepted
 */
async function acceptPendingInvites(userId, email) {
  const normalized = String(email ?? '')
    .trim()
    .toLowerCase()
  if (!normalized) return 0

  const invites = await DocumentInvite.find({ email: normalized }).lean()
  if (invites.length === 0) return 0

  for (const invite of invites) {
    try {
      await DocumentMember.updateOne(
        { docId: invite.docId, userId },
        { $setOnInsert: { docId: invite.docId, userId, role: invite.role } },
        { upsert: true },
      )
    } catch (error) {
      // Two concurrent sign-ins may race on the unique (docId, userId) index.
      if (!isDuplicateKeyError(error)) throw error
    }
  }

  await DocumentInvite.deleteMany({ _id: { $in: invites.map((invite) => invite._id) } })
  return invites.length
}

module.exports = { acceptPendingInvites }
