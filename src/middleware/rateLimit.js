'use strict'

const { rateLimit } = require('express-rate-limit')

const { isTest } = require('../config/env')

/**
 * Protects credential endpoints from brute force / signup abuse.
 * Disabled under NODE_ENV=test so integration tests are deterministic.
 */
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => isTest,
  handler: (_req, res) => {
    res.status(429).json({
      error: {
        message: 'Too many attempts. Please try again in a few minutes.',
        code: 'RATE_LIMITED',
      },
    })
  },
})

module.exports = { authLimiter }
