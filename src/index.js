'use strict'

const { createServer } = require('node:http')

const { createApp } = require('./app')
const { env } = require('./config/env')
const { connectToDatabase, disconnectFromDatabase } = require('./db/mongoose')
const { createRealtimeServer } = require('./realtime/server')
const { logger } = require('./utils/logger')

let server = null
let realtime = null
let shuttingDown = false

async function start() {
  await connectToDatabase()

  const app = createApp()
  server = createServer(app)
  realtime = createRealtimeServer(server)

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(env.PORT, () => {
      server.off('error', reject)
      resolve()
    })
  })

  logger.info(
    { port: env.PORT, env: env.NODE_ENV, client: env.CLIENT_ORIGIN },
    `API listening on http://localhost:${env.PORT}`,
  )
}

async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true

  logger.info({ signal }, 'Shutting down…')

  const force = setTimeout(() => {
    logger.warn('Graceful shutdown timed out, forcing exit')
    process.exit(1)
  }, 10_000)
  force.unref()

  // Close websockets first so their buffered Yjs updates are flushed while
  // MongoDB is still connected.
  if (realtime) {
    await realtime.close('Server shutting down')
  }

  await new Promise((resolve) => {
    if (!server) {
      resolve()
      return
    }
    server.close(() => resolve())
    // Let idle keep-alive sockets drain immediately.
    server.closeIdleConnections?.()
  })

  await disconnectFromDatabase()
  clearTimeout(force)

  logger.info('Shutdown complete')
  process.exit(0)
}

process.on('SIGINT', () => {
  void shutdown('SIGINT')
})
process.on('SIGTERM', () => {
  void shutdown('SIGTERM')
})
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Unhandled promise rejection')
})
process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'Uncaught exception')
  void shutdown('uncaughtException')
})

start().catch((error) => {
  logger.fatal({ err: error }, 'Failed to start server')
  process.exit(1)
})
