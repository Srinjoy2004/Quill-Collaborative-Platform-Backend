# Quill Backend — Complete Documentation

| Property | Value |
| --- | --- |
| Project | Quill Collaborative Editor |
| Component | `backend/` |
| API version | `0.1.0` |
| Document status | Describes the current source tree |
| Runtime | Node.js `>=22` (`backend/package.json`) |
| Language | JavaScript, CommonJS, `'use strict'` |
| HTTP framework | Express 5 |
| Database | MongoDB (Atlas in normal use) |
| ODM | Mongoose 9 |
| Realtime | Yjs + `y-protocols` over `ws` |
| Auth | httpOnly cookies, Argon2id, JWT access token, opaque refresh token |
| Export | HTML, TXT, Markdown, PDF, DOCX |
| Test suite | `node:test` + Supertest + `mongodb-memory-server` + real WebSocket clients |

> This document describes what is **implemented**. Recommendations and
> unverified inferences are labelled. No application code or configuration was
> changed to produce it, and no secret from `.env` is reproduced anywhere.

---

## 0. How to read this documentation

You do **not** need prior knowledge of Quill to use these documents. Read them
in this order; each one links forward to the next, and any section can be read
on its own.

| Order | Document | Read it when you want to know | Time |
| --- | --- | --- | --- |
| **1** | **This file** (`BACKEND_DOCUMENTATION.md`) | What the backend is, which technologies it uses and why, the full endpoint index, how auth and collaboration work, how to run and test it, and what is deliberately not built yet. **Start here.** | ~30 min |
| **2** | [`ARCHITECTURE.md`](./ARCHITECTURE.md) | How the code is layered, how a request travels from HTTP entry to database, how a WebSocket connection is authorised and kept alive, and how writes are flushed and shut down safely. Read after the overview. | ~20 min |
| **3** | [`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md) | Every collection, field, index and relationship, plus why MongoDB was chosen and what the schema trades away. Read when you need to change or query data. | ~20 min |
| **4** | [`API_REFERENCE.md`](./API_REFERENCE.md) | The exact contract for one endpoint: path, auth, body, validation rules, response shape, error codes, and copy-paste examples. Read as a lookup while integrating. | reference |
| **5** | [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) | Why each technology was chosen over its market alternatives, the trade-offs accepted, and 14 narrated engineering challenges with their solutions. Read to review or contest a decision. | ~25 min |

**If you only have five minutes:** read §1 (what the backend is), §7 (endpoint
index), §15 (configuration), and §19 (limitations) of this file.

**If you are integrating a client:** read §7 and §8 of this file, then
[`API_REFERENCE.md`](./API_REFERENCE.md) §1–§9 for exact request and response
shapes.

**If you are auditing security:** read §8 and §14 of this file, then
[`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) §4 and Challenge 3–5, 8, 12.

