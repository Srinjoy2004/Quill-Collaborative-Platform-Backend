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
const { DocumentInvite } = require('../src/models/DocumentInvite')
const { DocumentMember } = require('../src/models/DocumentMember')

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

const VIEWER = {
  name: 'Katherine Johnson',
  email: 'katherine@example.com',
  password: 'yet-another-password',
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

async function invite(owner, docId, email, role) {
  const response = await request(app)
    .post(`/api/docs/${docId}/members`)
    .set('Cookie', owner.cookies)
    .send({ email, role })

  assert.equal(response.status, 201, JSON.stringify(response.body))
  return response.body
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, { timeout = 4000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout

  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await delay(interval)
  }

  throw new Error('Timed out waiting for condition')
}

before(async () => {
  mongo = await MongoMemoryServer.create()
  await mongoose.connect(mongo.getUri('quill-docs-test'))

  // Create indexes before the unique-membership assertions run.
  await User.init()
  await Session.init()
  await Document.init()
  await DocumentMember.init()
  await DocumentInvite.init()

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
    DocumentInvite.deleteMany({}),
  ])
})

describe('documents auth guard', () => {
  it('requires authentication for every documents route', async () => {
    const response = await request(app).get('/api/docs')
    assert.equal(response.status, 401)
    assert.equal(response.body.error.code, 'UNAUTHENTICATED')
  })
})

describe('POST /api/docs', () => {
  it('creates a document and an owner membership', async () => {
    const owner = await register(OWNER)

    const response = await request(app)
      .post('/api/docs')
      .set('Cookie', owner.cookies)
      .send({ title: '  Product spec  ' })

    assert.equal(response.status, 201)
    assert.equal(response.body.doc.title, 'Product spec')
    assert.equal(response.body.doc.role, 'owner')
    assert.equal(response.body.doc.previewText, null)
    assert.equal(response.body.doc.owner.id, owner.user.id)
    assert.equal(response.body.doc.owner.name, 'Ada Lovelace')
    assert.equal(typeof response.body.doc.createdAt, 'string')

    const stored = await Document.findById(response.body.doc.id)
    assert.ok(stored)
    assert.equal(String(stored.ownerId), owner.user.id)

    const memberships = await DocumentMember.find({ docId: stored._id })
    assert.equal(memberships.length, 1)
    assert.equal(memberships[0].role, 'owner')
  })

  it('defaults to "Untitled document" when no title is sent', async () => {
    const owner = await register(OWNER)

    const response = await request(app)
      .post('/api/docs')
      .set('Cookie', owner.cookies)
      .send({})

    assert.equal(response.status, 201)
    assert.equal(response.body.doc.title, 'Untitled document')
  })

  it('rejects an empty title with 422', async () => {
    const owner = await register(OWNER)

    const response = await request(app)
      .post('/api/docs')
      .set('Cookie', owner.cookies)
      .send({ title: '   ' })

    assert.equal(response.status, 422)
    assert.equal(response.body.error.code, 'VALIDATION_ERROR')
    assert.equal(response.body.error.details[0].path, 'title')
  })
})

