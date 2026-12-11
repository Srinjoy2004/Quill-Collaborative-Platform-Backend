'use strict'

const decoding = require('lib0/decoding')
const encoding = require('lib0/encoding')

const awarenessProtocol = require('y-protocols/awareness')
const syncProtocol = require('y-protocols/sync')

// Wire message types used by `y-websocket`.
const MESSAGE_SYNC = 0
const MESSAGE_AWARENESS = 1
const MESSAGE_QUERY_AWARENESS = 3

function send(conn, bytes) {
  conn.send(bytes)
}

/** Server → client sync step 1: "here is my state vector, send me the diff". */
function sendSyncStep1(entry, conn) {
  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MESSAGE_SYNC)
  syncProtocol.writeSyncStep1(encoder, entry.ydoc)
  send(conn, encoding.toUint8Array(encoder))
}

/** Server → client snapshot of every presence state for this document. */
function sendAwareness(entry, conn) {
  const clientIds = Array.from(entry.awareness.getStates().keys())
  if (clientIds.length === 0) return

  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MESSAGE_AWARENESS)
  encoding.writeVarUint8Array(
    encoder,
    awarenessProtocol.encodeAwarenessUpdate(entry.awareness, clientIds),
  )
  send(conn, encoding.toUint8Array(encoder))
}

/** Reads just the client ids out of an awareness update. */
function readAwarenessClientIds(update) {
  const decoder = decoding.createDecoder(update)
  const count = decoding.readVarUint(decoder)
  const ids = []

  // A normal client update contains one state. The cap only guards against a
  // malformed frame asking us to decode an absurd number of entries.
  const safeCount = Math.min(count, 1024)

  for (let index = 0; index < safeCount; index += 1) {
    ids.push(decoding.readVarUint(decoder))
    decoding.readVarUint(decoder) // clock
    decoding.readVarString(decoder) // JSON state
  }

  return ids
}

function handleSync(entry, conn, decoder) {
  const position = decoder.pos
  const syncMessageType = decoding.readVarUint(decoder)
  decoder.pos = position

  // Viewers and commenters may ask for data (step 1) but must not push their
  // local document (step 2) or send updates. Enforced here, not in the UI.
  if (!conn.canWrite && syncMessageType !== syncProtocol.messageYjsSyncStep1) {
    return
  }

  const encoder = encoding.createEncoder()
  encoding.writeVarUint(encoder, MESSAGE_SYNC)

  syncProtocol.readSyncMessage(decoder, encoder, entry.ydoc, conn)

  // step 1 produces a step 2 response; updates produce nothing to send back.
  if (encoding.length(encoder) > 1) {
    send(conn, encoding.toUint8Array(encoder))
  }
}

function handleAwareness(entry, conn, decoder) {
  const update = decoding.readVarUint8Array(decoder)

  for (const clientId of readAwarenessClientIds(update)) {
    conn.awarenessClientIds.add(clientId)
  }

  // Applying the update emits `change`/`update`; docManager relays the changed
  // states to every peer except this socket.
  awarenessProtocol.applyAwarenessUpdate(entry.awareness, update, conn)
}

/**
 * Handles one binary frame from a y-websocket client.
 *
 * @param {object} entry
 * @param {object} conn
 * @param {Uint8Array | ArrayBuffer | Buffer} data
 */
function handleMessage(entry, conn, data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (bytes.byteLength === 0) return

  const decoder = decoding.createDecoder(bytes)

  let messageType
  try {
    messageType = decoding.readVarUint(decoder)
  } catch {
    return
  }

  switch (messageType) {
    case MESSAGE_SYNC:
      handleSync(entry, conn, decoder)
      break
    case MESSAGE_AWARENESS:
      handleAwareness(entry, conn, decoder)
      break
    case MESSAGE_QUERY_AWARENESS:
      sendAwareness(entry, conn)
      break
    default:
      // Auth messages are handled during the HTTP upgrade; unknown messages
      // are ignored so a bad frame cannot crash the document.
      break
  }
}

module.exports = {
  MESSAGE_SYNC,
  MESSAGE_AWARENESS,
  MESSAGE_QUERY_AWARENESS,
  sendSyncStep1,
  sendAwareness,
  handleMessage,
}
