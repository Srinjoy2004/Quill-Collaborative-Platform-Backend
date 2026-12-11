'use strict'

const mongoose = require('mongoose')
const WebSocket = require('ws')
const { WebSocketServer } = require('ws')

const { ACCESS_COOKIE, REFRESH_COOKIE } = require('../auth/cookies')
const { verifyAccessToken } = require('../auth/jwt')
const { env } = require('../config/env')
const { Document } = require('../models/Document')
const { DocumentMember } = require('../models/DocumentMember')
const { Session } = require('../models/Session')
const { User } = require('../models/User')
const { findValidSession } = require('../services/auth.service')
const { logger } = require('../utils/logger')
const docManager = require('./docManager')
const protocol = require('./protocol')

const WRITABLE_ROLES = new Set(['owner', 'editor'])

const allowedOrigins = env.CLIENT_ORIGIN.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

function parseCookies(header) {
  const cookies = {}
  if (!header) return cookies

  for (const part of header.split(';')) {
    const separator = part.indexOf('=')
    if (separator < 0) continue

    const name = part.slice(0, separator).trim()
    if (!name) continue

    let value = part.slice(separator + 1).trim()
    try {
      value = decodeURIComponent(value)
    } catch {
      // Keep the raw value if it is not percent-encoded.
    }
    cookies[name] = value
  }

  return cookies
}

function originAllowed(origin, req) {
  if (allowedOrigins.includes(origin)) return true

  // A same-origin deployment (client served by this server or a host proxy)
  // is always safe even if CLIENT_ORIGIN was not configured for it.
  const host = req.headers.host
  if (!host) return false

  const forwardedProto = req.headers['x-forwarded-proto']
  const protocolName =
    forwardedProto === 'https' || req.socket.encrypted ? 'https' : 'http'

  return origin === `${protocolName}://${host}`
}

/**
 * Resolves the signed-in user from the cookies sent with the upgrade request.
 * The access cookie is the normal path; the refresh cookie is accepted as a
 * fallback for environments where it is scoped to the whole origin.
 *
 * @returns {Promise<{ user: any } | null>}
 */
async function authenticateUpgrade(req) {
  const cookies = parseCookies(req.headers.cookie)

  const accessToken = cookies[ACCESS_COOKIE]
  if (accessToken) {
    const payload = verifyAccessToken(accessToken)

    if (payload) {
      const sessionAlive = await Session.exists({
        _id: payload.sid,
        userId: payload.sub,
        expiresAt: { $gt: new Date() },
      })

      if (sessionAlive) {
        const user = await User.findById(payload.sub).lean()
        if (user) return { user }
      }
    }
  }

  const refreshToken = cookies[REFRESH_COOKIE]
  if (refreshToken) {
    const session = await findValidSession(refreshToken)
    if (session) {
      const user = await User.findById(session.userId).lean()
      if (user) return { user }
    }
  }

  return null
}

function rejectSocket(socket, status, message) {
  if (!socket.writable || socket.destroyed) {
    socket.destroy()
    return
  }

  const body = `${message}\n`
  socket.write(
    `HTTP/1.1 ${status} ${message}\r\n` +
      'Connection: close\r\n' +
      'Content-Type: text/plain; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      '\r\n' +
      body,
  )
  socket.destroy()
}

/**
 * Starts the Yjs WebSocket server on an existing HTTP server.
 *
 * Upgrade path: `ws://host/ws/<documentId>` (the y-websocket default) or
 * `ws://host/ws?doc=<documentId>`. Authentication is cookie-based, and the
 * role is captured at upgrade time.
 *
 * @param {import('node:http').Server} httpServer
 */