describe('GET /api/docs', () => {
  it('lists the current user\'s documents and hides other people\'s', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)

    await createDocument(owner, 'Owner doc')
    await createDocument(viewer, 'Viewer doc')

    const ownerList = await request(app).get('/api/docs').set('Cookie', owner.cookies)

    assert.equal(ownerList.status, 200)
    assert.equal(ownerList.body.docs.length, 1)
    assert.equal(ownerList.body.docs[0].title, 'Owner doc')
    assert.equal(ownerList.body.docs[0].role, 'owner')
  })

  it('returns documents shared with the user, with their role', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner, 'Shared doc')

    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const editorList = await request(app).get('/api/docs').set('Cookie', editor.cookies)

    assert.equal(editorList.status, 200)
    assert.equal(editorList.body.docs.length, 1)
    assert.equal(editorList.body.docs[0].role, 'editor')
  })

  it('searches title and preview text, case-insensitively', async () => {
    const owner = await register(OWNER)
    const roadmap = await createDocument(owner, 'Roadmap Q1')
    await createDocument(owner, 'Meeting notes')

    await request(app)
      .patch(`/api/docs/${roadmap.id}`)
      .set('Cookie', owner.cookies)
      .send({ previewText: 'Quarterly planning notes' })

    const byTitle = await request(app)
      .get('/api/docs?q=ROADMAP')
      .set('Cookie', owner.cookies)
    assert.equal(byTitle.status, 200)
    assert.equal(byTitle.body.docs.length, 1)
    assert.equal(byTitle.body.docs[0].title, 'Roadmap Q1')

    const byPreview = await request(app)
      .get('/api/docs?q=quarterly')
      .set('Cookie', owner.cookies)
    assert.equal(byPreview.body.docs.length, 1)
    assert.equal(byPreview.body.docs[0].title, 'Roadmap Q1')
  })

  it('sorts by most recently updated', async () => {
    const owner = await register(OWNER)
    const first = await createDocument(owner, 'First')
    await createDocument(owner, 'Second')

    // Touch the older document so it becomes the most recent.
    await request(app)
      .patch(`/api/docs/${first.id}`)
      .set('Cookie', owner.cookies)
      .send({ title: 'First (edited)' })

    const response = await request(app).get('/api/docs').set('Cookie', owner.cookies)

    assert.equal(response.body.docs[0].title, 'First (edited)')
    assert.equal(response.body.docs[1].title, 'Second')
  })

  it('treats regex characters in the query literally', async () => {
    const owner = await register(OWNER)
    await createDocument(owner, 'Draft (v2)')
    await createDocument(owner, 'Draft v2')

    const response = await request(app)
      .get(`/api/docs?q=${encodeURIComponent('(v2)')}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 200)
    assert.equal(response.body.docs.length, 1)
    assert.equal(response.body.docs[0].title, 'Draft (v2)')
  })
})

describe('GET /api/docs/:id', () => {
  it('returns the document with its member list', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Spec')

    const response = await request(app)
      .get(`/api/docs/${doc.id}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 200)
    assert.equal(response.body.doc.id, doc.id)
    assert.equal(response.body.doc.members.length, 1)
    assert.equal(response.body.doc.members[0].userId, owner.user.id)
    assert.equal(response.body.doc.members[0].email, OWNER.email)
    assert.equal(response.body.doc.members[0].role, 'owner')
  })

  it('returns 403 to authenticated non-members', async () => {
    const owner = await register(OWNER)
    const outsider = await register(VIEWER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .get(`/api/docs/${doc.id}`)
      .set('Cookie', outsider.cookies)

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'DOCUMENT_FORBIDDEN')
  })

  it('returns 404 for unknown and malformed ids', async () => {
    const owner = await register(OWNER)

    const unknown = await request(app)
      .get(`/api/docs/${new mongoose.Types.ObjectId().toString()}`)
      .set('Cookie', owner.cookies)
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error.code, 'DOCUMENT_NOT_FOUND')

    const malformed = await request(app)
      .get('/api/docs/not-an-id')
      .set('Cookie', owner.cookies)
    assert.equal(malformed.status, 404)
    assert.equal(malformed.body.error.code, 'DOCUMENT_NOT_FOUND')
  })
})

