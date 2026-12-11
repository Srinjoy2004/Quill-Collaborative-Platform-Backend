'use strict'

const argon2 = require('argon2')

/**
 * Argon2id parameters from the OWASP baseline (19 MiB, 2 iterations, 1 lane).
 * Bump these as hardware gets faster.
 */
const HASH_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
}

/** @param {string} password */
function hashPassword(password) {
  return argon2.hash(password, HASH_OPTIONS)
}

/**
 * @param {string} hash
 * @param {string} password
 * @returns {Promise<boolean>}
 */
async function verifyPassword(hash, password) {
  try {
    return await argon2.verify(hash, password)
  } catch {
    return false
  }
}

module.exports = { hashPassword, verifyPassword }
