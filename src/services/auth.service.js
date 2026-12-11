'use strict'

const { User } = require('../models/User')
const { Session } = require('../models/Session')
const { ApiError } = require('../utils/ApiError')
const { hashPassword, verifyPassword } = require('../auth/password')
const { signAccessToken } = require('../auth/jwt')
const {
  createRefreshToken,
  hashRefreshToken,
  refreshTokenExpiresAt,
} = require('../auth/tokens')
const { toPublicUser } = require('../serializers/user')
const { acceptPendingInvites } = require('./invites.service')

/**
 * Hashing a dummy password when the account does not exist keeps login timing
 * roughly constant, so the endpoint cannot be used to enumerate emails.
 */
let dummyHashPromise = null
function getDummyHash() {
  dummyHashPromise ??= hashPassword('quill-timing-attack-placeholder')
  return dummyHashPromise
}

function isDuplicateKeyError(error) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 11_000
  )
}

/**
 * @param {import('mongoose').HydratedDocument<any>} user
 * @param {{ userAgent?: string | null, ip?: string | null }} context
 */
async function issueTokens(user, context) {
  const refreshToken = createRefreshToken()

  const session = await Session.create({
    userId: user._id,
    tokenHash: hashRefreshToken(refreshToken),
    expiresAt: refreshTokenExpiresAt(),
    userAgent: context.userAgent ?? null,
    ip: context.ip ?? null,
  })

  const accessToken = signAccessToken({
    sub: String(user._id),
    sid: String(session._id),
  })

  return { user: toPublicUser(user), accessToken, refreshToken }
}

/**
 * @param {{ name: string, email: string, password: string }} input
 * @param {{ userAgent?: string | null, ip?: string | null }} context
 */
async function register(input, context) {
  const passwordHash = await hashPassword(input.password)

  try {
    const user = await User.create({
      name: input.name.trim(),
      email: input.email.toLowerCase(),
      passwordHash,
    })

    // Pending document invitations are claimed as soon as the account exists.
    await acceptPendingInvites(user._id, user.email)
    return await issueTokens(user, context)
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw ApiError.conflict('An account with this email already exists.', 'EMAIL_TAKEN')
    }
    throw error
  }
}

/**
 * @param {{ email: string, password: string }} input
 * @param {{ userAgent?: string | null, ip?: string | null }} context
 */
async function login(input, context) {
  const user = await User.findOne({ email: input.email.toLowerCase() }).select('+passwordHash')

  if (!user) {
    // Spend the same amount of time as a real verification.
    await verifyPassword(await getDummyHash(), input.password)
    throw new ApiError(401, 'Invalid email or password.', 'INVALID_CREDENTIALS')
  }

  const valid = await verifyPassword(user.passwordHash, input.password)
  if (!valid) {
    throw new ApiError(401, 'Invalid email or password.', 'INVALID_CREDENTIALS')
  }

  // Covers invitations created between sign-up and the first login (for
  // example after a database restore) at no real cost.
  await acceptPendingInvites(user._id, user.email)
  return issueTokens(user, context)
}

/** Rotates the refresh token: the presented one is revoked and replaced. */
async function refresh(rawToken, context) {
  const session = await Session.findOne({ tokenHash: hashRefreshToken(rawToken) })

  if (!session || session.expiresAt.getTime() <= Date.now()) {
    if (session) await session.deleteOne()
    throw ApiError.unauthorized(
      'Your session has expired. Please sign in again.',
      'SESSION_EXPIRED',
    )
  }

  const user = await User.findById(session.userId)
  if (!user) {
    await session.deleteOne()
    throw ApiError.unauthorized(
      'Your session is no longer valid. Please sign in again.',
      'SESSION_EXPIRED',
    )
  }

  await session.deleteOne()
  return issueTokens(user, context)
}

/** Read-only lookup used by the auth middleware for silent access-token renewal. */
async function findValidSession(rawToken) {
  const session = await Session.findOne({ tokenHash: hashRefreshToken(rawToken) })

  if (!session) return null

  if (session.expiresAt.getTime() <= Date.now()) {
    await session.deleteOne()
    return null
  }

  return { id: String(session._id), userId: String(session.userId) }
}

async function logout(rawToken) {
  if (!rawToken) return
  await Session.deleteMany({ tokenHash: hashRefreshToken(rawToken) })
}

/**
 * Updates the signed-in user's profile. Only the supplied fields change.
 *
 * @param {string} userId
 * @param {{ name?: string, avatarUrl?: string | null }} input
 */
async function updateProfile(userId, input) {
  const updates = {}

  if (input.name !== undefined) updates.name = input.name
  if (input.avatarUrl !== undefined) updates.avatarUrl = input.avatarUrl

  const user = await User.findByIdAndUpdate(
    userId,
    { $set: updates },
    { returnDocument: 'after', runValidators: true },
  )

  if (!user) {
    throw ApiError.notFound('User not found.', 'USER_NOT_FOUND')
  }

  return toPublicUser(user)
}

/**
 * Changes the password after verifying the current one, then revokes every
 * other session so stolen refresh tokens stop working. The session that made
 * the change stays valid.
 *
 * @param {string} userId
 * @param {{ currentPassword: string, newPassword: string }} input
 * @param {string} currentSessionId
 */
async function changePassword(userId, input, currentSessionId) {
  const user = await User.findById(userId).select('+passwordHash')

  if (!user) {
    throw ApiError.notFound('User not found.', 'USER_NOT_FOUND')
  }

  const valid = await verifyPassword(user.passwordHash, input.currentPassword)
  if (!valid) {
    throw new ApiError(401, 'Current password is incorrect.', 'INVALID_PASSWORD')
  }

  user.passwordHash = await hashPassword(input.newPassword)
  await user.save()

  await Session.deleteMany({ userId, _id: { $ne: currentSessionId } })
}

module.exports = {
  register,
  login,
  refresh,
  findValidSession,
  logout,
  updateProfile,
  changePassword,
}
