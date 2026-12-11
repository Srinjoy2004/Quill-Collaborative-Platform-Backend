'use strict'

const mongoose = require('mongoose')

const { env } = require('../config/env')
const { logger } = require('../utils/logger')

/**
 * Connects to MongoDB Atlas.
 * Index creation is enabled so the unique constraints (email, session tokens)
 * exist on first boot. Move this to a migration step if the app ever scales.
 */
async function connectToDatabase() {
  mongoose.set('strictQuery', true)

  mongoose.connection.on('error', (error) => {
    logger.error({ err: error }, 'MongoDB connection error')
  })
  mongoose.connection.on('disconnected', () => {
    logger.warn('MongoDB connection closed')
  })

  await mongoose.connect(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10_000,
    maxPoolSize: 10,
    autoIndex: true,
  })

  logger.info(
    { database: mongoose.connection.name, host: mongoose.connection.host },
    'Connected to MongoDB',
  )
}

async function disconnectFromDatabase() {
  await mongoose.disconnect()
}

module.exports = { connectToDatabase, disconnectFromDatabase }
