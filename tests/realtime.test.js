'use strict'

// Must run before any module imports `src/config/env.js`. Node's test runner
// gives each test file its own process, so these values do not leak into the
// REST test suites.
process.env.NODE_ENV = 'test'
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/quill-test-placeholder'
process.env.ACCESS_TOKEN_SECRET = 'test-access-token-secret-0123456789abcdef'
process.env.REFRESH_TOKEN_SECRET = 'test-refresh-token-secret-0123456789abcdef'
process.env.ACCESS_TOKEN_TTL_MINUTES = '15'
process.env.REFRESH_TOKEN_TTL_DAYS = '7'
process.env.CLIENT_ORIGIN = 'http://localhost:5173'
process.env.LOG_LEVEL = 'silent'
process.env.FLUSH_INTERVAL_MS = '20'
process.env.SNAPSHOT_EVERY_UPDATES = '1000'
process.env.DOC_EVICT_MS = '150'
process.env.WS_HEARTBEAT_MS = '30000'
process.env.MAX_WS_PAYLOAD_BYTES = '5242880'

const { after, before, beforeEach, describe, it } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

const mongoose = require('mongoose')
const request = require('supertest')
const WebSocket = require('ws')
const { MongoMemoryServer } = require('mongodb-memory-server')
const Y = require('yjs')
const awarenessProtocol = require('y-protocols/awareness')
const syncProtocol = require('y-protocols/sync')
const decoding = require('lib0/decoding')
const encoding = require('lib0/encoding')

const { createApp } = require('../src/app')
const { createRealtimeServer } = require('../src/realtime/server')
const { User } = require('../src/models/User')
const { Session } = require('../src/models/Session')
const { Document } = require('../src/models/Document')
const { DocumentMember } = require('../src/models/DocumentMember')
const { DocumentUpdate } = require('../src/models/DocumentUpdate')
const { DocumentSnapshot } = require('../src/models/DocumentSnapshot')

const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1

let mongo
let app
let server
let realtime
let port
let baseWsUrl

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

async function createDocument(owner, title = 'Realtime test') {
  const response = await request(app)
    .post('/api/docs')
    .set('Cookie', owner.cookies)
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

/**
 * Minimal y-websocket compatible client for tests. It speaks the same sync and
 * awareness protocol as the browser provider, without pulling in the provider.
 */
function createClient({ docId, cookie, user = null }) {
  const ydoc = new Y.Doc()
  const awareness = new awarenessProtocol.Awareness(ydoc)
  const text = ydoc.getText('default')

  const url = `${baseWsUrl}/${docId}`
  const headers = cookie ? { Cookie: cookie } : {}
  const ws = new WebSocket(url, { headers })

  let resolveSynced
  let resolveClosed
  const synced = new Promise((resolve) => {
    resolveSynced = resolve
  })
  const closed = new Promise((resolve) => {
    resolveClosed = resolve
  })

  let hasSynced = false

  function sendAwareness(clients) {
    if (ws.readyState !== WebSocket.OPEN) return
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, MESSAGE_AWARENESS)
    encoding.writeVarUint8Array(
      encoder,
      awarenessProtocol.encodeAwarenessUpdate(awareness, clients),
    )
    ws.send(encoding.toUint8Array(encoder))
  }

  ydoc.on('update', (update, origin) => {
    if (origin === ws || ws.readyState !== WebSocket.OPEN) return
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, MESSAGE_SYNC)
    syncProtocol.writeUpdate(encoder, update)
    ws.send(encoding.toUint8Array(encoder))
  })

  awareness.on('update', ({ added, updated, removed }, origin) => {
    if (origin === 'remote') return
    const changed = added.concat(updated, removed)
    if (changed.length > 0) sendAwareness(changed)
  })

  ws.on('open', () => {
    const encoder = encoding.createEncoder()
    encoding.writeVarUint(encoder, MESSAGE_SYNC)
    syncProtocol.writeSyncStep1(encoder, ydoc)
    ws.send(encoding.toUint8Array(encoder))

    if (user) awareness.setLocalState({ user })
  })

  ws.on('message', (data) => {
    const decoder = decoding.createDecoder(new Uint8Array(data))
    const messageType = decoding.readVarUint(decoder)

    if (messageType === MESSAGE_SYNC) {
      const encoder = encoding.createEncoder()
      encoding.writeVarUint(encoder, MESSAGE_SYNC)
      const subtype = syncProtocol.readSyncMessage(decoder, encoder, ydoc, ws)

      if (encoding.length(encoder) > 1) {
        ws.send(encoding.toUint8Array(encoder))
      }

      if (!hasSynced && subtype === syncProtocol.messageYjsSyncStep2) {
        hasSynced = true
        resolveSynced()
      }
      return
    }

    if (messageType === MESSAGE_AWARENESS) {
      const update = decoding.readVarUint8Array(decoder)
      awarenessProtocol.applyAwarenessUpdate(awareness, update, 'remote')
    }
  })

  ws.on('close', (code, reason) => {
    resolveClosed({ code, reason: reason.toString() })
  })

  ws.on('error', () => {
    // Close events carry the assertions; ignore transport noise.
  })

  return {
    ydoc,
    awareness,
    text,
    ws,
    synced,
    closed,
    close() {
      awareness.destroy()
      ws.close()
    },
    terminate() {
      awareness.destroy()
      ws.terminate()
    },
  }
}

