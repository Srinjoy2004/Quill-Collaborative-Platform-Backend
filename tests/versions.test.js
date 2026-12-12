'use strict'

// Must run before any module imports `src/config/env.js`.
process.env.NODE_ENV = 'test'
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/quill-test-placeholder'
process.env.ACCESS_TOKEN_SECRET = 'test-access-token-secret-0123456789abcdef'
process.env.REFRESH_TOKEN_SECRET = 'test-refresh-token-secret-0123456789abcdef'
process.env.ACCESS_TOKEN_TTL_MINUTES = '15'
process.env.REFRESH_TOKEN_TTL_DAYS = '7'
process.env.CLIENT_ORIGIN = 'http://localhost:5173'
process.env.SMTP_HOST = ''
process.env.LOG_LEVEL = 'silent'

const { after, before, beforeEach, describe, it } = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const request = require('supertest')
const { MongoMemoryServer } = require('mongodb-memory-server')

const { createApp } = require('../src/app')
const { User } = require('../src/models/User')
const { Session } = require('../src/models/Session')
const { Document } = require('../src/models/Document')
const { DocumentMember } = require('../src/models/DocumentMember')
const { DocumentSnapshot } = require('../src/models/DocumentSnapshot')
const { DocumentUpdate } = require('../src/models/DocumentUpdate')
const { Version } = require('../src/models/Version')

let mongo
let app

const OWNER = {
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  password: 'correct-horse-battery-staple',
}

const EDITOR = {
  name: 'Grace Hopper',
  email: 'grace@example.com',
  password: 'another-strong-password',
}

const OTHER_EDITOR = {
  name: 'Alan Turing',
  email: 'alan@example.com',
  password: 'a-third-strong-password',
}

const VIEWER = {
  name: 'Katherine Johnson',
  email: 'katherine@example.com',
  password: 'yet-another-password',
}

const SAMPLE_CONTENT = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [{ type: 'text', text: 'Snapshot body' }],
    },
  ],
}

function setCookieHeaders(response) {
  const header = response.headers['set-cookie']
  if (!header) return []
  return Array.isArray(header) ? header : [header]
}

function cookiesFrom(response) {
  return setCookieHeaders(response)
    .map((cookie) => cookie.split(';')[0])
    .join('; ')
}

async function register(credentials) {
  const response = await request(app).post('/api/auth/register').send(credentials)
  assert.equal(response.status, 201, JSON.stringify(response.body))
  return { cookies: cookiesFrom(response), user: response.body.user }
}

async function createDocument(actor, title = 'Test document') {
  const response = await request(app)
    .post('/api/docs')
    .set('Cookie', actor.cookies)
    .send({ title })

  assert.equal(response.status, 201, JSON.stringify(response.body))
  return response.body.doc
}

async function addMember(owner, docId, email, role) {
  const response = await request(app)
    .post(`/api/docs/${docId}/members`)
    .set('Cookie', owner.cookies)
    .send({ email, role })

  assert.equal(response.status, 201, JSON.stringify(response.body))
  return response.body.members
}

async function createVersion(actor, docId, overrides = {}) {
  const response = await request(app)
    .post(`/api/docs/${docId}/versions`)
    .set('Cookie', actor.cookies)
    .send({
      name: 'Before the rewrite',
      previewHtml: '<p>Snapshot body</p>',
      previewText: 'Snapshot body',
      contentJSON: SAMPLE_CONTENT,
      ...overrides,
    })

  assert.equal(response.status, 201, JSON.stringify(response.body))
  return response.body.version
}

before(async () => {
  mongo = await MongoMemoryServer.create()
  await mongoose.connect(mongo.getUri('quill-versions-test'))

  await User.init()
  await Session.init()
  await Document.init()
  await DocumentMember.init()
  await DocumentSnapshot.init()
  await DocumentUpdate.init()
  await Version.init()

  app = createApp()
})

after(async () => {
  await mongoose.disconnect()
  await mongo.stop()
})

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Session.deleteMany({}),
    Document.deleteMany({}),
    DocumentMember.deleteMany({}),
    DocumentSnapshot.deleteMany({}),
    DocumentUpdate.deleteMany({}),
    Version.deleteMany({}),
  ])
})

describe('versions auth guard', () => {
  it('requires authentication for every versions route', async () => {
    const response = await request(app).get(
      '/api/docs/665f1c2ab7d4e93f0c9a1234/versions',
    )
    assert.equal(response.status, 401)
    assert.equal(response.body.error.code, 'UNAUTHENTICATED')
  })
})

