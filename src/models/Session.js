'use strict'

const { Schema, model } = require('mongoose')

/**
 * One row per active refresh token. Only an HMAC of the token is stored, so a
 * database leak cannot be replayed directly. The TTL index removes expired
 * sessions automatically.
 */
const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true, unique: true },
    expiresAt: { type: Date, required: true },
    userAgent: { type: String, default: null },
    ip: { type: String, default: null },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  },
)

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })

const Session = model('Session', sessionSchema)

module.exports = { Session }
