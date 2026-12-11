'use strict'

const { signAccessToken, verifyAccessToken } = require('./jwt')
const {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  clearAuthCookies,
  setAccessCookie,
} = require('./cookies')
const { User } = require('../models/User')
const { Session } = require('../models/Session')
const { findValidSession } = require('../services/auth.service')
const { toPublicUser } = require('../serializers/user')
const { ApiError } = require('../utils/ApiError')

/**
 * Requires a signed-in user.
 *
 * 1. Accepts a valid `access` cookie.
 * 2. If it is missing or expired but a valid refresh session exists, mints a
 *    new access cookie on the fly (silent renewal) so the frontend never has to
 *    call `/auth/refresh` itself.
 * 3. Otherwise clears stale cookies and responds 401.
 *
 * On success the user is available as `req.auth.user`.
 */
async function requireAuth(req, res, next) {
  try {
    const accessToken = req.cookies?.[ACCESS_COOKIE]

    if (accessToken) {
      const payload = verifyAccessToken(accessToken)

      if (payload) {
        // The token also carries its session id, so logging out revokes the
        // access token immediately instead of waiting for it to expire.
        const sessionAlive = await Session.exists({
          _id: payload.sid,
          userId: payload.sub,
          expiresAt: { $gt: new Date() },
        })

        if (sessionAlive) {
          const user = await User.findById(payload.sub)

          if (user) {
            req.auth = { user: toPublicUser(user), via: 'access', sessionId: payload.sid }
            next()
            return
          }
        }
      }
    }

    const refreshToken = req.cookies?.[REFRESH_COOKIE]

    if (refreshToken) {
      const session = await findValidSession(refreshToken)

      if (session) {
        const user = await User.findById(session.userId)

        if (user) {
          setAccessCookie(res, signAccessToken({ sub: String(user._id), sid: session.id }))
          req.auth = { user: toPublicUser(user), via: 'refresh', sessionId: session.id }
          next()
          return
        }
      }

      clearAuthCookies(res)
    }

    throw ApiError.unauthorized()
  } catch (error) {
    next(error)
  }
}

module.exports = { requireAuth }