function createRealtimeServer(httpServer) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: env.MAX_WS_PAYLOAD_BYTES,
  })

  wss.on('connection', (ws) => {
    ws.isAlive = true
    ws.on('pong', () => {
      ws.isAlive = true
    })
  })

  function closeAfterUpgrade(req, socket, head, code, reason) {
    if (socket.destroyed) return
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.close(code, reason)
    })
  }

  function setupConnection({ ws, entry, user, role }) {
    docManager.touch(entry)

    const conn = {
      ws,
      entry,
      user: {
        id: String(user._id),
        name: user.name,
        avatarUrl: user.avatarUrl ?? null,
      },
      role,
      canWrite: WRITABLE_ROLES.has(role),
      awarenessClientIds: new Set(),
      closed: false,
      send(bytes) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(bytes, { binary: true })
        }
      },
      close(code, reason) {
        try {
          ws.close(code, reason)
        } catch {
          // The socket may already be closing.
        }
      },
    }

    ws.conn = conn
    entry.conns.add(conn)

    // Handshake: server state vector, then all known presence states.
    protocol.sendSyncStep1(entry, conn)
    protocol.sendAwareness(entry, conn)

    ws.on('message', (data, isBinary) => {
      if (!isBinary || conn.closed) return
      try {
        protocol.handleMessage(entry, conn, data)
      } catch (error) {
        logger.warn(
          { err: error, docId: entry.docId, userId: conn.user.id },
          'Dropped malformed websocket message',
        )
      }
    })

    ws.on('close', () => {
      docManager.cleanupConnection(conn)
    })

    ws.on('error', (error) => {
      logger.debug({ err: error, docId: entry.docId }, 'Websocket error')
    })

    logger.debug(
      { docId: entry.docId, userId: conn.user.id, role },
      'Realtime client connected',
    )
  }

  async function handleUpgrade(req, socket, head) {
    socket.on('error', (error) => {
      logger.debug({ err: error }, 'Upgrade socket error')
    })

    let url
    try {
      url = new URL(req.url, 'http://localhost')
    } catch {
      rejectSocket(socket, 400, 'Bad Request')
      return
    }

    const isRealtimePath =
      url.pathname === '/ws' || url.pathname.startsWith('/ws/')

    if (!isRealtimePath) {
      rejectSocket(socket, 404, 'Not Found')
      return
    }

    const origin = req.headers.origin
    if (origin && !originAllowed(origin, req)) {
      closeAfterUpgrade(req, socket, head, 4403, 'Origin not allowed')
      return
    }

    const fromPath = url.pathname.startsWith('/ws/')
      ? url.pathname.slice('/ws/'.length)
      : ''
    const rawDocId = url.searchParams.get('doc') || fromPath

    let docId = ''
    try {
      docId = decodeURIComponent(rawDocId).trim()
    } catch {
      docId = ''
    }

    if (!docId) {
      closeAfterUpgrade(req, socket, head, 4400, 'Missing document id')
      return
    }

    if (!mongoose.isValidObjectId(docId)) {
      closeAfterUpgrade(req, socket, head, 4404, 'Document not found')
      return
    }

    const auth = await authenticateUpgrade(req)
    if (!auth) {
      closeAfterUpgrade(req, socket, head, 4401, 'Authentication required')
      return
    }

    const document = await Document.findById(docId).select('_id').lean()
    if (!document) {
      closeAfterUpgrade(req, socket, head, 4404, 'Document not found')
      return
    }

    const membership = await DocumentMember.findOne({
      docId: document._id,
      userId: auth.user._id,
    })
      .select('role')
      .lean()

    if (!membership) {
      closeAfterUpgrade(req, socket, head, 4403, 'You do not have access')
      return
    }

    const entry = await docManager.getEntry(String(document._id))

    wss.handleUpgrade(req, socket, head, (ws) => {
      setupConnection({ ws, entry, user: auth.user, role: membership.role })
    })
  }

  function onUpgrade(req, socket, head) {
    handleUpgrade(req, socket, head).catch((error) => {
      logger.error({ err: error }, 'Realtime upgrade failed')

      if (!socket.destroyed) {
        closeAfterUpgrade(req, socket, head, 1011, 'Could not connect')
      }
    })
  }

  httpServer.on('upgrade', onUpgrade)

  // Ping/pong removes sockets that vanished without a close frame.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate()
        continue
      }
      ws.isAlive = false
      try {
        ws.ping()
      } catch {
        ws.terminate()
      }
    }
  }, env.WS_HEARTBEAT_MS)
  heartbeat.unref?.()

  async function close(reason = 'Server shutting down') {
    clearInterval(heartbeat)
    httpServer.off('upgrade', onUpgrade)

    for (const ws of wss.clients) {
      try {
        ws.close(1001, reason)
      } catch {
        ws.terminate()
      }
    }

    await docManager.flushAllAndDestroy(reason)

    await new Promise((resolve) => {
      wss.close(() => resolve())
    })
  }

  return {
    wss,
    close,
    loadedDocumentCount: () => docManager.loadedDocumentCount(),
  }
}

module.exports = { createRealtimeServer, parseCookies, authenticateUpgrade }