before(async () => {
  mongo = await MongoMemoryServer.create()
  await mongoose.connect(mongo.getUri('quill-realtime-test'))

  await Promise.all([
    User.init(),
    Session.init(),
    Document.init(),
    DocumentMember.init(),
    DocumentUpdate.init(),
    DocumentSnapshot.init(),
  ])

  app = createApp()
  server = http.createServer(app)
  realtime = createRealtimeServer(server)

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
  baseWsUrl = `ws://127.0.0.1:${port}/ws`
})

after(async () => {
  await realtime.close()
  await new Promise((resolve) => server.close(resolve))
  await mongoose.disconnect()
  await mongo.stop()
})

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Session.deleteMany({}),
    Document.deleteMany({}),
    DocumentMember.deleteMany({}),
    DocumentUpdate.deleteMany({}),
    DocumentSnapshot.deleteMany({}),
  ])
})

describe('realtime authentication', () => {
  it('rejects an unauthenticated upgrade with close code 4401', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const client = createClient({ docId: doc.id, cookie: '' })
    const event = await client.closed

    assert.equal(event.code, 4401)
    client.terminate()
  })

  it('rejects a non-member with close code 4403', async () => {
    const owner = await register(OWNER)
    await register(VIEWER)
    const doc = await createDocument(owner)

    // Register a separate account and use its cookie without inviting it.
    const strangerResponse = await request(app).post('/api/auth/register').send({
      name: 'Mallory',
      email: 'mallory@example.com',
      password: 'stranger-danger-password',
    })
    const strangerCookie = cookiesFrom(strangerResponse)

    const client = createClient({ docId: doc.id, cookie: strangerCookie })
    const event = await client.closed

    assert.equal(event.code, 4403)
    client.terminate()
  })
})

describe('realtime sync', () => {
  it('converges edits between two clients and shares presence', async () => {
    const owner = await register(OWNER)
    const editor = await register(EDITOR)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, EDITOR.email, 'editor')

    const ownerClient = createClient({
      docId: doc.id,
      cookie: owner.cookies,
      user: { id: owner.user.id, name: owner.user.name, color: '#2563eb' },
    })
    const editorClient = createClient({
      docId: doc.id,
      cookie: editor.cookies,
      user: { id: editor.user.id, name: editor.user.name, color: '#16a34a' },
    })

    await Promise.all([ownerClient.synced, editorClient.synced])

    await waitFor(() =>
      Array.from(editorClient.awareness.getStates().values()).some(
        (state) => state.user?.id === owner.user.id,
      ),
    )

    ownerClient.text.insert(0, 'Hello from Ada')
    await waitFor(() => editorClient.text.toString() === 'Hello from Ada')

    editorClient.text.insert(14, ', and Grace')
    await waitFor(
      () => ownerClient.text.toString() === 'Hello from Ada, and Grace',
    )

    ownerClient.close()
    editorClient.close()
  })

  it('drops writes from a viewer but still sends them updates', async () => {
    const owner = await register(OWNER)
    const viewer = await register(VIEWER)
    const doc = await createDocument(owner)
    await addMember(owner, doc.id, VIEWER.email, 'viewer')

    const ownerClient = createClient({
      docId: doc.id,
      cookie: owner.cookies,
      user: { id: owner.user.id, name: owner.user.name, color: '#2563eb' },
    })
    const viewerClient = createClient({
      docId: doc.id,
      cookie: viewer.cookies,
      user: { id: viewer.user.id, name: viewer.user.name, color: '#f59e0b' },
    })

    await Promise.all([ownerClient.synced, viewerClient.synced])

    viewerClient.text.insert(0, 'vandalism')
    await delay(250)
    assert.equal(ownerClient.text.toString(), '')

    ownerClient.text.insert(0, 'Legitimate edit')
    assert.equal(ownerClient.text.toString(), 'Legitimate edit')
    await waitFor(() => viewerClient.text.toString().includes('Legitimate edit'))

    ownerClient.close()
    viewerClient.close()
  })
})

describe('realtime persistence', () => {
  it('flushes on disconnect, snapshots, and reloads from MongoDB', async () => {
    const owner = await register(OWNER)
    const doc = await createDocument(owner)

    const client = createClient({
      docId: doc.id,
      cookie: owner.cookies,
      user: { id: owner.user.id, name: owner.user.name, color: '#2563eb' },
    })

    await client.synced
    client.text.insert(0, 'Persisted across server restarts')
    await waitFor(() => client.text.toString() === 'Persisted across server restarts')

    // The debounced flush must write the update before the socket closes.
    await waitFor(async () => (await DocumentUpdate.countDocuments({ docId: doc.id })) > 0)
    client.close()

    // Eviction flushes, snapshots and removes the covered update rows.
    const snapshot = await waitFor(async () =>
      DocumentSnapshot.findOne({ docId: doc.id }).lean(),
    )

    assert.equal(await DocumentUpdate.countDocuments({ docId: doc.id }), 0)

    const restored = new Y.Doc()
    const state = Buffer.isBuffer(snapshot.state)
      ? snapshot.state
      : snapshot.state.value()
    Y.applyUpdate(restored, new Uint8Array(state))
    assert.equal(
      restored.getText('default').toString(),
      'Persisted across server restarts',
    )

    // A brand-new connection loads the snapshot through the doc manager.
    const reloaded = createClient({ docId: doc.id, cookie: owner.cookies })
    await reloaded.synced
    await waitFor(
      () => reloaded.text.toString() === 'Persisted across server restarts',
    )
    reloaded.close()
  })
})
