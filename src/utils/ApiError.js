'use strict'

/**
 * An error that is safe to send to the client as-is.
 * Anything else that reaches the error handler becomes a generic 500.
 */
class ApiError extends Error {
  /**
   * @param {number} status HTTP status code
   * @param {string} message Safe, human-readable message
   * @param {string} [code] Machine-readable error code
   * @param {{ path: string, message: string }[]} [details] Field-level errors
   */
  constructor(status, message, code = 'ERROR', details) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details
    Error.captureStackTrace?.(this, ApiError)
  }

  static badRequest(message, code = 'BAD_REQUEST') {
    return new ApiError(400, message, code)
  }

  static unauthorized(message = 'Not authenticated.', code = 'UNAUTHENTICATED') {
    return new ApiError(401, message, code)
  }

  static forbidden(message = 'You do not have access to this resource.', code = 'FORBIDDEN') {
    return new ApiError(403, message, code)
  }

  static notFound(message = 'Resource not found.', code = 'NOT_FOUND') {
    return new ApiError(404, message, code)
  }

  static conflict(message, code = 'CONFLICT') {
    return new ApiError(409, message, code)
  }

  static unprocessable(message, details) {
    return new ApiError(422, message, 'VALIDATION_ERROR', details)
  }
}

module.exports = { ApiError }
