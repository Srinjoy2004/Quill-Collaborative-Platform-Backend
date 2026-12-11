'use strict'

/**
 * The exact user shape the frontend expects: `{ id, name, email, avatarUrl }`.
 *
 * @param {{ _id: unknown, name: string, email: string, avatarUrl?: string | null }} user
 */
function toPublicUser(user) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    avatarUrl: user.avatarUrl ?? null,
  }
}

module.exports = { toPublicUser }
