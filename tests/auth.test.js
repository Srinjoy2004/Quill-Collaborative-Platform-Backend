'use strict'

// Must run before any module imports `src/config/env.js`.
process.env.NODE_ENV = 'test'
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/quill-test-placeholder'
process.env.ACCESS_TOKEN_SECRET = 'test-access-token-secret-0123456789abcdef'
process.env.REFRESH_TOKEN_SECRET = 'test-refresh-token-secret-0123456789abcdef'
process.env.ACCESS_TOKEN_TTL_MINUTES = '15'
process.env.REFRESH_TOKEN_TTL_DAYS = '7'
process.env.CLIENT_ORIGIN = 'http://localhost:5173'
process.env.LOG_LEVEL = 'silent'

const { after, before, beforeEach, describe, it } = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const request = require('supertest')
const { MongoMemoryServer } = require('mongodb-memory-server')

const { createApp } = require('../src/app')
const { User } = require('../src/models/User')
const { Session } = require('../src/models/Session')

let mongo
let app

const CREDENTIALS = {
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  password: 'correct-horse-battery-staple',
}

function setCookieHeaders(response) {
  const header = response.headers['set-cookie']
  if (!header) return []
  return Array.isArray(header) ? header : [header]
}

function cookieValue(response, name) {
  const match = setCookieHeaders(response).find((cookie) => cookie.startsWith(`${name}=`))
  return match ? match.split(';')[0] : undefined
}

function cookiesFrom(response) {
  return setCookieHeaders(response)
    .map((cookie) => cookie.split(';')[0])
    .join('; ')
}

function registerUser() {
  return request(app).post('/api/auth/register').send(CREDENTIALS)
}

before(async () => {
  mongo = await MongoMemoryServer.create()
  await mongoose.connect(mongo.getUri('quill-test'))
  // Make sure unique indexes exist before the duplicate-email assertions run.
  await User.init()
  await Session.init()
  app = createApp()
})

after(async () => {
  await mongoose.disconnect()
  await mongo.stop()
})

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Session.deleteMany({})])
})

describe('health', () => {
  it('reports ok', async () => {
    const response = await request(app).get('/api/health')
    assert.equal(response.status, 200)
    assert.equal(response.body.status, 'ok')
  })
})

describe('POST /api/auth/register', () => {
  it('creates a user, sets cookies and never leaks the hash', async () => {
    const response = await registerUser()

    assert.equal(response.status, 201)
    assert.equal(typeof response.body.user.id, 'string')
    assert.equal(response.body.user.name, 'Ada Lovelace')
    assert.equal(response.body.user.email, 'ada@example.com')
    assert.equal(response.body.user.avatarUrl, null)
    assert.equal(response.body.user.passwordHash, undefined)
    assert.equal(response.body.user._id, undefined)

    assert.ok(cookieValue(response, 'access'))
    assert.ok(cookieValue(response, 'refresh'))

    const stored = await User.findOne({ email: 'ada@example.com' }).select('+passwordHash')
    assert.ok(stored)
    assert.ok(!stored.passwordHash.includes(CREDENTIALS.password))
  })

  it('normalises the email to lower case', async () => {
    const response = await request(app)
      .post('/api/auth/register')
      .send({ ...CREDENTIALS, email: '  ADA@Example.COM ' })

    assert.equal(response.status, 201)
    assert.equal(response.body.user.email, 'ada@example.com')
  })

  it('rejects a duplicate email with 409', async () => {
    await registerUser()
    const response = await registerUser()

    assert.equal(response.status, 409)
    assert.equal(response.body.error.code, 'EMAIL_TAKEN')
  })

  it('rejects a short password with 422', async () => {
    const response = await request(app)
      .post('/api/auth/register')
      .send({ ...CREDENTIALS, password: 'short' })

    assert.equal(response.status, 422)
    assert.equal(response.body.error.code, 'VALIDATION_ERROR')
    assert.equal(response.body.error.details[0].path, 'password')
  })

  it('rejects malformed JSON with 400', async () => {
    const response = await request(app)
      .post('/api/auth/register')
      .set('Content-Type', 'application/json')
      .send('{"name":')

    assert.equal(response.status, 400)
    assert.equal(response.body.error.code, 'MALFORMED_JSON')
  })
})

describe('POST /api/auth/login', () => {
  it('accepts valid credentials', async () => {
    await registerUser()
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: CREDENTIALS.email, password: CREDENTIALS.password })

    assert.equal(response.status, 200)
    assert.equal(response.body.user.email, 'ada@example.com')
    assert.ok(cookieValue(response, 'access'))
  })

  it('rejects a wrong password with a generic 401', async () => {
    await registerUser()
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: CREDENTIALS.email, password: 'not-the-password' })

    assert.equal(response.status, 401)
    assert.equal(response.body.error.message, 'Invalid email or password.')
  })

  it('rejects an unknown email with the same message', async () => {
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'whatever-123' })

    assert.equal(response.status, 401)
    assert.equal(response.body.error.message, 'Invalid email or password.')
  })
})

describe('GET /api/auth/me', () => {
  it('returns the current user with a valid access cookie', async () => {
    const registered = await registerUser()
    const response = await request(app)
      .get('/api/auth/me')
      .set('Cookie', cookiesFrom(registered))

    assert.equal(response.status, 200)
    assert.equal(response.body.user.email, 'ada@example.com')
  })

  it('returns 401 without cookies', async () => {
    const response = await request(app).get('/api/auth/me')
    assert.equal(response.status, 401)
    assert.equal(response.body.error.code, 'UNAUTHENTICATED')
  })

  it('silently mints a new access cookie from the refresh cookie', async () => {
    const registered = await registerUser()
    const refresh = cookieValue(registered, 'refresh')

    const response = await request(app).get('/api/auth/me').set('Cookie', refresh)

    assert.equal(response.status, 200)
    assert.equal(response.body.user.email, 'ada@example.com')
    assert.ok(cookieValue(response, 'access'))
  })
})

