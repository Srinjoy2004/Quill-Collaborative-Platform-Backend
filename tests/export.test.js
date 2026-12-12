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

const { after, afterEach, before, beforeEach, describe, it } = require('node:test')
const assert = require('node:assert/strict')
const mongoose = require('mongoose')
const request = require('supertest')
const Y = require('yjs')
const { MongoMemoryServer } = require('mongodb-memory-server')

const { createApp } = require('../src/app')
const { User } = require('../src/models/User')
const { Session } = require('../src/models/Session')
const { Document } = require('../src/models/Document')
const { DocumentMember } = require('../src/models/DocumentMember')
const { DocumentSnapshot } = require('../src/models/DocumentSnapshot')
const { DocumentUpdate } = require('../src/models/DocumentUpdate')
const docManager = require('../src/realtime/docManager')

let mongo
let app

const OWNER = {
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  password: 'correct-horse-battery-staple',
}

const VIEWER = {
  name: 'Katherine Johnson',
  email: 'katherine@example.com',
  password: 'yet-another-password',
}

const OUTSIDER = {
  name: 'Alan Turing',
  email: 'alan@example.com',
  password: 'a-third-strong-password',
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

async function createDocument(actor, title = 'Export test') {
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

function textNode(value, formats) {
  const text = new Y.XmlText()
  text.insert(0, value)
  if (formats) text.format(0, value.length, formats)
  return text
}

function paragraph(...children) {
  const node = new Y.XmlElement('paragraph')
  node.insert(0, children)
  return node
}

function listItem(value) {
  const item = new Y.XmlElement('listItem')
  item.insert(0, [paragraph(textNode(value))])
  return item
}

/** Writes a representative StarterKit document into the live Y.Doc. */
async function seedContent(docId) {
  const entry = await docManager.getEntry(docId)
  const fragment = entry.ydoc.getXmlFragment('default')

  const heading = new Y.XmlElement('heading')
  heading.setAttribute('level', '2')
  heading.insert(0, [textNode('Overview')])

  const body = paragraph(
    textNode('Bold', { bold: true }),
    textNode(' and '),
    textNode('italic', { italic: true }),
    textNode(' and '),
    textNode('code', { code: true }),
  )

  const list = new Y.XmlElement('bulletList')
  list.insert(0, [listItem('First'), listItem('Second')])

  const codeBlock = new Y.XmlElement('codeBlock')
  codeBlock.setAttribute('language', 'js')
  codeBlock.insert(0, [textNode('console.log("hi")')])

  fragment.insert(0, [heading, body, list, codeBlock])
}

async function exportAs(actor, docId, format) {
  return request(app)
    .get(`/api/docs/${docId}/export?format=${format}`)
    .set('Cookie', actor.cookies)
}

/** Forces supertest to hand binary export formats back as a Buffer. */
async function exportBinaryAs(actor, docId, format) {
  return request(app)
    .get(`/api/docs/${docId}/export?format=${format}`)
    .set('Cookie', actor.cookies)
    .buffer(true)
    .parse((response, callback) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => callback(null, Buffer.concat(chunks)))
    })
}

before(async () => {
  mongo = await MongoMemoryServer.create()
  await mongoose.connect(mongo.getUri('quill-export-test'))

  await User.init()
  await Session.init()
  await Document.init()
  await DocumentMember.init()
  await DocumentSnapshot.init()
  await DocumentUpdate.init()

  app = createApp()
})

afterEach(async () => {
  await docManager.flushAllAndDestroy('test cleanup')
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
  ])
})

describe('export auth', () => {
  it('requires authentication', async () => {
    const response = await request(app).get(
      '/api/docs/665f1c2ab7d4e93f0c9a1234/export?format=html',
    )
    assert.equal(response.status, 401)
    assert.equal(response.body.error.code, 'UNAUTHENTICATED')
  })

  it('rejects non-members with 403 and unknown documents with 404', async () => {
    const owner = await register(OWNER)
    const outsider = await register(OUTSIDER)
    const doc = await createDocument(owner)

    const forbidden = await exportAs(outsider, doc.id, 'html')
    assert.equal(forbidden.status, 403)
    assert.equal(forbidden.body.error.code, 'DOCUMENT_FORBIDDEN')

    const missing = await request(app)
      .get('/api/docs/665f1c2ab7d4e93f0c9a9999/export?format=html')
      .set('Cookie', owner.cookies)
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'DOCUMENT_NOT_FOUND')
  })

  it('rejects an unsupported format with 422', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const response = await exportAs(owner, doc.id, 'svg')
    assert.equal(response.status, 422)
    assert.equal(response.body.error.code, 'VALIDATION_ERROR')
    assert.equal(response.body.error.details[0].path, 'format')
  })
})

