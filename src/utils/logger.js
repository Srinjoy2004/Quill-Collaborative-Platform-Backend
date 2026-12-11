'use strict'

const pino = require('pino')

const { env, isDevelopment } = require('../config/env')

/**
 * App-wide structured logger. Development pretty-prints with pino-pretty;
 * production and tests stay on newline-delimited JSON for log collectors.
 */
const logger = pino({
  level: env.LOG_LEVEL,
  ...(isDevelopment
    ? {
        transport: {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'SYS:HH:MM:ss',
            ignore: 'pid,hostname',
          },
        },
      }
    : {}),
})

module.exports = { logger }