describe('POST /api/docs/:docId/versions', () => {
  it('lets an editor save a named version', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const response = await request(app)
      .post(`/api/docs/${doc.id}/versions`)
      .set('Cookie', editor.cookies)
      .send({
        name: '  First draft  ',
        previewHtml: '<p>Hello</p>',
        previewText: 'Hello',
        contentJSON: SAMPLE_CONTENT,
      })

    assert.equal(response.status, 201, JSON.stringify(response.body))
    assert.equal(response.body.version.name, 'First draft')
    assert.equal(response.body.version.createdBy.id, editor.user.id)
    assert.equal(response.body.version.createdBy.name, 'Grace Hopper')
    assert.equal(response.body.version.previewText, 'Hello')
    assert.equal(typeof response.body.version.createdAt, 'string')
    // The list shape must not leak document content.
    assert.equal(response.body.version.contentJSON, undefined)
    assert.equal(response.body.version.previewHtml, undefined)

    const stored = await Version.findById(response.body.version.id)
    assert.ok(stored)
    assert.deepEqual(stored.contentJSON, SAMPLE_CONTENT)
    assert.equal(String(stored.docId), doc.id)
  })

  it('rejects a viewer with 403', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')

    const response = await request(app)
      .post(`/api/docs/${doc.id}/versions`)
      .set('Cookie', viewer.cookies)
      .send({ name: 'Nope', previewHtml: '<p>Nope</p>' })

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'INSUFFICIENT_ROLE')
  })

  it('rejects an empty name with 422', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .post(`/api/docs/${doc.id}/versions`)
      .set('Cookie', owner.cookies)
      .send({ name: '   ', previewHtml: '<p>No name</p>' })

    assert.equal(response.status, 422)
    assert.equal(response.body.error.code, 'VALIDATION_ERROR')
    assert.equal(response.body.error.details[0].path, 'name')
  })

  it('requires some restorable content', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .post(`/api/docs/${doc.id}/versions`)
      .set('Cookie', owner.cookies)
      .send({ name: 'Empty version' })

    assert.equal(response.status, 422)
    assert.equal(response.body.error.code, 'VALIDATION_ERROR')
  })
})

describe('GET /api/docs/:docId/versions', () => {
  it('lists versions newest first for any member without content', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')

    await createVersion(owner, doc.id, { name: 'Older' })
    await createVersion(owner, doc.id, { name: 'Newer' })

    const response = await request(app)
      .get(`/api/docs/${doc.id}/versions`)
      .set('Cookie', viewer.cookies)

    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.versions.length, 2)
    assert.equal(response.body.versions[0].name, 'Newer')
    assert.equal(response.body.versions[1].name, 'Older')
    assert.equal(response.body.versions[0].contentJSON, undefined)
  })

  it('returns a full version for preview', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')
    const version = await createVersion(owner, doc.id)

    const response = await request(app)
      .get(`/api/docs/${doc.id}/versions/${version.id}`)
      .set('Cookie', viewer.cookies)

    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.version.name, version.name)
    assert.equal(response.body.version.previewHtml, '<p>Snapshot body</p>')
    assert.deepEqual(response.body.version.contentJSON, SAMPLE_CONTENT)
  })

  it('rejects non-members with 403 and unknown documents with 404', async () => {
    const owner = await register(OWNER)
    const outsider = await register(VIEWER)
    const doc = await createDocument(owner)

    const forbidden = await request(app)
      .get(`/api/docs/${doc.id}/versions`)
      .set('Cookie', outsider.cookies)
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.body.error.code, 'DOCUMENT_FORBIDDEN')

    const missing = await request(app)
      .get('/api/docs/665f1c2ab7d4e93f0c9a9999/versions')
      .set('Cookie', owner.cookies)
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'DOCUMENT_NOT_FOUND')
  })

  it('does not return a version from another document', async () => {
    const owner = await register(OWNER)
    const first = await createDocument(owner, 'First')
    const second = await createDocument(owner, 'Second')
    const version = await createVersion(owner, first.id)

    const response = await request(app)
      .get(`/api/docs/${second.id}/versions/${version.id}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 404)
    assert.equal(response.body.error.code, 'VERSION_NOT_FOUND')
  })
})

describe('POST /api/docs/:docId/versions/:versionId/restore', () => {
  it('lets an editor restore a version and updates the document preview', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')
    const version = await createVersion(owner, doc.id, { previewText: 'Restored text' })

    const response = await request(app)
      .post(`/api/docs/${doc.id}/versions/${version.id}/restore`)
      .set('Cookie', editor.cookies)

    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.version.id, version.id)
    assert.deepEqual(response.body.version.contentJSON, SAMPLE_CONTENT)
    assert.equal(response.body.doc.id, doc.id)
    assert.equal(response.body.doc.previewText, 'Restored text')

    const stored = await Document.findById(doc.id).lean()
    assert.equal(stored.previewText, 'Restored text')
  })

  it('rejects a viewer with 403', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')
    const version = await createVersion(owner, doc.id)

    const response = await request(app)
      .post(`/api/docs/${doc.id}/versions/${version.id}/restore`)
      .set('Cookie', viewer.cookies)

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'INSUFFICIENT_ROLE')
  })
})

describe('DELETE /api/docs/:docId/versions/:versionId', () => {
  it('lets the author delete their own version', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')
    const version = await createVersion(editor, doc.id, { name: 'Mine' })

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/versions/${version.id}`)
      .set('Cookie', editor.cookies)

    assert.equal(response.status, 204)
    assert.equal(await Version.countDocuments(), 0)
  })

  it('lets the owner delete anyone\'s version', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')
    const version = await createVersion(editor, doc.id)

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/versions/${version.id}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 204)
    assert.equal(await Version.countDocuments(), 0)
  })

  it('rejects an editor who is neither the author nor the owner', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const otherEditor = await register(OTHER_EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')
    await addMember(owner, doc.id, OTHER_EDITOR.email, 'editor')
    const version = await createVersion(editor, doc.id)

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/versions/${version.id}`)
      .set('Cookie', otherEditor.cookies)

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'INSUFFICIENT_ROLE')
    assert.equal(await Version.countDocuments(), 1)
  })
})

describe('document deletion cascade', () => {
  it('removes versions with their document', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)
    await createVersion(owner, doc.id)
    assert.equal(await Version.countDocuments(), 1)

    const response = await request(app)
      .delete(`/api/docs/${doc.id}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 204)
    assert.equal(await Version.countDocuments(), 0)
  })
})