describe('GET /api/docs/:docId/export', () => {
  it('exports a complete HTML document', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Export test')
    await seedContent(doc.id)

    const response = await exportAs(owner, doc.id, 'html')

    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^text\/html/)
    assert.equal(
      response.headers['content-disposition'],
      'attachment; filename="export-test.html"',
    )

    const html = response.text
    assert.match(html, /^<!doctype html>/)
    assert.match(html, /<title>Export test<\/title>/)
    assert.match(html, /<h1 class="document-title">Export test<\/h1>/)
    assert.match(html, /<h2>Overview<\/h2>/)
    assert.match(html, /<strong>Bold<\/strong> and <em>italic<\/em> and <code>code<\/code>/)
    assert.match(html, /<ul><li><p>First<\/p><\/li><li><p>Second<\/p><\/li><\/ul>/)
    assert.match(html, /<pre><code class="language-js">console\.log\(&quot;hi&quot;\)<\/code><\/pre>/)
  })

  it('exports Markdown', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Export test')
    await seedContent(doc.id)

    const response = await exportAs(owner, doc.id, 'md')

    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^text\/markdown/)
    assert.equal(
      response.headers['content-disposition'],
      'attachment; filename="export-test.md"',
    )

    const markdown = response.text
    assert.match(markdown, /^# Export test\n\n## Overview/)
    assert.match(markdown, /\*\*Bold\*\* and \*italic\* and `code`/)
    assert.match(markdown, /- First\n- Second/)
    assert.match(markdown, /```js\nconsole\.log\("hi"\)\n```/)
  })

  it('accepts the legacy "markdown" format name', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Legacy format')
    await seedContent(doc.id)

    const response = await exportAs(owner, doc.id, 'markdown')
    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^text\/markdown/)
  })

  it('exports a PDF file', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Export test')
    await seedContent(doc.id)

    const response = await exportBinaryAs(owner, doc.id, 'pdf')

    assert.equal(response.status, 200)
    assert.equal(response.headers['content-type'], 'application/pdf')
    assert.equal(
      response.headers['content-disposition'],
      'attachment; filename="export-test.pdf"',
    )
    assert.ok(Buffer.isBuffer(response.body))
    assert.ok(response.body.length > 500)
    assert.equal(response.body.subarray(0, 5).toString('ascii'), '%PDF-')
  })

  it('exports a Word .docx file', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Export test')
    await seedContent(doc.id)

    const response = await exportBinaryAs(owner, doc.id, 'docx')

    assert.equal(response.status, 200)
    assert.match(
      response.headers['content-type'],
      /^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document/,
    )
    assert.equal(
      response.headers['content-disposition'],
      'attachment; filename="export-test.docx"',
    )
    assert.ok(Buffer.isBuffer(response.body))
    assert.ok(response.body.length > 500)
    // DOCX is a ZIP archive.
    assert.equal(response.body.subarray(0, 2).toString('ascii'), 'PK')
  })

  it('accepts "word" as an alias for docx', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Word alias')
    await seedContent(doc.id)

    const response = await exportAs(owner, doc.id, 'word')
    assert.equal(response.status, 200)
    assert.equal(
      response.headers['content-disposition'],
      'attachment; filename="word-alias.docx"',
    )
  })

  it('exports plain text without markup', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner, 'Export test')
    await seedContent(doc.id)

    const response = await exportAs(owner, doc.id, 'txt')

    assert.equal(response.status, 200)
    assert.match(response.headers['content-type'], /^text\/plain/)
    assert.equal(
      response.headers['content-disposition'],
      'attachment; filename="export-test.txt"',
    )

    const text = response.text
    assert.match(text, /^Export test\n\nOverview\n\nBold and italic and code/)
    assert.match(text, /• First\n• Second/)
    assert.match(text, /console\.log\("hi"\)/)
  })

  it('lets a viewer export and handles an empty document', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner, 'Empty document')
    await addMember(owner, doc.id, VIEWER.email, 'viewer')

    const response = await exportAs(viewer, doc.id, 'md')

    assert.equal(response.status, 200)
    assert.equal(response.text, '# Empty document\n')

    const pdf = await exportBinaryAs(viewer, doc.id, 'pdf')
    assert.equal(pdf.status, 200)
    assert.equal(pdf.body.subarray(0, 5).toString('ascii'), '%PDF-')

    const docx = await exportBinaryAs(viewer, doc.id, 'docx')
    assert.equal(docx.status, 200)
    assert.equal(docx.body.subarray(0, 2).toString('ascii'), 'PK')
  })
})
