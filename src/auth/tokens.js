'use strict'

const { createHmac, randomBytes } = require('node:crypto')

const { env } = require('../config/env')

/** 48 random bytes → 64 URL-safe characters of entropy. */
function createRefreshToken() {
  return randomBytes(48).toString('base64url')
}

/**
 * Refresh tokens are stored as an HMAC-SHA256 digest keyed with
 * REFRESH_TOKEN_SECRET, so the raw value never touches the database.
 *
 * @param {string} token
 */
function hashRefreshToken(token) {
  return createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(token).digest('hex')
}

function refreshTokenExpiresAt() {
  return new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000)
}

module.exports = { createRefreshToken, hashRefreshToken, refreshTokenExpiresAt }
