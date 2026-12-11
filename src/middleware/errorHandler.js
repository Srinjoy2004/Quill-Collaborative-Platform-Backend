'use strict'

const mongoose = require('mongoose')
const { ZodError } = require('zod')

const { ApiError } = require('../utils/ApiError')
const { logger } = require('../utils/logger')

// eslint-disable-next-line no-unused-vars
function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error)
  }

  if (error instanceof ApiError) {
    return res.status(error.status).json({
      error: {
        message: error.message,
        code: error.code,
        ...(error.details ? { details: error.details } : {}),
      },
    })
  }

  if (error instanceof ZodError) {
    return res.status(422).json({
      error: {
        message: 'Validation failed.',
        code: 'VALIDATION_ERROR',
        details: error.issues.map((issue) => ({
          path: issue.path.join('.') || '(root)',
          message: issue.message,
        })),
      },
    })
  }

  if (error instanceof mongoose.Error.ValidationError) {
    return res.status(422).json({
      error: {
        message: 'Some fields are invalid.',
        code: 'VALIDATION_ERROR',
        details: Object.values(error.errors).map((issue) => ({
          path: issue.path,
          message: issue.message,
        })),
      },
    })
  }

  if (error instanceof mongoose.Error.CastError) {
    return res.status(400).json({
      error: { message: 'Invalid identifier.', code: 'INVALID_ID' },
    })
  }

  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: { message: 'Request body must be valid JSON.', code: 'MALFORMED_JSON' },
    })
  }

  if (error?.code === 11_000) {
    return res.status(409).json({
      error: { message: 'That value is already in use.', code: 'CONFLICT' },
    })
  }

  logger.error({ err: error, method: req.method, url: req.originalUrl }, 'Unhandled error')

  return res.status(500).json({
    error: { message: 'Internal server error.', code: 'INTERNAL_ERROR' },
  })
}

module.exports = { errorHandler }
