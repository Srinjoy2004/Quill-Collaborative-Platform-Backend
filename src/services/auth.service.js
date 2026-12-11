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

module.exports = {
  register,
  login,
  refresh,
  findValidSession,
  logout,
}