**If you are asked "why is it built this way?":** go straight to
[`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) — every decision there
names its alternatives and its cost.

**Legend used throughout:** ✅ implemented and tested · ❌ not implemented ·
**[Inferred]** a reasonable conclusion the repository does not prove ·
*Recommended* a suggestion, not current code.

---

## 1. What the backend is

Quill is a Google-Docs-style collaborative editor. The backend is a **single
Node.js process** that serves three responsibilities on **one HTTP server and
one MongoDB client (pooled)**:

1. **REST API** — accounts, documents, members, invitations, versions, export.
2. **Realtime server** — Yjs synchronisation and awareness over WebSocket.
3. **Persistence worker** — debounced Yjs update flushing, snapshot compaction,
   idle eviction, and graceful-shutdown draining.

The frontend (React 19 + Tiptap + `y-websocket`) consumes both surfaces. The
browser calls the REST API with `credentials: 'include'`, connects to
`/ws/<documentId>` with the same cookies, and applies version restores inside the
live collaborative editor.

### 1.1 Implementation status

| Capability | Status | Evidence |
| --- | --- | --- |
| Registration, login, logout, refresh | ✅ implemented | `src/routes/auth.routes.js`, `src/services/auth.service.js` |
| Profile and password management | ✅ implemented | `PATCH /api/auth/me`, `PATCH /api/auth/password` |
| Document create / list / search / read / rename / delete | ✅ implemented | `src/routes/docs.routes.js`, `src/services/docs.service.js` |
| Members and role management | ✅ implemented | `src/services/docs.service.js` |
| Email invitations, including pre-signup invites | ✅ implemented | `src/services/invites.service.js`, `src/mail/mailer.js` |
| Real Yjs sync, awareness, readiness | ✅ implemented | `src/realtime/server.js`, `src/realtime/protocol.js` |
| Server-enforced read-only roles | ✅ implemented | `WRITABLE_ROLES`, `protocol.handleSync()` |
| Debounced persistence, snapshots, eviction, shutdown flush | ✅ implemented | `src/realtime/docManager.js`, `src/realtime/persistence.js` |
| Named versions, preview, restore, delete | ✅ implemented | `src/routes/versions.routes.js`, `src/services/versions.service.js` |
| Export HTML / TXT / Markdown / PDF / DOCX | ✅ implemented | `src/services/export.service.js` |
| Comments for the `commenter` role | ❌ not implemented | `commenter` is currently read-only |
| Email verification, password reset, account deletion | ❌ not implemented | No routes or services exist |
| Pagination | ❌ not implemented | Hard caps (200) are the backstop |
| Multi-instance realtime | ❌ not implemented | `docManager` is process-local |
| Docker / CI pipeline | ❌ not present | No Dockerfile or `.github/` in the repository |

---

## 2. System context

```mermaid
flowchart LR
    subgraph Client["Browser — React 19 + Tiptap + Yjs"]
        UI["UI / React Query"]
        YWS["y-websocket provider"]
        IDB["IndexedDB cache"]
    end

    subgraph Server["Node.js process"]
        APP["Express 5 app"]
        WSS["ws WebSocketServer<br/>noServer: true"]
        REG["docManager<br/>in-memory Y.Doc registry"]
        SVC["Service layer"]
        MAIL["Nodemailer mailer"]
        LOG["pino logger"]
    end

    DB[("MongoDB<br/>8 collections")]
    SMTP["SMTP provider<br/>(optional)"]

    UI -->|"fetch /api<br/>credentials: include"| APP
    YWS <-->|"binary Yjs frames<br/>/ws/:docId"| WSS
    IDB -.->|"offline cache"| YWS
    APP --> SVC
    WSS --> REG
    REG --> DB
    SVC --> DB
    SVC --> MAIL
    MAIL -.->|"SMTP_HOST set"| SMTP
    MAIL -.->|"no SMTP_HOST: log only"| LOG
    APP --> LOG
    WSS --> LOG
```

The backend never renders application pages and never serves the frontend bundle.
It is an API + realtime origin only. In development the Vite proxy forwards both
`/api` and `/ws` to `http://localhost:4000`; in production a reverse proxy must
forward HTTP and WebSocket `Upgrade` traffic to the same port.

---

## 3. Technology stack

Versions are the ranges declared in `backend/package.json`.

| Technology | Version | Role | Why it is used |
| --- | --- | --- | --- |
| Node.js | `>=22` | Runtime | Event-driven I/O, native `.env` loader, stable `node:test` |
| Express | `^5.3.0` | HTTP routing | Small, familiar middleware model; async error forwarding |
| Mongoose | `^9.13.4` | ODM | Schemas, indexes, validation, `Buffer`/`Mixed` support |
| MongoDB | Atlas | System of record | Native binary documents and flexible JSON; managed operations |
| Yjs | `^13.6.33` | CRDT engine | Conflict-free concurrent editing, mature ecosystem |
| `y-protocols` | `^1.0.7` | Wire protocol | Standard `y-websocket` sync and awareness messages |
| `y-prosemirror` | `^1.3.7` | Yjs ↔ ProseMirror bridge | Converts the live XML fragment to JSON for export |
| `ws` | `^8.23.2` | WebSocket server | Attaches to the existing HTTP server via `noServer` |
| `lib0` | `^0.2.120` | Binary encoding | Variable-length encoding/decoding for protocol frames |
| Zod | `^4.6.7` | Validation | Runtime body/env validation with field-level errors |
| `argon2` | `^0.45.2` | Password hashing | Argon2id at OWASP baseline parameters |
| `jsonwebtoken` | `^9.0.3` | Access tokens | Signed, short-lived JWT with issuer/audience |
| `cookie-parser` | `^1.4.7` | Cookie parsing | Populates `req.cookies` for REST routes |
| `helmet` | `^9.0.0` | Security headers | Sensible defaults for an API |
| `cors` | `^2.8.6` | Cross-origin policy | Explicit allow-list with credentials |
| `express-rate-limit` | `^8.7.6` | Brute-force mitigation | 30 auth requests / 15 minutes / IP |
| `pino` / `pino-http` | `^10.4.0` / `^11.0.0` | Logging | Structured JSON, low overhead, pretty in development |
| `nodemailer` | `^10.6.6` | Email | SMTP delivery with a console fallback |
| `pdfkit` | `^0.17.2` | PDF export | Programmatic PDF without a browser runtime |
| `docx` | `^9.16.2` | DOCX export | Native OOXML paragraphs, runs, headings, borders |
| `mongodb-memory-server` | `^12.0.0` | Tests | Real MongoDB semantics without Atlas |
| `supertest` | `^7.3.2` | Tests | In-process HTTP assertions |

Detailed rationale and alternatives are in
[`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md).

---

## 4. Source layout

```
backend/
├─ package.json                 # scripts, dependencies, Node >= 22
├─ .env.example                 # documented environment surface (no secrets)
├─ README.md                    # setup + contract notes
├─ docs/
│  ├─ API.md                    # existing human-readable API reference
│  └─ openapi.yaml              # OpenAPI 3.1, 25 REST operations
├─ tests/
│  ├─ auth.test.js              # 23 tests
│  ├─ docs.test.js              # 41 tests (documents, members, invites)
│  ├─ export.test.js            # 11 tests
│  ├─ realtime.test.js          # 5 tests
│  └─ versions.test.js          # 15 tests
└─ src/
   ├─ index.js                  # boot, listen, graceful shutdown
   ├─ app.js                    # Express composition and middleware order
   ├─ config/
   │  └─ env.js                 # Zod-validated environment + native .env load
   ├─ db/
   │  └─ mongoose.js            # connection, pool, index policy
   ├─ auth/
   │  ├─ password.js            # Argon2id hash / verify
   │  ├─ jwt.js                 # sign / verify access JWT
   │  ├─ tokens.js              # refresh token generation + HMAC digest
   │  ├─ cookies.js             # cookie names, flags, paths
   │  └─ middleware.js          # requireAuth + silent renewal
   ├─ middleware/
   │  ├─ validate.js            # Zod body parsing
   │  ├─ errorHandler.js        # one error envelope, safe mapping
   │  ├─ notFound.js            # 404 envelope
   │  └─ rateLimit.js           # auth limiter
   ├─ models/
   │  ├─ User.js
   │  ├─ Session.js
   │  ├─ Document.js
   │  ├─ DocumentMember.js
   │  ├─ DocumentInvite.js
   │  ├─ Version.js
   │  ├─ DocumentUpdate.js
   │  └─ DocumentSnapshot.js
   ├─ routes/
   │  ├─ index.js               # /auth, /docs/:docId/versions, /docs
   │  ├─ auth.routes.js
   │  ├─ docs.routes.js
   │  └─ versions.routes.js
   ├─ services/
   │  ├─ auth.service.js
   │  ├─ docs.service.js
   │  ├─ invites.service.js
   │  ├─ versions.service.js
   │  └─ export.service.js
   ├─ realtime/
   │  ├─ server.js              # upgrade auth, origin, connection setup
   │  ├─ protocol.js            # sync/awareness frame handling
   │  ├─ docManager.js          # in-memory registry, broadcast, flush, evict
   │  └─ persistence.js         # snapshot + tail load, flush, compact
   ├─ serializers/
   │  ├─ user.js                # PublicUser
   │  └─ document.js            # DocumentSummary, Member, Invite, Version
   ├─ validators/
   │  ├─ auth.schemas.js
   │  └─ docs.schemas.js
   ├─ mail/
   │  └─ mailer.js              # SMTP transport, console fallback, template
   └─ utils/
      ├─ ApiError.js            # client-safe error type
      ├─ asyncHandler.js        # promise → Express error middleware
      └─ logger.js              # pino singleton
```

---

## 5. Architecture at a glance

The codebase is a **layered service-oriented MVC variant** with no controller
classes:

| Layer | Responsibility |
| --- | --- |
| Entry / composition (`index.js`, `app.js`) | Create the server, attach realtime, register global middleware |
| Routing (`routes/*.routes.js`) | Paths, verbs, middleware chain, status codes |
| Validation (`validators/*`, `middleware/validate.js`) | Parse and normalise request bodies with Zod |
| Auth (`auth/*`) | Hashing, JWTs, refresh sessions, cookies, `requireAuth` |
| Business logic (`services/*.service.js`) | Permissions, orchestration, ownership rules, transactions-by-ordering |
| Realtime (`realtime/*`) | Upgrade auth, protocol, in-memory Y.Docs, persistence |
| Data (`models/*`) | Mongoose schemas, enums, indexes |
| Serialisation (`serializers/*`) | Exact frontend response shapes |
| Cross-cutting (`middleware`, `utils`, `mail`, `config`) | Errors, logging, rate limits, email, configuration |

Global middleware order in `backend/src/app.js`:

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

Every async handler is wrapped by `asyncHandler`, so rejected promises reach
`errorHandler` instead of becoming unhandled rejections. Full layer diagrams,
request lifecycle, error flow, and concurrency notes are in
[`ARCHITECTURE.md`](./ARCHITECTURE.md).

---

## 6. Domain model

Eight MongoDB collections. The logical model is summarised below; field-level
constraints, indexes, and design reasoning are in
[`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md).

```mermaid
erDiagram
    USER ||--o{ SESSION : owns
    USER ||--o{ DOCUMENT : owns
    USER ||--o{ DOCUMENT_MEMBER : has
    USER ||--o{ DOCUMENT_INVITE : created
    USER ||--o{ VERSION : created
    DOCUMENT ||--o{ DOCUMENT_MEMBER : access
    DOCUMENT ||--o{ DOCUMENT_INVITE : pending
    DOCUMENT ||--o{ VERSION : history
    DOCUMENT ||--o{ DOCUMENT_UPDATE : log
    DOCUMENT ||--o{ DOCUMENT_SNAPSHOT : compacted
```

Key invariants:

- A document always has an `owner` row in `document_members`.
- `(docId, userId)` is unique in `document_members`.
- `(docId, email)` is unique in `document_invites`.
- `(docId, seq)` is unique in `document_updates`; `seq` orders replay.
- A snapshot records the highest `seq` it covers; covered updates are deleted
  only **after** the snapshot is durable.
- `users.email`, `sessions.tokenHash`, membership, invite, and update-sequence
  uniqueness are enforced by indexes.
- Yjs content is **not** stored on `documents`; it lives in
  `document_updates` + `document_snapshots`.
- Named versions store client-supplied ProseMirror JSON (`contentJSON`), not
  binary Yjs state.

---

## 7. API surface

Base URL: `http://localhost:4000/api` · WebSocket:
`ws://localhost:4000/ws/<documentId>`.

### 7.1 Endpoint index (25 REST operations + 1 WebSocket)

| # | Method | Path | Auth | Purpose |
| --- | --- | --- | --- | --- |
| 1 | `GET` | `/api/health` | public | Liveness |
| 2 | `POST` | `/api/auth/register` | public | Create account |
| 3 | `POST` | `/api/auth/login` | public | Sign in |
| 4 | `POST` | `/api/auth/refresh` | refresh cookie | Rotate refresh token |
| 5 | `POST` | `/api/auth/logout` | optional refresh | Revoke session |
| 6 | `GET` | `/api/auth/me` | access/refresh | Current profile |
| 7 | `PATCH` | `/api/auth/me` | access/refresh | Update name/avatar |
| 8 | `PATCH` | `/api/auth/password` | access/refresh | Change password |
| 9 | `GET` | `/api/docs?q=` | access | List/search documents |
| 10 | `POST` | `/api/docs` | access | Create document |
| 11 | `GET` | `/api/docs/:docId` | member | Document + members |
| 12 | `PATCH` | `/api/docs/:docId` | editor+ | Rename / preview text |
| 13 | `DELETE` | `/api/docs/:docId` | owner | Delete document |
| 14 | `GET` | `/api/docs/:docId/members` | member | Member list |
| 15 | `POST` | `/api/docs/:docId/members` | owner | Invite by email |
| 16 | `PATCH` | `/api/docs/:docId/members/:userId` | owner | Change role |
| 17 | `DELETE` | `/api/docs/:docId/members/:userId` | owner/self | Remove access |
| 18 | `DELETE` | `/api/docs/:docId/invites/:inviteId` | owner | Revoke invite |
| 19 | `POST` | `/api/docs/:docId/invites/:inviteId/resend` | owner | Resend invite email |
| 20 | `GET` | `/api/docs/:docId/versions` | member | List versions |
| 21 | `POST` | `/api/docs/:docId/versions` | editor+ | Save version |
| 22 | `GET` | `/api/docs/:docId/versions/:versionId` | member | Version detail |
| 23 | `POST` | `/api/docs/:docId/versions/:versionId/restore` | editor+ | Restore version |
| 24 | `DELETE` | `/api/docs/:docId/versions/:versionId` | owner/author | Delete version |
| 25 | `GET` | `/api/docs/:docId/export?format=` | member | File download |
| — | `WS` | `/ws/<docId>` or `/ws?doc=<docId>` | member | Yjs sync + awareness |

Route mounting (`backend/src/routes/index.js`):

```js
apiRouter.use('/auth', authRouter)
// Mounted before `/docs` so the nested version routes win.
apiRouter.use('/docs/:docId/versions', versionsRouter)
apiRouter.use('/docs', docsRouter)
```

### 7.2 Shared response shapes

- **PublicUser** — `{ id, name, email, avatarUrl }` (`src/serializers/user.js`).
- **DocumentSummary** — `{ id, title, role, previewText, createdAt, updatedAt, owner }`.
- **Member** — `{ userId, name, email, role, avatarUrl }`.
- **Invite** — `{ id, email, role, invitedBy, emailStatus, emailSentAt, createdAt }`; only returned to the owner.
- **VersionSummary** — `{ id, name, createdAt, createdBy, previewText }`.
- **VersionDetail** — summary + `previewHtml`, `contentJSON`.

Complete request bodies, status codes, error codes, and curl examples are in
[`API_REFERENCE.md`](./API_REFERENCE.md). The machine-readable contract is
`backend/docs/openapi.yaml` (OpenAPI 3.1, 25 REST operations; WebSocket is not
expressible in OpenAPI and is documented separately).

---

## 8. Authentication and authorization

### 8.1 Two-cookie model

| Cookie | Value | Lifetime | Path | Flags |
| --- | --- | --- | --- | --- |
| `access` | JWT `{ sub, sid }`, issuer `quill-api`, audience `quill-web` | 15 min | `/` | `HttpOnly`, `SameSite=Lax`, `Secure` in production |
| `refresh` | 48 random bytes, base64url (64 chars) | 7 days | `/api` | `HttpOnly`, `SameSite=Lax`, `Secure` in production |

- The raw refresh token is never stored. `sessions.tokenHash` is
  `HMAC-SHA256(token, REFRESH_TOKEN_SECRET)`.
- The refresh cookie is scoped to `/api`, not `/api/auth`, so **any** API request
  can silently mint a new access token. The frontend never needs a refresh timer.
- `COOKIE_DOMAIN` optionally widens cookies to a parent domain.
- There is **no** `Authorization` header support. Any client must send cookies.

### 8.2 Request authentication

`requireAuth` (`src/auth/middleware.js`):

1. Verifies the `access` JWT (signature, expiry, issuer, audience).
2. Checks that the session id in `sid` still exists, belongs to `sub`, and has
   not expired. This is what makes logout immediate.
3. If the access token is missing or invalid but a valid refresh session exists,
   signs a new access JWT and sets a new access cookie.
4. Otherwise clears stale cookies and throws `401 UNAUTHENTICATED`.

`req.auth` becomes `{ user, via: 'access' | 'refresh', sessionId }`.

### 8.3 Login and token issuance

```js
// src/services/auth.service.js
async function issueTokens(user, context) {
  const refreshToken = createRefreshToken()
  const session = await Session.create({
    userId: user._id,
    tokenHash: hashRefreshToken(refreshToken),
    expiresAt: refreshTokenExpiresAt(),
    userAgent: context.userAgent ?? null,
    ip: context.ip ?? null,
  })
  const accessToken = signAccessToken({
    sub: String(user._id),
    sid: String(session._id),
  })
  return { user: toPublicUser(user), accessToken, refreshToken }
}
```

- Passwords use **Argon2id**: `memoryCost: 19_456` KiB, `timeCost: 2`,
  `parallelism: 1`, `hashLength: 32`.
- Unknown emails verify a cached dummy hash so response timing does not reveal
  whether an account exists. Both failure paths return the same
  `401 INVALID_CREDENTIALS` message.
- `refresh()` deletes the presented session row before issuing a new token, so
  replaying a rotated token returns `401 SESSION_EXPIRED`.
- `changePassword()` verifies the current password, saves the new hash, and
  deletes every other session for the user.

### 8.4 Roles

`src/services/docs.service.js` defines:

```js
const ROLE_RANK = { viewer: 1, commenter: 2, editor: 3, owner: 4 }
```

| Action | viewer | commenter | editor | owner |
| --- | --- | --- | --- | --- |
| Read document / members | ✅ | ✅ | ✅ | ✅ |
| List / preview / export versions | ✅ | ✅ | ✅ | ✅ |
| Save / restore versions | — | — | ✅ | ✅ |
| Rename / update preview | — | — | ✅ | ✅ |
| Invite / change roles / remove others | — | — | — | ✅ |
| Delete document | — | — | — | ✅ |
| Delete a version | author only | author only | author only | any |
| Leave the document | ✅ | ✅ | ✅ | — |

`commenter` is currently read-only; comments are not implemented. The owner row
cannot be removed or have its role changed. Any member can remove themselves;
only the owner can remove someone else.

### 8.5 WebSocket authorization

The upgrade path performs the same cookie authentication, then checks
`document_members`. The role is captured at upgrade time and stored on the
connection. `WRITABLE_ROLES = new Set(['owner', 'editor'])` controls whether
client sync writes are accepted. A downgrade takes effect on the socket only
after reconnect; REST checks always read the current role.

---

## 9. End-to-end workflows

### 9.1 Registration with a pending invitation

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant R as auth.routes
    participant S as auth.service
    participant U as users
    participant I as document_invites
    participant M as document_members
    participant X as sessions

    B->>R: POST /api/auth/register {name,email,password}
    R->>S: register(input, context)
    S->>S: hash password (Argon2id)
    S->>U: create user
    S->>I: find invites by normalized email
    loop each pending invite
        S->>M: upsert {docId,userId} role = invite.role
    end
    S->>I: delete claimed invite rows
    S->>X: create refresh session (HMAC tokenHash, expiresAt)
    S->>S: sign access JWT {sub,sid}
    S-->>R: {user, accessToken, refreshToken}
    R-->>B: 201 + Set-Cookie access, refresh
```

The upsert uses `$setOnInsert`, so replaying a claim cannot duplicate or
overwrite a membership. Membership is written before invites are deleted: a
crash can repeat the grant, never lose it.

### 9.2 Concurrent editing and persistence

```mermaid
sequenceDiagram
    autonumber
    participant A as Client A
    participant B as Client B
    participant W as realtime/server
    participant P as protocol
    participant Y as Y.Doc entry
    participant D as docManager
    participant M as MongoDB

    A->>W: WebSocket upgrade + access cookie
    W->>W: origin check, session check, membership check
    W->>D: getEntry(docId)
    D->>M: newest snapshot + newer updates
    D->>Y: apply snapshot + tail
    W->>Y: setupConnection
    Y-->>A: sync step 1 + awareness snapshot
    A->>Y: sync step 2 / update
    Y->>Y: updateHandler
    Y-->>B: broadcast sync update (origin excluded)
    Y->>D: pending.push + scheduleFlush(1 s)
    D->>M: flushPending → mergeUpdates → insert document_updates (seq+1)
    D->>M: touch documents.updatedAt
    alt updatesSinceSnapshot >= 200
        D->>M: insert document_snapshots
        D->>M: delete updates <= snapshot.seq
        D->>M: delete older snapshots <= seq
    end
    Note over A,B: All peers converge through Yjs, including offline reconnects
```

Awareness frames are relayed immediately and never persisted. On disconnect, the
server removes the awareness client ids owned by that socket; a ping/pong
heartbeat terminates dead sockets. Full protocol details are in
[`ARCHITECTURE.md`](./ARCHITECTURE.md) §6 and
[`API_REFERENCE.md`](./API_REFERENCE.md) §9.

### 9.3 Save and restore a named version

```mermaid
sequenceDiagram
    autonumber
    participant C as Editor client
    participant R as versions.routes
    participant V as versions.service
    participant M as MongoDB
    participant Y as Live Y.Doc
    participant P as Other peers

    C->>R: POST /api/docs/:id/versions
    R->>V: createVersion(user, docId, body)
    V->>V: requireDocument(..., 'editor')
    V->>M: countDocuments; reject at 200
    V->>M: insert version {name, previewHtml, previewText, contentJSON}
    V-->>C: 201 VersionSummary

    C->>R: POST /api/docs/:id/versions/:vid/restore
    R->>V: restoreVersion(...)
    V->>V: requireDocument(..., 'editor')
    V->>M: find version belonging to this document
    V->>M: update document.updatedAt and previewText
    V-->>C: {doc, version detail}
    C->>Y: apply version.contentJSON in the collaborative editor
    Y-->>P: normal Yjs transaction, all peers converge
```

Restore is **content replacement**, not a CRDT rewind. Edits made after the
version was saved are discarded by the replacement. No server-side Yjs surgery
occurs; the client performs the edit inside the live document.

### 9.4 Export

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

    C->>R: GET /api/docs/:id/export?format=pdf
    R->>E: exportDocument(userId, docId, format)
    E->>E: normalizeFormat (markdown→md, word/doc→docx)
    E->>D: requireDocument(docId, userId)
    D-->>E: document + membership
    E->>DM: getEntry(docId)
    DM-->>E: live Y.Doc (loads snapshot + tail if needed)
    E->>DM: touch(entry)
    E->>Y: yXmlFragmentToProsemirrorJSON('default')
    Y-->>E: ProseMirror JSON
    E->>L: HTML / Markdown / text / PDFKit / docx
    L-->>E: string or Buffer
    E->>DM: scheduleEviction(entry)
    E-->>R: {filename, contentType, content}
    R-->>C: 200 + Content-Disposition + Cache-Control: no-store
```

Because the live Y.Doc is used, export includes edits still inside the one-second
flush window. Because export is read-only, the document is scheduled for eviction
instead of being kept resident.

---

## 10. Business logic by module

### 10.1 Authentication — `src/services/auth.service.js`

| Function | Behaviour |
| --- | --- |
| `register(input, context)` | Hash password → create user → claim pending invites → create session + tokens. Duplicate `E11000` becomes `409 EMAIL_TAKEN`. |
| `login(input, context)` | Load `passwordHash` explicitly → verify (dummy hash for unknown email) → re-claim pending invites → issue tokens. |
| `refresh(rawToken, context)` | Find session by HMAC, reject expired/missing, delete it, issue a new pair. |
| `findValidSession(rawToken)` | Read-only lookup used by `requireAuth` and the WebSocket upgrade. Deletes expired rows. |
| `logout(rawToken)` | `deleteMany` by token HMAC; idempotent when no cookie is present. |
| `updateProfile(userId, input)` | Partial `$set` for `name` / `avatarUrl`; `404 USER_NOT_FOUND` if the user vanished. |
| `changePassword(userId, input, sid)` | Verify current password, save new Argon2id hash, delete every other session. |
| `issueTokens(user, context)` | Create the refresh session row and sign the access JWT. |

### 10.2 Documents and members — `src/services/docs.service.js`

| Function | Behaviour |
| --- | --- |
| `requireDocument(docId, userId, minimumRole?)` | Validate ObjectId → load document → load membership → optional role assertion. Unknown id = `404`; non-member = `403`; insufficient role = `403 INSUFFICIENT_ROLE`. |
| `listDocuments(userId, search)` | Load memberships, build role map, query `_id: { $in: [...] }`, optional escaped case-insensitive regex on title/preview, sort `updatedAt: -1`, limit 200. |
| `createDocument(userId, input)` | Create document (title default `Untitled document`), create owner membership, roll back the document if membership creation fails. |
| `getDocument(userId, docId)` | Metadata + member list; pending invites only for the owner. |
| `updateDocument(userId, docId, input)` | Requires `editor`; partial `$set` of `title` / `previewText`; returns summary. |
| `deleteDocument(userId, docId)` | Requires `owner`; `discardDocument()` drops the live Y.Doc **without flushing**; then six deletes run in parallel (members, invites, updates, snapshots, versions, document). |
| `listMembers(userId, docId)` | Any member; members sorted by join time; invites only for the owner. |
| `inviteMember(userId, docId, input)` | Owner only. Existing account → membership immediately + notification email; unknown email → pending invite + invite email. Duplicate cases return 409. |
| `updateMemberRole(...)` | Owner only; refuses to change the owner row; saves the new role. |
| `removeMember(...)` | Owner can remove anyone; any member can remove themselves; owner cannot be removed. |
| `revokeInvite(...)` | Owner only; deletes a matching pending invite or returns 404. |
| `resendInvite(...)` | Owner only; sends synchronously and returns the refreshed access payload with delivery status. |

Email delivery helpers:

- `deliverInviteEmail(inviteId)` sends and records `emailStatus`,
  `emailSentAt`, `emailError` (truncated to 500 chars), and increments
  `emailAttempts`.
- `queueInviteEmail(inviteId)` runs after the HTTP response via `setImmediate`,
  so SMTP latency cannot fail the invite request.
- `queueDocumentSharedEmail(...)` notifies an existing account that a document
  was shared; fire-and-forget.

### 10.3 Pending invites — `src/services/invites.service.js`

`acceptPendingInvites(userId, email)`:

1. Normalise the email and load matching `document_invites`.
2. Upsert a `document_members` row with `$setOnInsert` for each invite.
3. Ignore duplicate-key races on `(docId, userId)`.
4. Delete the claimed invite rows.

Called from both `register()` and `login()`. The second call covers invitations
created between sign-up and first login, and database restores.

### 10.4 Versions — `src/services/versions.service.js`

| Function | Behaviour |
| --- | --- |
| `listVersions` | Any member; newest first; `limit(200)`; no content fields. |
| `getVersion` | Any member; version must belong to `docId`; returns `previewHtml` + `contentJSON`. |
| `createVersion` | Requires `editor`; count check against `MAX_VERSIONS_PER_DOCUMENT = 200`; inserts. |
| `restoreVersion` | Requires `editor`; loads version; updates `documents.updatedAt` and `previewText`; returns `{ doc, version }`. Content application is client-side. |
| `deleteVersion` | Any member may attempt; owner can delete any; otherwise only the author. |

A version is a **named application-level snapshot**, not a binary Yjs checkpoint.
The client supplies `previewHtml` / `previewText` / `contentJSON`; at least one of
`previewHtml` or `contentJSON` is required by the validator.

### 10.5 Export — `src/services/export.service.js`

| Format | Aliases | Output |
| --- | --- | --- |
| `html` | — | Complete styled HTML page |
| `txt` | — | Plain text with title |
| `md` | `markdown` | Markdown with title heading |
| `pdf` | — | PDFKit document |
| `docx` | `word`, `doc` | OOXML Word document |

Supported content is the StarterKit subset: headings, paragraphs, bullet and
ordered lists, blockquotes, code blocks, horizontal rules, hard breaks, and
bold/italic/strike/code marks. Unknown nodes fall back to their children. The
filename is a title slug, truncated to 80 characters, with `document` as the
fallback. Response headers:

```
Content-Type: <format MIME>
Content-Disposition: attachment; filename="product-spec.md"
Cache-Control: no-store
```

### 10.6 Realtime — `src/realtime/*`

| File | Responsibility |
| --- | --- |
| `server.js` | `WebSocketServer({ noServer: true })`, upgrade handling, manual cookie parsing, origin check, session/membership auth, connection setup, heartbeat, shutdown |
| `protocol.js` | y-websocket message types `0` sync, `1` awareness, `3` query awareness; binary encode/decode; write-role gate |
| `docManager.js` | In-memory `entries` / `loading` maps, broadcast, debounced flush, write chain, eviction, awareness cleanup, discard, shutdown drain |
| `persistence.js` | `loadState` (snapshot + tail), `flushPending` (merge + insert + touch), `takeSnapshot` (compact), `shouldCompact` |

Connection setup:

1. Validate `/ws` path and document id.
2. Validate `Origin` against `CLIENT_ORIGIN` or same-origin host.
3. Authenticate the access cookie, falling back to the refresh cookie.
4. Check the document exists and the user has a membership row.
5. Load or reuse the document entry.
6. Send server sync step 1 and the current awareness snapshot.
7. Register `message`, `close`, and `error` handlers.

Close codes: `4400` missing id, `4401` unauthenticated, `4403` origin/non-member,
`4404` invalid or missing document, `1011` unexpected upgrade failure. Rejections
are delivered as terminal WebSocket closes so `y-websocket` stops retrying.

---

## 11. Persistence internals

### 11.1 Load path

```js
const snapshot = await DocumentSnapshot.findOne({ docId }).sort({ seq: -1 }).lean()
if (snapshot) Y.applyUpdate(ydoc, toUint8Array(snapshot.state))
const tail = await DocumentUpdate.find({ docId, seq: { $gt: snapshot?.seq ?? 0 } })
  .sort({ seq: 1 })
  .lean()
for (const row of tail) Y.applyUpdate(ydoc, toUint8Array(row.update))
```

The newest snapshot plus every update with a greater `seq` is the **only** load
path. Updates are idempotent and commutative, so replaying an update is safe.

### 11.2 Write path

1. `entry.updateHandler` pushes the update to `entry.pending` and schedules a
   flush after `FLUSH_INTERVAL_MS` (default 1 s).
2. `flushAndMaybeCompact()` is queued on `entry.writeChain`, serialising all
   persistence work for that document.
3. `flushPending()` merges buffered updates with `Y.mergeUpdates()` and inserts
   **one** `document_updates` row with `seq + 1`.
4. `documents.updatedAt` is touched.
5. If `updatesSinceSnapshot >= SNAPSHOT_EVERY_UPDATES` (default 200 flushes),
   `takeSnapshot()` writes `Y.encodeStateAsUpdate(ydoc)`, deletes updates it
   covers, then deletes older snapshots it supersedes.

Ordering is deliberate: snapshot insert → delete covered updates → delete older
snapshots. A crash at any point leaves duplicate work (safe) or a still-valid
older snapshot; it does not lose committed operations.

### 11.3 Eviction and shutdown

- After the last socket closes, `scheduleEviction()` waits `DOC_EVICT_MS`
  (default 60 s), drains pending writes, writes a final snapshot, waits for the
  write chain, re-checks for reconnects, then destroys the Y.Doc and awareness.
- `flushAllAndDestroy()` does the same for every open document during graceful
  shutdown. `index.js` closes WebSockets first, then the HTTP server, then
  MongoDB, with a 10-second force-exit guard.
- `discardDocument()` (document delete) marks the entry closed, closes sockets
  with `4404`, clears timers, and destroys the Y.Doc **without flushing** so
  deleted content cannot be written back.

### 11.4 Known durability boundary

A hard process kill or power loss can lose at most the current debounce window
(default 1 s). Graceful shutdown, last-disconnect drain, and eviction eliminate
that window in normal operation. This is a documented trade-off, not an
oversight.

---

## 12. External integrations

| Integration | Implementation | Failure behaviour |
| --- | --- | --- |
| MongoDB | `mongoose.connect()` with `serverSelectionTimeoutMS: 10_000`, `maxPoolSize: 10`, `autoIndex: true` | Startup fails after 10 s; connection events are logged; the driver reconnects |
| SMTP | Nodemailer, cached transport; timeouts 8 s / 8 s / 15 s; implicit TLS on port 465 | `sendDocumentInviteEmail` never throws; returns `{ok:false,error}`; invite status becomes `failed` |
| Email fallback | No `SMTP_HOST` → log subject/link instead of sending | Invite is marked `sent` with console transport so development works offline |
| Yjs client | Standard `y-websocket` v3 binary protocol; shared fragment name `default` | Close codes are terminal for permanent failures |
| Auth providers | None; first-party email/password only | — |
| Object storage / CDN | None | Exports are generated and streamed by the API process |
| Payments / analytics | None | — |

---

## 13. Validation and error handling

### 13.1 Zod schemas

| Schema | Fields and rules |
| --- | --- |
| `registerSchema` | `name` trimmed 1–80; `email` trimmed, lower-cased, valid, ≤254; `password` 8–128 |
| `loginSchema` | `email` normalised; `password` 1–128 |
| `updateProfileSchema` | `name` trimmed 1–80 optional; `avatarUrl` valid URL ≤500, `""` → `null`, optional; at least one field |
| `changePasswordSchema` | `currentPassword` 1–128; `newPassword` 8–128; must differ |
| `createDocumentSchema` | `title` trimmed 1–200, optional |
| `updateDocumentSchema` | `title` optional 1–200; `previewText` ≤2000; at least one |
| `inviteMemberSchema` | `email` normalised; `role` ∈ `editor / commenter / viewer` |
| `updateMemberRoleSchema` | `role` ∈ `editor / commenter / viewer` |
| `createVersionSchema` | `name` trimmed 1–120; `previewHtml` ≤500 000; `previewText` ≤2000; `contentJSON` any JSON; at least one of `previewHtml` / `contentJSON` |

Query parameters are handled manually: `q` is trimmed and capped at 200
characters; `format` is normalised and rejected with 422 if unknown. Path ids
are checked with `mongoose.isValidObjectId()` in the services and mapped to 404.

`validateBody()` replaces `req.body` with the parsed value, so services receive
trimmed, lower-cased, normalised data.

### 13.2 Error envelope

```json
{
  "error": {
    "message": "Human-readable reason.",
    "code": "MACHINE_READABLE_CODE",
    "details": [{ "path": "password", "message": "Password must be at least 8 characters long." }]
  }
}
```

`details` is present for validation errors only.

| Source | Status | Code |
| --- | --- | --- |
| `ApiError` | its status | its code |
| `ZodError` | 422 | `VALIDATION_ERROR` |
| Mongoose `ValidationError` | 422 | `VALIDATION_ERROR` |
| Mongoose `CastError` | 400 | `INVALID_ID` |
| Body-parser parse failure | 400 | `MALFORMED_JSON` |
| Duplicate key `11000` | 409 | `CONFLICT` (register maps to `EMAIL_TAKEN`) |
| Auth limiter | 429 | `RATE_LIMITED` |
| Unknown route | 404 | `NOT_FOUND` |
| CORS rejection | 403 | `ORIGIN_NOT_ALLOWED` |
| Anything unexpected | 500 | `INTERNAL_ERROR` |

**Known gap:** a request body over the 1 MB `express.json` limit raises a
body-parser `entity.too.large` error that `errorHandler` does not map, so it
reaches the generic **500** path rather than a dedicated 413. A production
hardening pass should add that mapping.

---

## 14. Security posture

| Control | Implementation |
| --- | --- |
| Password storage | Argon2id, OWASP baseline; hash never returned (`select: false`) |
| Access token | Short-lived JWT, issuer/audience checked, session id embedded |
| Refresh token | 48 random bytes, HMAC-SHA256 at rest, TTL index, rotation on refresh |
| Immediate revocation | Session existence checked on every authenticated request |
| Logout | Refresh session deleted; cookies cleared |
| Password change | Other sessions revoked; current session retained |
| Login enumeration | Generic error message + dummy Argon2 verify for unknown emails |
| Cookies | `HttpOnly`, `SameSite=Lax`, `Secure` in production, scoped paths |
| CORS | Explicit `CLIENT_ORIGIN` allow-list with `credentials: true` |
| WebSocket origin | `CLIENT_ORIGIN` allow-list or same-origin host check |
| Authorization | Central `requireDocument` / `assertRole`; WebSocket write gate |
| Input validation | Zod, 1 MB body limit, escaped search regex |
| Rate limiting | 30 requests / 15 min / IP on register and login |
| Headers | Helmet defaults; `X-Powered-By` disabled |
| Sensitive logs | No passwords/tokens logged; errors logged server-side only |
| Download caching | `Cache-Control: no-store` on exports |
| Max frame size | `MAX_WS_PAYLOAD_BYTES` (default 5 MiB) |
| Dead sockets | Ping/pong heartbeat terminates unresponsive clients |

Known gaps / future hardening:

- No explicit CSRF token; defence relies on `SameSite=Lax`, CORS, and non-GET
  mutations.
- No email verification, password reset, or account deletion flow.
- No refresh-token reuse detection beyond rotation; parallel refresh races can
  invalidate one tab.
- Rate limiting is per-process and only on auth routes; no per-route quotas.
- No CSRF/audit log/CSP tuning beyond Helmet defaults.
- Role downgrades do not close an already-open WebSocket.

---

## 15. Configuration

All variables are parsed and validated by `backend/src/config/env.js` with Zod.
`.env` is loaded by Node's built-in loader when present; existing environment
variables take precedence, which lets tests inject values before import. Startup
fails with field-level messages if configuration is invalid. **No secret values
are documented here.**

| Variable | Required / default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | `development` / `test` / `production`; controls logs, cookies, trust proxy |
| `PORT` | `4000` | HTTP + WebSocket port |
| `MONGODB_URI` | **required** | MongoDB connection string, including database name |
| `ACCESS_TOKEN_SECRET` | **required**, ≥32 chars | Access JWT signing key |
| `REFRESH_TOKEN_SECRET` | **required**, ≥32 chars | Refresh-token HMAC key |
| `ACCESS_TOKEN_TTL_MINUTES` | `15` | Access JWT lifetime |
| `REFRESH_TOKEN_TTL_DAYS` | `7` | Refresh session / cookie lifetime |
| `CLIENT_ORIGIN` | `http://localhost:5173` | Comma-separated allowed origins (CORS + WebSocket) |
| `COOKIE_DOMAIN` | unset | Optional cookie domain |
| `SMTP_HOST` | unset | Enables real email delivery; unset = console transport |
| `SMTP_PORT` | `587` | SMTP port |
| `SMTP_SECURE` | `false` | Implicit TLS; also forced on port 465 |
| `SMTP_USER` / `SMTP_PASS` | unset | SMTP credentials, used only if both are set |
| `MAIL_FROM` | `Quill <no-reply@quill.local>` | Sender address |
| `APP_URL` | `http://localhost:5173` | Base URL for the “open document” invite link |
| `MAX_WS_PAYLOAD_BYTES` | `5 242 880` | Maximum single WebSocket frame (5 MiB) |
| `FLUSH_INTERVAL_MS` | `1000` | Debounce window for Yjs persistence |
| `SNAPSHOT_EVERY_UPDATES` | `200` | Flushes between snapshots |
| `DOC_EVICT_MS` | `60 000` | Idle time before eviction |
| `WS_HEARTBEAT_MS` | `30 000` | Ping/pong interval |
| `LOG_LEVEL` | `info` | `fatal` / `error` / `warn` / `info` / `debug` / `trace` / `silent` |

Generate secrets locally with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

---

## 16. Running and deploying

### 16.1 Local development

```bash
cd backend
npm install
cp .env.example .env          # Windows: Copy-Item .env.example .env
# fill MONGODB_URI, ACCESS_TOKEN_SECRET, REFRESH_TOKEN_SECRET
npm run dev
```

`npm run dev` uses `node --watch src/index.js`. The Vite frontend proxies `/api`
and `/ws` to port 4000, so no CORS configuration is needed in development.

Scripts:

| Command | Effect |
| --- | --- |
| `npm run dev` | Auto-restarting development server |
| `npm start` | Production-style start (`node src/index.js`) |
| `npm test` | `node --test --test-concurrency=1` |

Health check:

```bash
curl http://localhost:4000/api/health
# {"status":"ok","uptime":42,"timestamp":"..."}
```

### 16.2 Production checklist

1. Node.js `>=22` and a reachable MongoDB Atlas cluster.
2. Set all required environment variables; use ≥32-character secrets.
3. Set `NODE_ENV=production` (enables `Secure` cookies and `trust proxy`).
4. Terminate TLS at the reverse proxy; forward both `/api` and `/ws` to the same
   process, including `Upgrade` headers.
5. Set `CLIENT_ORIGIN` to the deployed frontend origin(s).
6. Keep a single backend instance unless a multi-instance realtime design is
   added — `docManager` is process-local.
7. Run behind the provided graceful shutdown: `SIGTERM` closes sockets, flushes
   and snapshots open documents, closes HTTP, then disconnects MongoDB, with a
   10-second force-exit guard.
8. Point liveness checks at `GET /api/health`.

The repository contains **no Dockerfile, CI workflow, infrastructure-as-code, or
deployment manifests**. Those are operational additions, not current code.

---

## 17. Performance and scalability

| Area | Current behaviour | Implication |
| --- | --- | --- |
| Document listing | Two indexed queries (memberships, then `$in` documents), capped at 200 | Fast for normal accounts; no pagination |
| Permission checks | One document read + one compound-index membership lookup per operation | Simple and predictable; one extra query per request |
| Auth | One indexed session existence check per authenticated request | Immediate revocation at the cost of a query |
| Password hashing | Argon2id asynchronous on the libuv threadpool (~19 MiB each) | Login bursts can saturate the threadpool; auth limiter mitigates |
| Realtime writes | Broadcast immediately; one merged Mongo row per 1 s window | Low write amplification; ≤1 s loss window on hard crash |
| Document load | Newest snapshot + short update tail | Bounded replay; snapshot creation costs memory proportional to state |
| Memory | One Y.Doc + awareness + connection set per open document | Eviction after 60 s idle; no global LRU or memory cap |
| Export | Runs in the API process; PDFKit/DOCX buffer output | Large documents can block the event loop; no job queue |
| Rate limiting | In-memory `MemoryStore`, auth routes only | Not shared across instances; no document-creation quotas |
| WebSocket fan-out | Linear in connections per document | Adequate for an MVP; no backpressure or per-socket frame budget |

Scaling limits are structural, not tuning parameters:

- Multiple API instances would each hold their own `docManager`, so the same
  document could have divergent in-memory Y.Docs. A Redis/pub-sub bridge, sticky
  room ownership, or a dedicated realtime service is required.
- MongoDB is the only durable store; there is no cache, queue, or object storage.
- Hard caps (200 documents, 200 versions) replace pagination.

---

## 18. Testing and debugging

### 18.1 Test suite

Run with:

```bash
cd backend
npm test
```

Verified result for this documentation pass:

```
tests 95
suites 27
pass 95
fail 0
duration_ms ~42945
```

| File | Tests | Focus |
| --- | --- | --- |
| `tests/auth.test.js` | 23 | Health, register, login, me, refresh, logout, profile, password, unknown routes |
| `tests/docs.test.js` | 41 | Auth guard, create/list/search, get/patch/delete, members, roles, invites, claim-on-register/login |
| `tests/export.test.js` | 11 | Auth, HTML, Markdown + alias, PDF, DOCX + alias, TXT, viewer access, empty document |
| `tests/realtime.test.js` | 5 | Upgrade auth, non-member rejection, two-client convergence, presence, viewer write drop, flush/snapshot/reload |
| `tests/versions.test.js` | 15 | Auth guard, create/list/get/restore/delete, limits, ownership rules, delete cascade |

Test design:

- `node:test` with `--test-concurrency=1` for deterministic shared state.
- `mongodb-memory-server` provides real Mongo semantics and indexes.
- `supertest` exercises the Express app in-process.
- Realtime tests start a real HTTP server and use real `ws` clients with
  `lib0` / `y-protocols` framing.
- Each test file sets environment variables **before** importing
  `src/config/env.js`; realtime tests shorten timers
  (`FLUSH_INTERVAL_MS=20`, `DOC_EVICT_MS=150`).

Only the **backend** has automated tests. The frontend has a production build
check (`npm run build`), not an automated test suite.

### 18.2 Debugging

| Need | Approach |
| --- | --- |
| Liveness | `GET /api/health` |
| Request tracing | pino-http logs method, URL, status, latency; set `LOG_LEVEL=debug` |
| Readable dev logs | `pino-pretty` is enabled when `NODE_ENV=development` |
| Silent test logs | Tests set `LOG_LEVEL=silent` |
| Realtime issues | Close codes `4400–4404` / `1011`; server logs connection and malformed-frame warnings |
| Persistence issues | Inspect `document_updates`, `document_snapshots`, `documents.updatedAt`; check flush/snapshot logs |
| Loaded documents | `realtime.loadedDocumentCount()` is returned by `createRealtimeServer`, but not exposed as an HTTP endpoint |
| Mongo state | Use Atlas Data Explorer or `mongosh` against the dev database |

There are no metrics, distributed traces, or dashboards in the codebase.

---

## 19. Limitations and future scope

Detailed rationale and implementation options are in
[`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) §10.

| Area | Current limitation | Recommended next step | Priority |
| --- | --- | --- | --- |
| Realtime scale | Process-local `docManager`; no cross-instance sync | Redis pub/sub bridge, sticky document ownership, or dedicated realtime service | High for scale |
| Live role changes | Role captured at upgrade; downgrade applies on reconnect | Periodic re-check or push a role-change/close message | High |
| Multi-document writes | No transactions; crash during cascade can orphan rows | Mongo transaction or background orphan cleanup | Medium |
| Index management | `autoIndex: true` on every start | Migration step; `autoIndex: false` in production | Medium |
| Body-limit errors | Over-1 MB bodies become 500 | Map `entity.too.large` to 413 | Medium |
| CSRF | No token; relies on `SameSite=Lax` + CORS | Double-submit token for cookie-auth mutations | Medium |
| Email identity | No verification; invites matched by email only | Verification flow + signed expiring invite tokens | Medium |
| Refresh security | Rotation only; no reuse detection | Token families + reuse detection + grace window | Medium |
| Version integrity | `contentJSON` unvalidated and unbounded | Server-side ProseMirror validation and size cap | Medium |
| Large exports | Synchronous in-process PDF/DOCX generation | Worker thread or job queue + signed download URL | Medium |
| Pagination | Hard caps at 200 | Cursor pagination for documents / versions / members | Medium |
| Search | Case-insensitive regex scan; text index unused | Atlas Search or `$text` with a maintained index | Low/Medium |
| Comments | `commenter` role is read-only | Comment model, anchors, realtime events | Product decision |
| Attachments | No images/files | Object storage, signed URLs, export support | Product decision |
| Account lifecycle | No deletion, reset, verification | Full account lifecycle endpoints | Product decision |
| Observability | Logs only | OpenTelemetry/Prometheus, dashboards, alerts | Operational |
| CI/CD | No pipeline or container | Lint, tests, build, image publish, deploy | Operational |
| Backups | Relies on Atlas | Restore drills, retention policy | Operational |
| Soft delete | Hard delete only | `deletedAt` tombstone + recovery | Low |
| Rate limits | Auth routes only, per process | Redis store + per-route quotas | Low/Medium |

---

## 20. Challenges and decisions summary

| Challenge | Implemented solution | Trade-off |
| --- | --- | --- |
| Reconstructing a CRDT without unbounded replay | Snapshot + update tail, `seq` ordering, compaction | Snapshot generation costs memory/time |
| Durability without per-keystroke writes | 1 s debounce + `mergeUpdates` + drain on disconnect/shutdown | ≤1 s loss on hard crash |
| Immediate logout with a JWT | `sid` claim + session existence check on every request | One extra indexed query |
| Refresh-token theft | HMAC-at-rest, unique index, rotation, TTL, password-change revocation | Parallel refresh races |
| Login account enumeration | Dummy Argon2 hash + identical error | Extra CPU on invalid logins; mitigated by rate limit |
| Inviting users who have no account | Separate `document_invites` + `$setOnInsert` claim | Email possession is unverified |
| Read-only enforcement against custom clients | Protocol-level sync-message gate | Role changes need reconnect |
| Cookie auth for WebSocket on the same port | `noServer` upgrade + manual cookie parsing + origin check | Duplicated auth logic, no Express middleware |
| Deleting a document that is open | `discardDocument()` without flush, then cascade | In-flight edits intentionally lost |
| Deterministic realtime tests | Real HTTP/WS + `mongodb-memory-server` + shortened timers | Serial test run, ~43 s |
| Five export formats from live CRDT state | `y-prosemirror` JSON + custom writers/PDFKit/docx | StarterKit subset only; synchronous CPU |
| Cross-origin cookies | Explicit CORS allow-list + `SameSite=Lax` | No explicit CSRF token |
| Safe configuration | Zod env schema, fail fast, no secret echo | A typo stops startup by design |
| Memory growth from open documents | Idle eviction, awareness cleanup, frame cap | No global LRU or memory budget |

Full problem/solution narratives, alternatives, and inferred risks are in
[`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) §9.

---

## 21. Conclusion

The backend is a complete, coherent implementation of the Quill MVP:

- Cookie-based authentication with Argon2id, short-lived JWTs, rotating opaque
  refresh tokens, immediate revocation, and silent renewal.
- Document, membership, invitation, and role management with centralised
  permission checks.
- Real Yjs collaboration over the standard `y-websocket` protocol, with
  server-enforced read-only roles and presence cleanup.
- Crash-safe-enough persistence using merged update rows, periodic snapshots,
  per-document write serialisation, idle eviction, and graceful shutdown.
- Named versions with client-applied restore, and export to HTML, TXT, Markdown,
  PDF, and Word.
- A deterministic 95-test backend suite covering auth, documents, invites,
  realtime convergence, persistence, versions, export, and cascades.

The main engineering constraints are deliberate MVP boundaries: one process, no
transactions, no pagination, no comments, no email verification, and no
multi-instance realtime. They are documented rather than hidden, and the future
scope section gives a concrete path beyond them.

---

## 22. Documentation map

| Document | Contents |
| --- | --- |
| **`BACKEND_DOCUMENTATION.md`** (this file) | Complete overview, stack, API index, workflows, configuration, testing, limitations, verification |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Layers, module map, request lifecycle, realtime protocol, persistence pipeline, error flow, startup/shutdown, concurrency, deployment topology |
| [`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md) | Every collection, field, index, relationship, query pattern, data lifecycle, schema risks, alternatives |
| [`API_REFERENCE.md`](./API_REFERENCE.md) | Every endpoint with auth, body, validation, response, errors, curl/Postman examples, error catalogue, WebSocket details |
| [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) | Technology rationale, alternatives, trade-offs, 14 challenge narratives, future scope |

Existing project references (not modified by this documentation task):

- `backend/docs/API.md` — earlier human-readable API reference.
- `backend/docs/openapi.yaml` — OpenAPI 3.1, 25 REST operations.
- `backend/README.md` — setup, environment, contract, persistence notes.
- `README.md`, `FEATURES.md`, `PLAN.md` — project-level overview and roadmap.

---

## 23. Verification appendix

### 23.1 Source reviewed

All backend application source was read before writing:

- Entry/composition: `src/index.js`, `src/app.js`.
- Configuration/database: `src/config/env.js`, `src/db/mongoose.js`.
- Auth: `src/auth/{password,jwt,tokens,cookies,middleware}.js`.
- Middleware/utils: `src/middleware/{validate,errorHandler,notFound,rateLimit}.js`,
  `src/utils/{ApiError,asyncHandler,logger}.js`.
- Models: all eight files under `src/models/`.
- Routes: `src/routes/{index,auth.routes,docs.routes,versions.routes}.js`.
- Services: `src/services/{auth,docs,invites,versions,export}.service.js`.
- Realtime: `src/realtime/{server,protocol,docManager,persistence}.js`.
- Serializers/validators/mail: `src/serializers/*`, `src/validators/*`,
  `src/mail/mailer.js`.
- Tests: all five files under `backend/tests/`.
- Configuration surface: `backend/package.json`, `backend/.env.example`
  (names/defaults only), `backend/.gitignore`.

### 23.2 Endpoint audit

- 25 REST operations + 1 WebSocket endpoint were enumerated from the routers and
  matched against the existing OpenAPI spec (25 `operationId` entries).
- Every documented route was exercised by at least one integration test, except
  `GET /api/health`'s exact timestamp/uptime values (asserted by shape).
- Response shapes were checked against `src/serializers/*` and the assertions in
  `backend/tests/*.test.js`.
- No endpoint was invented. Aliases (`markdown`, `word`, `doc`) and close codes
  were verified in `export.service.js` and `realtime/server.js`.

### 23.3 Data model audit

- Eight collections, all fields, enums, defaults, and indexes were checked
  against the Mongoose schemas.
- Collection names were checked where explicitly supplied:
  `document_members`, `document_invites`, `versions`, `document_updates`,
  `document_snapshots`.
- No secret or live connection string is included in any document. Only
  `.env.example` variable names/defaults are reproduced.

### 23.4 Test evidence

```text
$ cd backend && npm test
tests 95
suites 27
pass 95
fail 0
cancelled 0
skipped 0
todo 0
duration_ms 42945.2285
```

The frontend production build was verified during the export feature work; it
was **not re-run** during this documentation-only pass because no application
code changed. There is no frontend automated test suite in the repository.

### 23.5 Documentation integrity

- The five files live in `backend/docs/`, alongside the existing `API.md` and
  `openapi.yaml`, and cross-link to each other.
- Mermaid diagrams cover system context, domain relationships, request
  lifecycle, authentication, realtime upgrade/frames, persistence, error flow,
  startup/shutdown, and end-to-end sequences.
- Tables cover technology choices, endpoints, roles, schemas, indexes,
  environment variables, errors, tests, limitations, and verification.
- File paths and function names refer to real code in `backend/src`.
- Implementation status distinguishes what exists from what is recommended.

### 23.6 Findings and caveats

1. **`backend/README.md` is partially stale.** It says the frontend restores
   versions client-side so “no restore endpoint is required”, but a restore
   endpoint exists and is tested. It also lists an older `versions` schema
   (`state`, `seq`) while the model stores `previewHtml`, `previewText`, and
   `contentJSON`. These new documents follow the source code. The old README was
   not modified; this task only added the new documents to `backend/docs/`.
2. **Oversized JSON bodies are not mapped to 413.** `express.json({limit:'1mb'})`
   raises `entity.too.large`, which falls through to the generic 500 handler.
3. **Version cap is advisory under concurrency.** Two simultaneous saves can
   exceed 200 because the count check and insert are separate operations.
4. **Cascade deletes are not transactional.** A crash mid-delete can leave
   unreachable orphan rows.
5. **Role changes do not affect open sockets.** Reconnect is required for a
   downgrade to apply to realtime writes.
6. **No load or soak testing was performed.** Performance statements describe
   the implementation’s structure, not measured production capacity.
7. **No production deployment was observed.** Deployment guidance is based on
   `src/app.js`, `src/index.js`, the reverse-proxy assumptions in comments, and
   standard requirements for cookie-authenticated WebSockets.

### 23.7 Open questions for the project owner

These do not block the documentation, but they affect future design:

- What is the expected concurrent-document and concurrent-editor scale? This
  decides whether Redis pub/sub, sticky rooms, or a separate realtime service is
  the right next step.
- Is the deployment target a single VM, a PaaS with one instance, or a
  multi-instance container platform?
- Which email provider and sending domain will be used in production?
- Are comments, attachments/images, or public sharing links planned? They change
  the role model, export coverage, and storage design.
- What retention is required for versions, snapshots, and audit data?
- Is email verification or SSO required for the intended user base?
- Should account deletion and data export (privacy requests) be supported?
