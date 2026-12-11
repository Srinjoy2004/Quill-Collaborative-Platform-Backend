'use strict'

const { Router } = require('express')

const { requireAuth } = require('../auth/middleware')
const {
  REFRESH_COOKIE,
  clearAuthCookies,
  setAccessCookie,
  setRefreshCookie,
} = require('../auth/cookies')
const { authLimiter } = require('../middleware/rateLimit')
const { validateBody } = require('../middleware/validate')
const {
  registerSchema,
  loginSchema,
  updateProfileSchema,
  changePasswordSchema,
} = require('../validators/auth.schemas')
const { asyncHandler } = require('../utils/asyncHandler')
const { ApiError } = require('../utils/ApiError')
const authService = require('../services/auth.service')

const authRouter = Router()

function sessionContext(req) {
  return {
    userAgent: req.get('user-agent') ?? null,
    ip: req.ip ?? null,
  }
}

function attachAuthCookies(res, result) {
  setAccessCookie(res, result.accessToken)
  setRefreshCookie(res, result.refreshToken)
}

/** POST /api/auth/register → 201 { user } */
authRouter.post(
  '/register',
  authLimiter,
  validateBody(registerSchema),
  asyncHandler(async (req, res) => {
    const result = await authService.register(req.body, sessionContext(req))
    attachAuthCookies(res, result)
    res.status(201).json({ user: result.user })
  }),
)

/** POST /api/auth/login → 200 { user } */
authRouter.post(
  '/login',
  authLimiter,
  validateBody(loginSchema),
  asyncHandler(async (req, res) => {
    const result = await authService.login(req.body, sessionContext(req))
    attachAuthCookies(res, result)
    res.status(200).json({ user: result.user })
  }),
)

/** POST /api/auth/refresh → 200 { user } (rotates the refresh token) */
authRouter.post(
  '/refresh',
  asyncHandler(async (req, res) => {
    const refreshToken = req.cookies?.[REFRESH_COOKIE]

    if (!refreshToken) {
      throw ApiError.unauthorized()
    }

    try {
      const result = await authService.refresh(refreshToken, sessionContext(req))
      attachAuthCookies(res, result)
      res.status(200).json({ user: result.user })
    } catch (error) {
      clearAuthCookies(res)
      throw error
    }
  }),
)

/** POST /api/auth/logout → 204 */
authRouter.post(
  '/logout',
  asyncHandler(async (req, res) => {
    await authService.logout(req.cookies?.[REFRESH_COOKIE])
    clearAuthCookies(res)
    res.status(204).end()
  }),
)

/** GET /api/auth/me → 200 { user } | 401 */
authRouter.get('/me', requireAuth, (req, res) => {
  res.status(200).json({ user: req.auth.user })
})

/** PATCH /api/auth/me → 200 { user } — update name and/or avatarUrl */
authRouter.patch(
  '/me',
  requireAuth,
  validateBody(updateProfileSchema),
  asyncHandler(async (req, res) => {
    const user = await authService.updateProfile(req.auth.user.id, req.body)
    res.status(200).json({ user })
  }),
)

/** PATCH /api/auth/password → 204 — change password, revoke other sessions */
authRouter.patch(
  '/password',
  requireAuth,
  validateBody(changePasswordSchema),
  asyncHandler(async (req, res) => {
    await authService.changePassword(
      req.auth.user.id,
      req.body,
      req.auth.sessionId,
    )
    res.status(204).end()
  }),
)

module.exports = { authRouter }
