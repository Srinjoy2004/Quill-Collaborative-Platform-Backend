'use strict'

const { env, isProduction } = require('../config/env')

const ACCESS_COOKIE = 'access'
const REFRESH_COOKIE = 'refresh'

/**
 * The refresh cookie is scoped to `/api` rather than `/api/auth` so any API
 * request can silently mint a fresh access token. That is what keeps a
 * 15-minute access token from logging the user out mid-session.
 */
const REFRESH_COOKIE_PATH = '/api'

function cookieOptions(path, maxAgeMs) {
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path,
    maxAge: maxAgeMs,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  }
}

/** @param {import('express').Response} res */
function setAccessCookie(res, token) {
  res.cookie(
    ACCESS_COOKIE,
    token,
    cookieOptions('/', env.ACCESS_TOKEN_TTL_MINUTES * 60 * 1000),
  )
}

/** @param {import('express').Response} res */
function setRefreshCookie(res, token) {
  res.cookie(
    REFRESH_COOKIE,
    token,
    cookieOptions(REFRESH_COOKIE_PATH, env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000),
  )
}

/** @param {import('express').Response} res */
function clearAuthCookies(res) {
  const access = {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax',
    path: '/',
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  }
  const refresh = { ...access, path: REFRESH_COOKIE_PATH }

  res.clearCookie(ACCESS_COOKIE, access)
  res.clearCookie(REFRESH_COOKIE, refresh)
}

module.exports = {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  REFRESH_COOKIE_PATH,
  setAccessCookie,
  setRefreshCookie,
  clearAuthCookies,
}