describe('PATCH /api/docs/:id', () => {
  it('lets an editor rename the document and set the preview text', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const response = await request(app)
      .patch(`/api/docs/${doc.id}`)
      .set('Cookie', editor.cookies)
      .send({ title: 'Roadmap', previewText: 'Next quarter' })

    assert.equal(response.status, 200)
    assert.equal(response.body.doc.title, 'Roadmap')
    assert.equal(response.body.doc.previewText, 'Next quarter')
    assert.equal(response.body.doc.role, 'editor')

    const stored = await Document.findById(doc.id)
    assert.equal(stored.title, 'Roadmap')
    assert.equal(stored.previewText, 'Next quarter')
  })

  it('rejects a viewer with 403', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')

    const response = await request(app)
      .patch(`/api/docs/${doc.id}`)
      .set('Cookie', viewer.cookies)
      .send({ title: 'Nope' })

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'INSUFFICIENT_ROLE')
  })

  it('rejects an empty update with 422', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .patch(`/api/docs/${doc.id}`)
      .set('Cookie', owner.cookies)
      .send({})

    assert.equal(response.status, 422)
    assert.equal(response.body.error.code, 'VALIDATION_ERROR')
  })
})

describe('DELETE /api/docs/:id', () => {
  it('lets the owner delete the document and its memberships', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const response = await request(app)
      .delete(`/api/docs/${doc.id}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 204)
    assert.equal(await Document.countDocuments(), 0)
    assert.equal(await DocumentMember.countDocuments(), 0)

    const afterDelete = await request(app)
      .get(`/api/docs/${doc.id}`)
      .set('Cookie', owner.cookies)
    assert.equal(afterDelete.status, 404)
  })

  it('rejects an editor with 403', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const response = await request(app)
      .delete(`/api/docs/${doc.id}`)
      .set('Cookie', editor.cookies)

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'INSUFFICIENT_ROLE')
  })
})

describe('members', () => {
  it('lets any member read the member list', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')

    const response = await request(app)
      .get(`/api/docs/${doc.id}/members`)
      .set('Cookie', viewer.cookies)

    assert.equal(response.status, 200)
    assert.equal(response.body.members.length, 2)
    assert.deepEqual(
      response.body.members.map((member) => member.role).sort(),
      ['owner', 'viewer'],
    )
  })

  it('invites an existing account by email', async () => {
    const owner = await register(OWNER)
    await register(EDITOR)
    const doc = await createDocument(owner)

    const members = await addMember(owner, doc.id, 'GRACE@example.com', 'editor')

    assert.equal(members.length, 2)
    const invited = members.find((member) => member.email === EDITOR.email)
    assert.ok(invited)
    assert.equal(invited.role, 'editor')
    assert.equal(invited.userId, members.find((m) => m.role === 'editor').userId)
  })

  it('creates a pending invitation for an email with no account', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const access = await invite(owner, doc.id, 'Future@Example.com', 'editor')

    assert.equal(access.members.length, 1)
    assert.equal(access.invites.length, 1)
    assert.equal(access.invites[0].email, 'future@example.com')
    assert.equal(access.invites[0].role, 'editor')
    assert.equal(access.invites[0].invitedBy.id, owner.user.id)
    assert.equal(access.invites[0].invitedBy.name, 'Ada Lovelace')
    assert.equal(typeof access.invites[0].id, 'string')

    assert.equal(await DocumentMember.countDocuments({ docId: doc.id }), 1)
    assert.equal(await DocumentInvite.countDocuments({ docId: doc.id }), 1)
  })

  it('marks the invitation email as sent through the console transport', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)
    await invite(owner, doc.id, 'future@example.com', 'editor')

    const stored = await waitFor(async () => {
      const row = await DocumentInvite.findOne({ docId: doc.id })
      return row?.emailStatus === 'sent' ? row : null
    })

    assert.equal(stored.emailStatus, 'sent')
    assert.equal(stored.emailAttempts, 1)
    assert.ok(stored.emailSentAt instanceof Date)
  })

  it('lets the owner resend an invitation email', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)
    const access = await invite(owner, doc.id, 'future@example.com', 'editor')
    const inviteId = access.invites[0].id

    await waitFor(async () => {
      const row = await DocumentInvite.findById(inviteId)
      return row?.emailStatus === 'sent'
    })

    const response = await request(app)
      .post(`/api/docs/${doc.id}/invites/${inviteId}/resend`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 200, JSON.stringify(response.body))
    const resent = response.body.invites.find((row) => row.id === inviteId)
    assert.equal(resent.emailStatus, 'sent')
    assert.ok(resent.emailSentAt)
    assert.equal(
      await DocumentInvite.countDocuments({ docId: doc.id, emailAttempts: 2 }),
      1,
    )
  })

  it('refuses resends from non-owners', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')
    const access = await invite(owner, doc.id, 'future@example.com', 'editor')

    const response = await request(app)
      .post(`/api/docs/${doc.id}/invites/${access.invites[0].id}/resend`)
      .set('Cookie', viewer.cookies)

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'INSUFFICIENT_ROLE')
  })

  it('returns 404 when resending an invitation that does not exist', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .post(
        `/api/docs/${doc.id}/invites/${new mongoose.Types.ObjectId().toString()}/resend`,
      )
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 404)
    assert.equal(response.body.error.code, 'INVITE_NOT_FOUND')
  })

  it('accepts pending invitations when the invited email registers', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Shared after signup')

    await invite(owner, doc.id, EDITOR.email, 'commenter')
    assert.equal(await DocumentMember.countDocuments({ docId: doc.id }), 1)

    const editor = await register(EDITOR)

    assert.equal(await DocumentInvite.countDocuments({ docId: doc.id }), 0)

    const list = await request(app).get('/api/docs').set('Cookie', editor.cookies)
    assert.equal(list.status, 200)
    assert.equal(list.body.docs.length, 1)
    assert.equal(list.body.docs[0].id, doc.id)
    assert.equal(list.body.docs[0].role, 'commenter')

    const access = await request(app)
      .get(`/api/docs/${doc.id}`)
      .set('Cookie', editor.cookies)
    assert.equal(access.status, 200)
  })

  it('claims a pending invitation on login when the account already exists', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner, 'Invited while signed up')

    // Simulate an invitation written after the account was created (for
    // example after a restore), which the normal invite endpoint would have
    // turned into a membership immediately.
    await DocumentInvite.create({
      docId: doc.id,
      email: EDITOR.email,
      role: 'viewer',
      invitedBy: owner.user.id,
    })

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: EDITOR.email, password: EDITOR.password })

    assert.equal(login.status, 200, JSON.stringify(login.body))

    const access = await request(app)
      .get(`/api/docs/${doc.id}`)
      .set('Cookie', cookiesFrom(login))

    assert.equal(access.status, 200)
    assert.equal(access.body.doc.role, 'viewer')
    assert.equal(await DocumentInvite.countDocuments({ docId: doc.id }), 0)
  })

  it('rejects a duplicate pending invitation with 409', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)
    await invite(owner, doc.id, 'future@example.com', 'editor')

    const response = await request(app)
      .post(`/api/docs/${doc.id}/members`)
      .set('Cookie', owner.cookies)
      .send({ email: 'FUTURE@example.com', role: 'viewer' })

    assert.equal(response.status, 409)
    assert.equal(response.body.error.code, 'ALREADY_INVITED')
  })

  it('lets the owner revoke a pending invitation', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)
    const access = await invite(owner, doc.id, 'future@example.com', 'editor')
    const inviteId = access.invites[0].id

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/invites/${inviteId}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 200)
    assert.equal(response.body.invites.length, 0)
    assert.equal(await DocumentInvite.countDocuments({ docId: doc.id }), 0)
  })

  it('hides pending invitations from non-owners and forbids revoking them', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')
    const access = await invite(owner, doc.id, 'future@example.com', 'editor')
    const inviteId = access.invites[0].id

    const list = await request(app)
      .get(`/api/docs/${doc.id}/members`)
      .set('Cookie', viewer.cookies)
    assert.equal(list.status, 200)
    assert.equal(list.body.members.length, 2)
    assert.deepEqual(list.body.invites, [])

    const revoke = await request(app)
      .delete(`/api/docs/${doc.id}/invites/${inviteId}`)
      .set('Cookie', viewer.cookies)
    assert.equal(revoke.status, 403)
    assert.equal(revoke.body.error.code, 'INSUFFICIENT_ROLE')
  })

  it('returns 404 when revoking an invitation that does not exist', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .delete(
        `/api/docs/${doc.id}/invites/${new mongoose.Types.ObjectId().toString()}`,
      )
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 404)
    assert.equal(response.body.error.code, 'INVITE_NOT_FOUND')
  })

  it('removes pending invitations when the document is deleted', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)
    await invite(owner, doc.id, 'future@example.com', 'editor')

    const response = await request(app)
      .delete(`/api/docs/${doc.id}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 204)
    assert.equal(await DocumentInvite.countDocuments({ docId: doc.id }), 0)
  })

  it('returns 409 when the person already has access', async () => {
    const owner = await register(OWNER)
    await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const response = await request(app)
      .post(`/api/docs/${doc.id}/members`)
      .set('Cookie', owner.cookies)
      .send({ email: EDITOR.email, role: 'viewer' })

    assert.equal(response.status, 409)
    assert.equal(response.body.error.code, 'ALREADY_A_MEMBER')
  })

  it('rejects the owner role at invite time with 422', async () => {
    const owner = await register(OWNER)
    await register(EDITOR)
    const doc = await createDocument(owner)

    const response = await request(app)
      .post(`/api/docs/${doc.id}/members`)
      .set('Cookie', owner.cookies)
      .send({ email: EDITOR.email, role: 'owner' })

    assert.equal(response.status, 422)
    assert.equal(response.body.error.code, 'VALIDATION_ERROR')
  })

  it('rejects invitations from non-owners with 403', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const response = await request(app)
      .post(`/api/docs/${doc.id}/members`)
      .set('Cookie', editor.cookies)
      .send({ email: VIEWER.email, role: 'viewer' })

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'INSUFFICIENT_ROLE')
  })

  it('lets the owner change a member role', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const response = await request(app)
      .patch(`/api/docs/${doc.id}/members/${editor.user.id}`)
      .set('Cookie', owner.cookies)
      .send({ role: 'viewer' })

    assert.equal(response.status, 200)
    const updated = response.body.members.find((member) => member.userId === editor.user.id)
    assert.equal(updated.role, 'viewer')
  })

  it('refuses to change the owner role', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .patch(`/api/docs/${doc.id}/members/${owner.user.id}`)
      .set('Cookie', owner.cookies)
      .send({ role: 'editor' })

    assert.equal(response.status, 409)
    assert.equal(response.body.error.code, 'OWNER_ROLE_IMMUTABLE')
  })

  it('lets the owner remove a member', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/members/${viewer.user.id}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 204)

    const list = await request(app)
      .get(`/api/docs/${doc.id}/members`)
      .set('Cookie', owner.cookies)
    assert.equal(list.body.members.length, 1)

    const access = await request(app)
      .get(`/api/docs/${doc.id}`)
      .set('Cookie', viewer.cookies)
    assert.equal(access.status, 403)
  })

  it('lets a member remove themselves', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/members/${editor.user.id}`)
      .set('Cookie', editor.cookies)

    assert.equal(response.status, 204)
  })

  it('refuses to remove the owner', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/members/${owner.user.id}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 409)
    assert.equal(response.body.error.code, 'CANNOT_REMOVE_OWNER')
  })

  it('stops a non-owner from removing someone else', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')
    await addMember(owner, doc.id, VIEWER.email, 'viewer')

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/members/${viewer.user.id}`)
      .set('Cookie', editor.cookies)

    assert.equal(response.status, 403)
    assert.equal(response.body.error.code, 'INSUFFICIENT_ROLE')
  })

  it('returns 404 for a member that does not exist', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await request(app)
      .delete(`/api/docs/${doc.id}/members/${new mongoose.Types.ObjectId().toString()}`)
      .set('Cookie', owner.cookies)

    assert.equal(response.status, 404)
    assert.equal(response.body.error.code, 'MEMBER_NOT_FOUND')
  })
})
