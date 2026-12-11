'use strict'

const jwt = require('jsonwebtoken')

const { env } = require('../config/env')

const ISSUER = 'quill-api'
const AUDIENCE = 'quill-web'

/**
 * @param {{ sub: string, sid: string }} payload
 * @returns {string}
 */
function signAccessToken(payload) {
  return jwt.sign(payload, env.ACCESS_TOKEN_SECRET, {
    expiresIn: env.ACCESS_TOKEN_TTL_MINUTES * 60,
    issuer: ISSUER,
    audience: AUDIENCE,
  })
}

/**
 * @param {string} token
 * @returns {{ sub: string, sid: string } | null}
 */
function verifyAccessToken(token) {
  try {
    const decoded = jwt.verify(token, env.ACCESS_TOKEN_SECRET, {
      issuer: ISSUER,
      audience: AUDIENCE,
    })

    if (typeof decoded === 'string') return null

    const { sub, sid } = decoded
    if (typeof sub !== 'string' || typeof sid !== 'string') return null

    return { sub, sid }
  } catch {
    return null
  }
}

module.exports = { signAccessToken, verifyAccessToken }
