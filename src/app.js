'use strict'

const cookieParser = require('cookie-parser')
const cors = require('cors')
const express = require('express')
const helmet = require('helmet')
const pinoHttp = require('pino-http')

const { env, isProduction, isTest } = require('./config/env')
const { errorHandler } = require('./middleware/errorHandler')
const { notFound } = require('./middleware/notFound')
const { apiRouter } = require('./routes')
const { ApiError } = require('./utils/ApiError')
const { logger } = require('./utils/logger')

const allowedOrigins = env.CLIENT_ORIGIN.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

function createApp() {
  const app = express()

  app.disable('x-powered-by')

  // Behind nginx/Render the client IP arrives in X-Forwarded-For.
  if (isProduction) {
    app.set('trust proxy', 1)
  }

  app.use(helmet())

  app.use(
    cors({
      origin(origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) {
          callback(null, true)
          return
        }
        callback(ApiError.forbidden('Origin not allowed.', 'ORIGIN_NOT_ALLOWED'))
      },
      credentials: true,
    }),
  )

  app.use(express.json({ limit: '1mb' }))
  app.use(cookieParser())

  app.use(
    pinoHttp({
      logger,
      autoLogging: !isTest,
    }),
  )

  app.get('/api/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      uptime: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    })
  })

  app.use('/api', apiRouter)

  app.use(notFound)
  app.use(errorHandler)

  return app
}

module.exports = { createApp }
