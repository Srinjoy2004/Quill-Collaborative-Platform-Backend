'use strict'

const { ApiError } = require('../utils/ApiError')

/**
 * Parses `req.body` with a Zod schema. Replaces the body with the parsed value
 * so controllers work with trimmed/lower-cased data.
 *
 * @param {import('zod').ZodType<any>} schema
 * @returns {import('express').RequestHandler}
 */
function validateBody(schema) {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body)

    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        path: issue.path.join('.') || '(root)',
        message: issue.message,
      }))
      const first = details[0]

      next(
        ApiError.unprocessable(
          first ? `Validation failed: ${first.message}` : 'Validation failed.',
          details,
        ),
      )
      return
    }

    req.body = result.data
    next()
  }
}

module.exports = { validateBody }
