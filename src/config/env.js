'use strict'

const fs = require('node:fs')
const path = require('node:path')
const z = require('zod')

// Node's built-in .env loader (>= 20.12). Existing variables win, which lets
// tests inject their own values before this module is required.
const envFilePath = path.resolve(process.cwd(), '.env')
if (fs.existsSync(envFilePath)) {
  process.loadEnvFile(envFilePath)
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(4000),

  MONGODB_URI: z
    .string()
    .trim()
    .min(1, 'MONGODB_URI is required — paste your MongoDB Atlas connection string.'),

  ACCESS_TOKEN_SECRET: z
    .string()
    .min(32, 'ACCESS_TOKEN_SECRET must be at least 32 characters long.'),
  REFRESH_TOKEN_SECRET: z
    .string()
    .min(32, 'REFRESH_TOKEN_SECRET must be at least 32 characters long.'),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().positive().default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(7),

  CLIENT_ORIGIN: z.string().default('http://localhost:5173'),
  COOKIE_DOMAIN: z.string().trim().optional(),

  // -------------------------------------------------------------------------
  // Email (optional — falls back to the console when SMTP_HOST is empty)
  // -------------------------------------------------------------------------
  SMTP_HOST: z.string().trim().optional(),
  SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
  SMTP_SECURE: z.preprocess(
    (value) =>
      typeof value === 'string'
        ? ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
        : value,
    z.boolean().default(false),
  ),
  SMTP_USER: z.string().trim().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().trim().default('Quill <no-reply@quill.local>'),
  APP_URL: z.string().trim().default('http://localhost:5173'),

  // -------------------------------------------------------------------------
  // Realtime (Yjs over WebSocket)
  // -------------------------------------------------------------------------
  MAX_WS_PAYLOAD_BYTES: z.coerce.number().int().positive().default(5 * 1024 * 1024),
  FLUSH_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),
  SNAPSHOT_EVERY_UPDATES: z.coerce.number().int().positive().default(200),
  DOC_EVICT_MS: z.coerce.number().int().positive().default(60_000),
  WS_HEARTBEAT_MS: z.coerce.number().int().positive().default(30_000),

  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
})

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
  const lines = parsed.error.issues.map((issue) => {
    const field = issue.path.join('.') || '(root)'
    return `  - ${field}: ${issue.message}`
  })

  console.error(
    [
      '',
      'Invalid environment configuration:',
      ...lines,
      '',
      'Copy `.env.example` to `.env` and fill in the missing values.',
      '',
    ].join('\n'),
  )

  throw new Error('Invalid environment configuration')
}

const env = parsed.data

module.exports = {
  env,
  isDevelopment: env.NODE_ENV === 'development',
  isProduction: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
}
