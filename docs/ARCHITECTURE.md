# Quill Backend — Architecture

This document explains how the backend is structured, how a request and a
WebSocket frame travel through it, and why the layers are separated the way they
are. It complements [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md),
[`API_REFERENCE.md`](./API_REFERENCE.md), and
[`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md).

---

## 1. System context

Quill is a Google-Docs-style collaborative editor. The backend is a **single
Node.js process** that serves three responsibilities:

1. **REST API** — authentication, documents, members, versions, export.
2. **Realtime server** — Yjs sync and awareness over WebSocket.
3. **Persistence worker** — debounced Yjs update flushing, snapshot compaction,
   and eviction.

All three share one HTTP server, one MongoDB connection, and one logger.

```mermaid
flowchart LR
    subgraph Browser["Browser (React + Tiptap + Yjs)"]
        UI["UI / React Query"]
        YWS["y-websocket provider"]
        IDB["IndexedDB cache"]
    end

    subgraph Backend["Node.js process"]
        HTTP["Express 5 app"]
        WSS["ws WebSocketServer<br/>noServer: true"]
        REG["docManager<br/>in-memory Y.Doc registry"]
        SVC["Service layer"]
        MAIL["Nodemailer mailer"]
        LOG["pino logger"]
    end

    DB[("MongoDB<br/>users, sessions, documents,<br/>members, invites, versions,<br/>document_updates, snapshots")]
    SMTP["SMTP provider<br/>(optional)"]

    UI -->|"fetch /api, credentials: include"| HTTP
    YWS <-->|"binary Yjs frames /ws/:docId"| WSS
    IDB -.->|"offline cache"| YWS
    HTTP --> SVC
    WSS --> REG
    REG --> DB
    SVC --> DB
    SVC --> MAIL
    WSS --> LOG
    HTTP --> LOG
    MAIL -.->|"SMTP_HOST set"| SMTP
    MAIL -.->|"no SMTP_HOST: log"| LOG
```

The browser and server share cookies because the Vite dev server proxies `/api`
and `/ws` to the backend, and the same origin policy is enforced with an explicit
allow-list (`CLIENT_ORIGIN`) when a separate origin is used.

---

## 2. Architectural style

The backend follows a **layered, service-oriented MVC variant**:

| Layer | Files | Responsibility |
| --- | --- | --- |
| **Entry / composition** | `src/index.js`, `src/app.js` | Create the HTTP server, attach realtime, register global middleware |
| **Routing** | `src/routes/*.routes.js` | HTTP verbs, paths, middleware chain, status codes |
| **Validation** | `src/validators/*.schemas.js`, `src/middleware/validate.js` | Zod body parsing and normalisation |
| **Auth** | `src/auth/*`, `src/services/auth.service.js` | Password hashing, JWTs, refresh sessions, cookie policy |
| **Business logic** | `src/services/*.service.js` | Permission checks, orchestration, ownership rules |
| **Realtime** | `src/realtime/*` | Upgrade auth, protocol handling, in-memory registry, persistence |
| **Data access** | `src/models/*` | Mongoose schemas, indexes, enums |
| **Serialisation** | `src/serializers/*` | Convert Mongo documents to the exact frontend contract |
| **Cross-cutting** | `src/middleware/*`, `src/utils/*`, `src/mail/*`, `src/config/*` | Errors, rate limits, logging, email, configuration |

There is **no controller class layer**: route handlers are thin async functions
that validate input, call one service function, and format the response. This
keeps the request contract visible in one file per feature and avoids
controller/service indirection for a project of this size.

```mermaid
flowchart TB
    A["HTTP request"] --> B["Global middleware<br/>helmet, cors, json, cookies, pino"]
    B --> C["Router<br/>auth / docs / versions"]
    C --> D["Route-level middleware<br/>requireAuth, validateBody, rateLimit"]
    D --> E["Route handler<br/>status + response shape"]
    E --> F["Service<br/>permissions + business rules"]
    F --> G["Mongoose models"]
    G --> H[("MongoDB")]
    F --> I["Serializers"]
    E --> J["errorHandler"]
```

Dependencies point downward only. A route may call a service; a service may call
models and other services; models never import routes or services. Serializers
are pure functions. This makes every layer independently testable and keeps the
HTTP contract out of the data layer.

---

## 3. Module interaction map

```mermaid
flowchart LR
    subgraph Routes
        AR["auth.routes.js"]
        DR["docs.routes.js"]
        VR["versions.routes.js"]
    end

    subgraph Services
        AS["auth.service.js"]
        DS["docs.service.js"]
        VS["versions.service.js"]
        IS["invites.service.js"]
        ES["export.service.js"]
    end

    subgraph Auth
        AM["auth/middleware.js"]
        JW["auth/jwt.js"]
        PW["auth/password.js"]
        TK["auth/tokens.js"]
        CK["auth/cookies.js"]
    end

    subgraph Realtime
        RS["realtime/server.js"]
        DM["realtime/docManager.js"]
        PR["realtime/protocol.js"]
        PS["realtime/persistence.js"]
    end

    subgraph Support
        ML["mail/mailer.js"]
        SER["serializers/*"]
        VAL["validators/*"]
        MD["models/*"]
    end

    AR --> AS
    AR --> AM
    DR --> DS
    DR --> ES
    VR --> VS
    AS --> PW
    AS --> JW
    AS --> TK
    AS --> IS
    AS --> SER
    DS --> MD
    DS --> ML
    DS --> SER
    DS --> DM
    VS --> DS
    VS --> MD
    ES --> DS
    ES --> DM
    ES --> PR2["y-prosemirror"]
    AM --> JW
    AM --> AS
    AM --> MD
    RS --> AM
    RS --> DM
    RS --> PR
    DM --> PS
    PS --> MD
    PR --> DM
    AR --> VAL
    DR --> VAL
    VR --> VAL
```

Notable couplings:

- `versions.service.js` imports `requireDocument` from `docs.service.js`, so all
  role logic lives in one place.
- `export.service.js` imports `requireDocument` and `docManager`; it reuses the
  membership check and reads live state.
- `realtime/server.js` imports `findValidSession` from `auth.service.js` for the
  refresh-cookie fallback, but implements its own cookie parser because the
  upgrade request is not parsed by Express.
- `docs.service.js` imports `discardDocument` from `docManager.js` so deleting a
  document drops its live Y.Doc without flushing.

---

## 4. REST request lifecycle

Global middleware order is defined in `backend/src/app.js` and matters:

```js
app.disable('x-powered-by')
if (isProduction) app.set('trust proxy', 1)
app.use(helmet())
app.use(cors({ origin, credentials: true }))
app.use(express.json({ limit: '1mb' }))
app.use(cookieParser())
app.use(pinoHttp({ logger, autoLogging: !isTest }))
app.get('/api/health', ...)
app.use('/api', apiRouter)
app.use(notFound)
app.use(errorHandler)
```

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant H as Helmet
    participant O as CORS
    participant J as express.json
    participant K as cookie-parser
    participant P as pino-http
    participant R as Router
    participant A as requireAuth
    participant V as validateBody
    participant S as Service
    participant M as MongoDB
    participant E as errorHandler

    C->>H: HTTP request
    H->>O: security headers
    O->>J: origin allowed + credentials
    J->>K: parse JSON (1 MB limit)
    K->>P: parse cookies
    P->>R: request log
    R->>A: matched route
    A->>M: validate JWT + live session
    alt access invalid, refresh valid
        A->>M: find refresh session
        A-->>C: Set-Cookie: access
    end
    A->>V: req.auth.user set
    V->>V: Zod safeParse, normalise body
    V->>S: req.body replaced
    S->>M: queries / writes
    S-->>R: DTO
    R-->>C: JSON + status
    Note over E: Any thrown error skips to here
    E-->>C: { error: { message, code, details? } }
```

### Middleware responsibilities and failure behaviour

| Middleware | What it does | Failure path |
| --- | --- | --- |
| `helmet()` | Sets security headers, removes `X-Powered-By` | Adds headers only |
| `cors()` | Reflects allowed origins with credentials | `403 ORIGIN_NOT_ALLOWED` |
| `express.json({ limit: '1mb' })` | Parses JSON bodies | `400 MALFORMED_JSON` for bad JSON; bodies over 1 MB are not explicitly mapped and fall through to `500 INTERNAL_ERROR` |
| `cookieParser()` | Populates `req.cookies` | No failure; missing cookies are `undefined` |
| `pinoHttp()` | Structured request logging | Disabled in tests; never blocks |
| `requireAuth` | Validates access JWT + live session, or mints access from refresh | `401 UNAUTHENTICATED`, cookies cleared |
| `authLimiter` | 30 auth requests / 15 min / IP | `429 RATE_LIMITED` |
| `validateBody(schema)` | Zod parse + normalise | `422 VALIDATION_ERROR` with field details |
| `notFound` | Unknown route | `404 NOT_FOUND` |
| `errorHandler` | Maps known errors, hides unexpected ones | `500 INTERNAL_ERROR` + error log |

`asyncHandler` wraps every async route so a rejected promise reaches
`errorHandler` instead of becoming an unhandled rejection:

```js
function asyncHandler(handler) {
  return (req, res, next) => {
    void handler(req, res, next).catch(next)
  }
}
```

---

## 5. Authentication architecture

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant R as auth.routes
    participant S as auth.service
    participant U as users
    participant X as sessions
    participant M as requireAuth

    B->>R: POST /auth/register or /login
    R->>S: register() / login()
    S->>U: create user / find + verify Argon2id
    S->>X: insert session { tokenHash, expiresAt }
    S-->>R: { user, accessToken, refreshToken }
    R-->>B: Set-Cookie access + refresh, { user }

    B->>M: GET /docs (cookies)
    M->>M: verify JWT (issuer, audience, exp)
    M->>X: Session.exists({ _id: sid, userId, expiresAt > now })
    alt access missing/expired, refresh valid
        M->>X: find by HMAC(refresh)
        M->>M: sign new access JWT
        M-->>B: Set-Cookie access
    end
    M-->>B: continue with req.auth.user
```

Design points:

- The access JWT is **stateless for identity but stateful for revocation**: it
  carries the session id, and every request checks that the session still exists.
  This makes logout immediate while keeping verification cheap.
- The refresh token is opaque and HMAC-hashed at rest, so a database leak does
  not expose usable tokens.
- Refresh rotation deletes the old row before issuing a new one; replaying a
  rotated token returns `401 SESSION_EXPIRED`.
- The refresh cookie is scoped to `/api`, not `/api/auth`, so any API request can
  perform silent renewal. This is a deliberate UX decision: the frontend never
  needs a refresh timer.
- The WebSocket upgrade uses the same cookies but parses them manually because
  Express middleware does not run for `upgrade` events.

---

## 6. Realtime architecture

### 6.1 Upgrade and connection

```mermaid
sequenceDiagram
    autonumber
    participant C as Browser (y-websocket)
    participant S as HTTP server
    participant WS as realtime/server
    participant DB as MongoDB
    participant DM as docManager
    participant Y as Y.Doc

    C->>S: GET /ws/:docId Upgrade + cookies + Origin
    S->>WS: 'upgrade' event
    WS->>WS: parse URL, validate docId
    WS->>WS: originAllowed(origin)
    WS->>DB: authenticate access/refresh cookie
    WS->>DB: Document.findById
    WS->>DB: DocumentMember.findOne
    alt unauthenticated
        WS-->>C: close 4401
    else not a member
        WS-->>C: close 4403
    else allowed
        WS->>DM: getEntry(docId)
        DM->>DB: newest snapshot + update tail
        DM->>Y: apply snapshot + tail
        DM-->>WS: entry
        WS->>Y: setupConnection
        Y-->>C: sync step 1 + awareness snapshot
    end
```

The registry (`docManager.js`) deduplicates concurrent loads with a `loading`
map: two simultaneous connections for the same document await one `loadEntry`
promise instead of building two Y.Docs.

### 6.2 Frame handling

```mermaid
flowchart TD
    A["Binary frame"] --> B{"messageType"}
    B -->|"0 sync"| C{"canWrite?"}
    C -->|"no, step 1"| D["readSyncMessage"]
    C -->|"no, step 2/update"| E["drop"]
    C -->|"yes"| D
    D --> F{"encoder has payload?"}
    F -->|"yes"| G["send sync step 2"]
    B -->|"1 awareness"| H["collect clientIds"]
    H --> I["applyAwarenessUpdate"]
    I --> J["docManager broadcasts change"]
    B -->|"3 query awareness"| K["send all awareness states"]
    B -->|"unknown"| L["ignore"]
```

- `handleMessage` catches decode errors at the `server.js` boundary; a malformed
  frame is logged and dropped without closing the connection.
- Role enforcement happens **before** the Yjs library sees a write. Viewers and
  commenters may send sync step 1 (read) but not step 2 or incremental updates.
- The connection records the awareness client ids it owns so
  `cleanupConnection()` can remove exactly those states and avoid ghost cursors.

### 6.3 In-memory state

One `entry` per loaded document:

```js
{
  docId, ydoc, awareness, seq, snapshotSeq,
  conns: Set, pending: [], writeChain: Promise,
  flushTimer, evictTimer, updatesSinceSnapshot,
  snapshotDirty, closed, lastError,
  updateHandler, awarenessHandler
}
```

- `pending` holds updates not yet written.
- `writeChain` serialises all Mongo work for that document. This prevents two
  flushes from racing on `seq`.
- `flushTimer` debounces writes (`FLUSH_INTERVAL_MS`).
- `evictTimer` schedules eviction after the last socket leaves
  (`DOC_EVICT_MS`).
- `snapshotDirty` avoids writing a snapshot when nothing changed.

---

## 7. Persistence pipeline

```mermaid
flowchart LR
    A["Y.Doc update"] --> B["updateHandler"]
    B --> C["broadcast to peers<br/>(origin excluded)"]
    B --> D["pending.push"]
    D --> E{"flushTimer?"}
    E -->|"no"| F["setTimeout 1 s"]
    F --> G["flushAndMaybeCompact"]
    G --> H["enqueueWrite"]
    H --> I["flushPending"]
    I --> J["mergeUpdates -> insert document_updates (seq+1)"]
    J --> K["touch documents.updatedAt"]
    K --> L{"updatesSinceSnapshot >= 200?"}
    L -->|"yes"| M["takeSnapshot"]
    M --> N["insert snapshot"]
    N --> O["delete updates <= seq"]
    O --> P["delete older snapshots <= seq"]
```

Crash-safety ordering:

1. Broadcast first, so peers see edits immediately.
2. Buffer, then merge and insert one update row per debounce window.
3. Snapshot before deleting covered updates.
4. Delete older snapshots only after the new one is durable.
5. On eviction/shutdown, `drain()` repeats flush + compaction until `pending`
   is empty (bounded to 20 rounds) and waits for `writeChain`.

The at-most-one-second loss window on a hard crash is a direct consequence of the
debounce; graceful shutdown flushes everything.

---

## 8. Export architecture

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant R as docs.routes
    participant E as export.service
    participant D as docs.service
    participant DM as docManager
    participant Y as Y.Doc
    participant L as Renderer

    C->>R: GET /docs/:id/export?format=pdf
    R->>E: exportDocument(userId, docId, format)
    E->>E: normalizeFormat + validate
    E->>D: requireDocument(docId, userId)
    D-->>E: doc + membership
    E->>DM: getEntry(docId)
    DM-->>E: live Y.Doc (loads snapshot+tail if needed)
    E->>DM: touch(entry)
    E->>Y: yXmlFragmentToProsemirrorJSON('default')
    Y-->>E: ProseMirror JSON
    E->>L: blocksToHtml / Markdown / text / PDFKit / docx
    L-->>E: string or Buffer
    E->>DM: scheduleEviction(entry)
    E-->>R: { filename, contentType, content }
    R-->>C: Content-Disposition + file body
```

Export deliberately reads the **live** document, so edits still inside the
one-second debounce window are included. Because export is read-only, the entry is
scheduled for eviction again instead of being kept resident.

---

## 9. Error flow

```mermaid
flowchart TD
    A["Thrown value"] --> B{"ApiError?"}
    B -->|"yes"| C["status + code + optional details"]
    B -->|"no"| D{"ZodError?"}
    D -->|"yes"| E["422 VALIDATION_ERROR"]
    D -->|"no"| F{"Mongoose ValidationError?"}
    F -->|"yes"| E
    F -->|"no"| G{"CastError?"}
    G -->|"yes"| H["400 INVALID_ID"]
    G -->|"no"| I{"entity.parse.failed?"}
    I -->|"yes"| J["400 MALFORMED_JSON"]
    I -->|"no"| K{"duplicate key 11000?"}
    K -->|"yes"| L["409 CONFLICT"]
    K -->|"no"| M["log error + 500 INTERNAL_ERROR"]
```

`ApiError` is the only error type whose message is safe to expose. Everything
else is logged with method/URL and replaced by a generic message. If headers were
already sent, the handler delegates back to Express's default handler.

---

## 10. Startup and shutdown

```mermaid
sequenceDiagram
    autonumber
    participant P as process
    participant I as index.js
    participant DB as MongoDB
    participant H as HTTP server
    participant W as realtime

    P->>I: node src/index.js
    I->>DB: connect (10 s selection timeout, pool 10)
    I->>H: createServer(createApp())
    I->>W: createRealtimeServer(server)
    I->>H: listen(PORT)
    Note over P: SIGINT / SIGTERM / uncaughtException
    P->>I: shutdown(signal)
    I->>W: close all sockets + flushAllAndDestroy
    W->>DB: drain + snapshot every open document
    I->>H: server.close + closeIdleConnections
    I->>DB: disconnect
    I->>P: exit(0)
    Note over I: 10 s force-exit guard
```

The shutdown order is intentional: WebSockets close first so their buffered Yjs
updates are flushed **while MongoDB is still connected**. Only then does the HTTP
server close and the database disconnect.

---

## 11. Concurrency model

Node.js is single-threaded for JavaScript, but this backend has several
concurrent concerns:

| Concern | Mechanism |
| --- | --- |
| Two connections loading the same document | `loading` promise map in `docManager` |
| Rapid edits | Debounced flush; updates merged before insert |
| Overlapping flushes and snapshots | Per-document `writeChain` |
| Reconnect during eviction | Re-check `conns.size` after the final flush |
| Shutdown during writes | `drain()` + await `writeChain` before destroy |
| Concurrent invite claim | Unique index + `$setOnInsert` upsert |
| Concurrent refresh rotation | Old session deleted; replay returns 401 |
| Registration race on email | Unique email index → 409 |
| Concurrent version saves | Count check is advisory; cap can be exceeded slightly |

Argon2 hashing is CPU-heavy and asynchronous (libuv threadpool), so login does
not block the event loop, but a burst of logins can saturate the threadpool.
Rate limiting is the primary mitigation.

---

## 12. Deployment topology (current assumption)

```mermaid
flowchart LR
    U["Browser"] -->|"HTTPS"| N["Reverse proxy<br/>(nginx / hosting proxy)"]
    N -->|"/api + /ws"| A1["Single Node process"]
    A1 -->|"mongodb+srv"| AT[("MongoDB Atlas")]
    A1 -.->|"SMTP 587/465"| SMTP["Email provider"]
```

- Single-node MVP. `app.set('trust proxy', 1)` is enabled in production so
  `req.ip` and rate limiting see the client address behind one proxy hop.
- The WebSocket server is attached to the same HTTP server and therefore the same
  port; the proxy must forward `Upgrade` headers.
- `CLIENT_ORIGIN` must list the deployed frontend origin(s); same-origin requests
  are also accepted.
- No Dockerfile, CI pipeline, or multi-instance coordination exists in the
  repository. Running two instances would give each its own `docManager` and
  break single-writer assumptions for the same document. See
  `TECHNICAL_DECISIONS.md` for the multi-instance options.

---

## 13. Architectural strengths

- Clear layer boundaries with one service per feature.
- Permission logic centralised in `requireDocument` / `assertRole`, reused by
  documents, versions, and export.
- Serializers decouple persistence shapes from the frontend contract.
- Realtime write authorization is enforced on the server, not in the UI.
- Persistence is crash-safe by ordering, not by luck.
- Graceful shutdown flushes before disconnecting.
- Errors have one envelope and one machine-readable code per case.

## 14. Architectural constraints

- Single process owns the in-memory Y.Docs; no cross-instance sync.
- No transactional cascade; orphans are possible on a crash.
- Role changes are captured at WebSocket upgrade time.
- No job queue; email and export run inline/after-response in the API process.
- Export/PDF/DOCX work blocks the event loop proportionally to document size.
- No pagination; hard caps (200 documents, 200 versions) are the backstop.

---

## 15. Related documents

Read these alongside this file; each answers a question this document does not.

| Document | What it contains | Read it when |
| --- | --- | --- |
| [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) | Full overview: technology stack and rationale, endpoint index, authentication, workflows, configuration, testing, limitations | You are new to the project — start there first |
| [`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md) | Every collection, field, index, relationship, query pattern, and schema risk | You need to change or query stored data |
| [`API_REFERENCE.md`](./API_REFERENCE.md) | Per-endpoint contract: path, auth, body, validation, response, errors, examples | You are integrating or debugging a specific call |
| [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) | Why each technology was chosen over its alternatives, trade-offs, 14 challenge narratives | You want to review or contest a design decision |