describe('POST /api/auth/refresh', () => {
  it('rotates the refresh token and invalidates the old one', async () => {
    const registered = await registerUser()
    const oldRefresh = cookieValue(registered, 'refresh')

    const rotated = await request(app).post('/api/auth/refresh').set('Cookie', oldRefresh)

    assert.equal(rotated.status, 200)
    assert.ok(cookieValue(rotated, 'refresh'))
    assert.notEqual(cookieValue(rotated, 'refresh'), oldRefresh)

    const replay = await request(app).post('/api/auth/refresh').set('Cookie', oldRefresh)

    assert.equal(replay.status, 401)
  })
})

describe('POST /api/auth/logout', () => {
  it('clears cookies and revokes the session', async () => {
    const registered = await registerUser()
    const cookies = cookiesFrom(registered)

    const logout = await request(app).post('/api/auth/logout').set('Cookie', cookies)
    assert.equal(logout.status, 204)

    const afterLogout = await request(app).get('/api/auth/me').set('Cookie', cookies)
    assert.equal(afterLogout.status, 401)
    assert.equal(await Session.countDocuments(), 0)
  })
})

describe('PATCH /api/auth/me', () => {
  it('updates the name and avatar', async () => {
    const registered = await registerUser()
    const response = await request(app)
      .patch('/api/auth/me')
      .set('Cookie', cookiesFrom(registered))
      .send({ name: 'Ada Byron', avatarUrl: 'https://example.com/ada.png' })

    assert.equal(response.status, 200)
    assert.equal(response.body.user.name, 'Ada Byron')
    assert.equal(response.body.user.avatarUrl, 'https://example.com/ada.png')

    const stored = await User.findById(response.body.user.id)
    assert.equal(stored.name, 'Ada Byron')
  })

  it('clears the avatar when null is sent', async () => {
    const registered = await registerUser()
    const response = await request(app)
      .patch('/api/auth/me')
      .set('Cookie', cookiesFrom(registered))
      .send({ avatarUrl: null })

    assert.equal(response.status, 200)
    assert.equal(response.body.user.avatarUrl, null)
  })

  it('rejects an empty update with 422', async () => {
    const registered = await registerUser()
    const response = await request(app)
      .patch('/api/auth/me')
      .set('Cookie', cookiesFrom(registered))
      .send({})

    assert.equal(response.status, 422)
    assert.equal(response.body.error.code, 'VALIDATION_ERROR')
  })

  it('rejects an invalid avatar URL with 422', async () => {
    const registered = await registerUser()
    const response = await request(app)
      .patch('/api/auth/me')
      .set('Cookie', cookiesFrom(registered))
      .send({ avatarUrl: 'not-a-url' })

    assert.equal(response.status, 422)
    assert.equal(response.body.error.details[0].path, 'avatarUrl')
  })

  it('requires authentication', async () => {
    const response = await request(app).patch('/api/auth/me').send({ name: 'Nobody' })
    assert.equal(response.status, 401)
  })
})

describe('PATCH /api/auth/password', () => {
  const NEW_PASSWORD = 'a-brand-new-password'

  it('rejects a wrong current password with 401', async () => {
    const registered = await registerUser()
    const response = await request(app)
      .patch('/api/auth/password')
      .set('Cookie', cookiesFrom(registered))
      .send({ currentPassword: 'wrong-password', newPassword: NEW_PASSWORD })

    assert.equal(response.status, 401)
    assert.equal(response.body.error.code, 'INVALID_PASSWORD')
  })

  it('rejects a new password that is too short', async () => {
    const registered = await registerUser()
    const response = await request(app)
      .patch('/api/auth/password')
      .set('Cookie', cookiesFrom(registered))
      .send({ currentPassword: CREDENTIALS.password, newPassword: 'short' })

    assert.equal(response.status, 422)
    assert.equal(response.body.error.details[0].path, 'newPassword')
  })

  it('changes the password, keeps this session and revokes the others', async () => {
    await registerUser()
    const sessionA = await request(app)
      .post('/api/auth/login')
      .send({ email: CREDENTIALS.email, password: CREDENTIALS.password })
    const sessionB = await request(app)
      .post('/api/auth/login')
      .send({ email: CREDENTIALS.email, password: CREDENTIALS.password })

    const change = await request(app)
      .patch('/api/auth/password')
      .set('Cookie', cookiesFrom(sessionA))
      .send({ currentPassword: CREDENTIALS.password, newPassword: NEW_PASSWORD })

    assert.equal(change.status, 204)

    // The session that changed the password still works.
    const meA = await request(app).get('/api/auth/me').set('Cookie', cookiesFrom(sessionA))
    assert.equal(meA.status, 200)

    // The other session has been revoked.
    const meB = await request(app).get('/api/auth/me').set('Cookie', cookiesFrom(sessionB))
    assert.equal(meB.status, 401)

    // Old password no longer works, new one does.
    const oldLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: CREDENTIALS.email, password: CREDENTIALS.password })
    assert.equal(oldLogin.status, 401)

    const newLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: CREDENTIALS.email, password: NEW_PASSWORD })
    assert.equal(newLogin.status, 200)
  })
})

describe('unknown routes', () => {
  it('returns the error envelope', async () => {
    const response = await request(app).get('/api/nope')
    assert.equal(response.status, 404)
    assert.equal(response.body.error.code, 'NOT_FOUND')
  })
})
