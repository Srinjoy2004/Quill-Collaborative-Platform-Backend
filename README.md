# Backend

Express + MongoDB (Atlas) + Yjs server for the Quill collaborative editor.
The frontend in `../frontend` expects the API contract documented below.

Stack: Node.js 24, Express 5, Mongoose 9, **JavaScript (CommonJS)**, `argon2`,
`jsonwebtoken`, `zod`, `helmet`, `cors`, `express-rate-limit`, `pino`,
`ws`, `yjs`, `y-protocols`, `lib0`, `nodemailer`.

No build step: the app runs straight from `src/` with `node` / `node --watch`.

## Status

📖 **API reference:** [`docs/API.md`](docs/API.md) ·
[`docs/openapi.yaml`](docs/openapi.yaml) (OpenAPI 3.1)

| Layer | State |
| --- | --- |
| **Auth** — register / login / logout / refresh / me / profile / password, JWT cookies, Argon2id | ✅ implemented |
| **Documents** — create / rename / delete / list / search, members & roles | ✅ implemented |
| **Invitations** — pending email invites, SMTP delivery with console fallback, resend | ✅ implemented |
| **Realtime** — WebSocket upgrade auth, Yjs sync, awareness, read-only gate | ✅ implemented |
| **Persistence** — update log, snapshots, eviction, shutdown flush | ✅ implemented |
| **Versions / export** - named versions, preview, restore, HTML/TXT/Markdown/PDF/Word download | ✅ implemented |

### What the auth layer does

- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`,
  `POST /api/auth/refresh`, `GET /api/auth/me`.
- Profile: `PATCH /api/auth/me` (name + avatar URL) and
  `PATCH /api/auth/password` (verifies the current password, then revokes every
  other session while keeping the current one signed in).
- Passwords hashed with **Argon2id** (OWASP baseline parameters), never logged
  or returned.
- **httpOnly cookies**: `access` (JWT, 15 min, `Path=/`) and `refresh` (opaque
  64-char token, 7 days, `Path=/api`, stored in Mongo only as an HMAC).
- Refresh tokens are **rotated** on every `/auth/refresh`; replaying an old one
  returns 401 and clears the cookies.
- `requireAuth` **silently renews** an expired access token from the refresh
  cookie, so the current frontend (which never calls `/auth/refresh`) keeps the
  user signed in.
- Access tokens carry their session id, so **logout revokes them immediately**
  rather than waiting for expiry.
- Login timing is equalised for unknown emails; errors are generic.
- Auth routes are rate limited (30 requests / 15 min / IP, disabled in tests).

### What the documents layer does

- `GET /api/docs?q=` lists the caller's documents (role included), newest
  activity first; `q` searches title and preview text case-insensitively.
- `POST /api/docs` creates the document **and** its `owner` membership.
- `GET /api/docs/:id` returns metadata plus the full member list; non-members
  get `403`, unknown ids `404`.
- `PATCH /api/docs/:id` lets editors/owners rename and update `previewText`.
- `DELETE /api/docs/:id` is owner only and removes the membership rows too.
- Members: invite an existing account by email, change roles, remove people
  (or leave yourself). Only the owner can manage other members, and the owner
  role can never be changed or removed.

### What the realtime layer does

- Serves `/ws/<documentId>` (and `/ws?doc=<documentId>`) on the same HTTP server
  as the REST API: `upgrade` → validate `Origin` → authenticate the cookie →
  check `document_members` → load the in-memory `Y.Doc`.
- Implements the standard `y-websocket` binary protocol: sync step 1/2, Yjs
  updates and awareness (cursors/presence), so the browser provider works with
  no custom client code.
- Streams edits to every peer immediately; awareness messages are relayed but
  never stored.
- Enforces roles on the wire: `viewer`/`commenter` get sync data but their sync
  step 2 and update frames are dropped. `editor`/`owner` have full access.
- Removes awareness state on disconnect; a ping/pong heartbeat terminates dead
  sockets so ghost presences do not stick around.
- Buffers updates and flushes merged rows to `document_updates` after ~1 s.
  Idle documents are flushed, compacted into `document_snapshots`, and evicted
  after 60 s. Snapshot writing happens before covered updates are deleted, so a
  crash can only duplicate (idempotently replay), never lose, operations.
- `SIGINT`/`SIGTERM` closes sockets, flushes and snapshots open documents, then
  disconnects Mongo. Deleting a document also drops its live realtime state.

## Folder structure

```
src/
├─ index.js                 # boot: env → Mongo → HTTP server + graceful shutdown
├─ app.js                   # Express app: helmet, cors, json, cookies, routes, errors
├─ config/env.js            # Zod-validated environment (native .env loader)
├─ db/mongoose.js           # Mongo connection lifecycle
├─ models/
│  ├─ User.js               # name, email (unique), passwordHash (select: false), avatarUrl
│  ├─ Session.js            # hashed refresh tokens + TTL index
│  ├─ Document.js           # title, ownerId, previewText + timestamps
│  ├─ DocumentMember.js     # docId + userId unique, role enum
│  └─ DocumentInvite.js     # pending invite: docId + email unique, role enum
├─ auth/
│  ├─ password.js           # Argon2id hash / verify
│  ├─ jwt.js                # sign / verify access tokens
│  ├─ tokens.js             # refresh token generation + HMAC hashing
│  ├─ cookies.js            # access / refresh cookie helpers
│  └─ middleware.js         # requireAuth (+ silent renewal)
├─ services/
│  ├─ auth.service.js       # register, login, refresh, findValidSession, logout
│  ├─ docs.service.js       # documents CRUD, search, members, role checks
│  └─ invites.service.js    # claim pending invitations on register / login
├─ serializers/
│  ├─ user.js               # PublicUser: { id, name, email, avatarUrl }
│  └─ document.js           # DocumentSummary + Member + Invite
├─ validators/
│  ├─ auth.schemas.js
│  └─ docs.schemas.js
├─ middleware/              # validateBody, errorHandler, notFound, rateLimit
├─ mail/
│  └─ mailer.js             # SMTP via nodemailer, console fallback, invite template
├─ routes/                  # auth.routes.js, docs.routes.js, index.js
└─ utils/                   # logger (pino), ApiError, asyncHandler

docs/
├─ API.md                   # human-readable API reference
└─ openapi.yaml             # OpenAPI 3.1 spec
```

## Running locally

The frontend dev server proxies both `/api` and `/ws` to `http://localhost:4000`,
so the backend only needs to listen on port 4000.

```bash
cd backend
npm install
cp .env.example .env        # then fill MONGODB_URI + the two secrets
npm run dev
```

A `.env` with generated secrets is already present locally — just paste your
**MongoDB Atlas** connection string into `MONGODB_URI`:

```env
MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/quill?retryWrites=true&w=majority
```

Generate fresh secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Environment variables:

```env
NODE_ENV=development
PORT=4000
MONGODB_URI=mongodb+srv://...
ACCESS_TOKEN_SECRET=...          # >= 32 chars
REFRESH_TOKEN_SECRET=...         # >= 32 chars
ACCESS_TOKEN_TTL_MINUTES=15
REFRESH_TOKEN_TTL_DAYS=7
CLIENT_ORIGIN=http://localhost:5173
# COOKIE_DOMAIN=localhost
LOG_LEVEL=info

# Email — optional; printed to the log when SMTP_HOST is empty
# SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_SECURE=false
# SMTP_USER=
# SMTP_PASS=
MAIL_FROM=Quill <no-reply@quill.local>
APP_URL=http://localhost:5173
```

### Scripts

```bash
npm run dev        # node --watch src/index.js (auto-restart)
npm start          # node src/index.js
npm test           # node --test + supertest + mongodb-memory-server
```

Once the server is up, `GET http://localhost:4000/api/health` should return
`{ "status": "ok" }`.

---

## Conventions

- All IDs are returned as **strings** (`id`), never Mongo `_id` objects.
- All request and response bodies are JSON, except exports and websocket frames.
- Auth uses **httpOnly cookies** (no `Authorization` header):
  - `access` — JWT, 15 minutes, `Path=/`, `SameSite=Lax`, `Secure` in production.
  - `refresh` — rotating refresh token, 7 days, `Path=/api` (widened from
    `/api/auth` so any API request can silently renew the access token).
- Cookies are sent automatically by the browser on both `fetch` and the
  websocket upgrade, so the frontend needs no token handling.
- Validate every body with Zod.
- Errors use a single envelope:

```json
{ "error": { "message": "Human readable reason", "code": "OPTIONAL_CODE" } }
```

| Status | Meaning |
| --- | --- |
| 400 | Malformed request |
| 401 | Not authenticated / bad credentials |
| 403 | Authenticated but not allowed |
| 404 | Document / version not found |
| 409 | Conflict (e.g. email already invited) |
| 422 | Validation failed |
| 429 | Rate limited |

`GET /api/auth/me` returning `401` is normal when the visitor is signed out.

---

## REST API

### Auth

#### `POST /api/auth/register`

```json
{ "name": "Ada Lovelace", "email": "ada@example.com", "password": "at-least-8-chars" }
```

`201` → `{ "user": { "id", "name", "email", "avatarUrl": null } }` and sets cookies.
Hash with Argon2id. `409` if the email is already registered.

#### `POST /api/auth/login`

```json
{ "email": "ada@example.com", "password": "..." }
```

`200` → `{ "user": { ... } }` and sets cookies. `401` with a generic message.

#### `POST /api/auth/logout`

`204`. Clears both cookies.

#### `GET /api/auth/me`

`200` → `{ "user": { ... } }` or `401`.

### Documents

`DocumentSummary`:

```json
{
  "id": "665f...",
  "title": "Product spec",
  "role": "owner",
  "previewText": "The first ~600 characters of plain text…",
  "createdAt": "2026-12-11T09:00:00.000Z",
  "updatedAt": "2026-12-11T10:30:00.000Z",
  "owner": { "id": "665e...", "name": "Ada Lovelace" }
}
```

#### `GET /api/docs?q=<search>`

`200` → `{ "docs": [ DocumentSummary, ... ] }`

Only documents the current user is a member of. `q` matches title and
preview text (case-insensitive, Mongo text/regex). Sort by `updatedAt` desc.

#### `POST /api/docs`

```json
{ "title": "Untitled document" }
```

`201` → `{ "doc": DocumentSummary }` with `role: "owner"`.
Creates the document **and** an owner row in `document_members`.

#### `GET /api/docs/:id`

`200`:

```json
{
  "doc": {
    "...DocumentSummary fields...": true,
    "members": [
      {
        "userId": "665e...",
        "name": "Ada Lovelace",
        "email": "ada@example.com",
        "role": "owner",
        "avatarUrl": null
      }
    ]
  }
}
```

`403` for non-members, `404` if missing.

#### `PATCH /api/docs/:id`

Editors and owners only.

```json
{ "title": "Roadmap Q1", "previewText": "Optional plain-text projection…" }
```

Both fields optional. `200` → `{ "doc": DocumentSummary }` (no members needed).

#### `DELETE /api/docs/:id`

Owner only. `204`. Deletes the document, its membership rows, pending
invitations and its realtime state: `document_updates`, `document_snapshots`
and any in-memory `Y.Doc`.

### Members

#### `GET /api/docs/:id/members`

Any member. `200` → `{ "members": [ Member, ... ], "invites": [ Invite, ... ] }`.
`invites` is only populated for the owner.

#### `POST /api/docs/:id/members`

Owner only.

```json
{ "email": "grace@example.com", "role": "editor" }
```

Roles: `editor` | `commenter` | `viewer`. If the email belongs to an existing
account the membership is created immediately and a notification email is sent;
otherwise a **pending invite** is stored, emailed, and claimed automatically
when that email registers or signs in. `201` → `{ "members": [ ... ], "invites": [ ... ] }`.
`409 ALREADY_A_MEMBER` if they already have access, `409 ALREADY_INVITED` if the
email is already pending.

Emails are sent after the response, with Nodemailer when `SMTP_HOST` is set and
to the backend log otherwise. For pending invites the delivery status
(`pending` / `sent` / `failed`) is stored on the invite and returned to the owner.

#### `PATCH /api/docs/:id/members/:userId`

Owner only. `{ "role": "viewer" }` → `{ "members": [ ... ], "invites": [ ... ] }`.
The owner cannot demote themselves.

#### `DELETE /api/docs/:id/members/:userId`

Owner only (or the member removing themselves). `204`. The owner cannot be
removed.

#### `DELETE /api/docs/:id/invites/:inviteId`

Owner only. Revokes a pending invitation. `200` →
`{ "members": [ ... ], "invites": [ ... ] }`.

#### `POST /api/docs/:id/invites/:inviteId/resend`

Owner only. Sends the invitation email again and waits for the result. `200` →
the access lists, where the invite's `emailStatus` is `sent` or `failed`.

### Versions

A version is a named snapshot of the Yjs state plus a preview captured by the
client. The frontend restores versions **client-side** by applying
`contentJSON` inside the live collaborative editor, so **no restore endpoint is
required**.

`VersionSummary`:

```json
{
  "id": "6660...",
  "name": "Before the launch rewrite",
  "createdAt": "2026-12-11T10:00:00.000Z",
  "createdBy": { "id": "665e...", "name": "Ada Lovelace" },
  "previewText": "First lines of the document…"
}
```

#### `GET /api/docs/:id/versions`

Any member. `200` → `{ "versions": [ VersionSummary, ... ] }`, newest first.

#### `POST /api/docs/:id/versions`

Editors and owners only.

```json
{
  "name": "Before the launch rewrite",
  "previewHtml": "<h1>…</h1>",
  "previewText": "Plain text preview",
  "contentJSON": { "type": "doc", "content": [] }
}
```

`201` → `{ "version": VersionSummary }`.

At least one of `previewHtml` / `contentJSON` is required. Versions are capped at
200 per document. The list shape omits content; the detail shape includes
`previewHtml` and `contentJSON`.

#### `GET /api/docs/:id/versions/:versionId`

Any member. `200` → `{ "version": { ...VersionSummary, "previewHtml": "...", "contentJSON": {...} } }`.

#### `POST /api/docs/:id/versions/:versionId/restore`

Editors and owners. Validates access, touches the document `updatedAt` /
`previewText`, and returns `{ doc, version }`. The client applies `contentJSON`
inside the collaborative editor, so the restore is a normal Yjs transaction and
reaches every peer. It is content replacement, not a CRDT rewind.

#### `DELETE /api/docs/:id/versions/:versionId`

The owner can delete any version; an editor can delete only their own. `204`.

### Export

#### `GET /api/docs/:id/export?format=html|txt|md|pdf|docx`

Any member. `markdown` is accepted as an alias for `md`, and `word` / `doc` for
`docx`.

Responds with a file download:

```
Content-Type: text/html | text/plain | text/markdown | application/pdf |
              application/vnd.openxmlformats-officedocument.wordprocessingml.document
Content-Disposition: attachment; filename="product-spec.html"
Cache-Control: no-store
```

The current `Y.XmlFragment` named `default` is converted with `y-prosemirror`
into ProseMirror JSON, then serialized by small HTML / Markdown / plain-text
writers, PDFKit (PDF), or `docx` (Word). When the document is open the live Y.Doc
is used (including edits from the last flush window); otherwise it is loaded from
snapshot + update log and scheduled for eviction again. HTML is a complete styled
page; Markdown, text, PDF, and Word include the document title as a heading or
title paragraph.

---

## WebSocket / Yjs sync

- URL: `wss://host/ws/:docId` — the frontend uses `ws(s)://…/ws` as the
  provider base URL and y-websocket appends the document id. `/ws?doc=<id>` is
  also accepted.
- Auth: cookies are sent on the upgrade request. The server reads the access
  JWT (falling back to the refresh cookie) and checks document membership during
  `upgrade`. The `Origin` header is validated against `CLIENT_ORIGIN`.
- Rejections are sent **after** accepting the upgrade as a terminal close, so
  the browser provider emits `closed` instead of retrying: `4400` (missing id),
  `4401` (auth), `4403` (origin/forbidden), `4404` (not found), `1011` (unexpected
  error). The frontend refreshes once on `4401` and stops reconnecting on any
  `4400–4499` code.
- Protocol: standard Yjs binary messages:
  - `0` sync (`syncProtocol`)
  - `1` awareness (`awarenessProtocol`)
- On connect: send sync step 1, then all awareness states. Relay updates to
  every other connection for the document.
- Awareness is ephemeral; never persist it. Remove a client's state on close;
  a ping/pong heartbeat terminates dead sockets.
- The shared fragment name is **`default`** (`ydoc.getXmlFragment('default')`).
- Read-only enforcement: for `viewer` and `commenter` connections, ignore
  client sync writes (step 2 / update messages) while still serving sync steps.
  The role is captured at upgrade time.
- `maxPayload`: `MAX_WS_PAYLOAD_BYTES` (default 5 MB).
- Close all sockets with `1001` on shutdown, after flushing documents.

### Persistence model

```
documents            { _id, title, ownerId, previewText, createdAt, updatedAt }
document_members     { docId, userId, role, createdAt }
document_invites     { docId, email, role, invitedBy, createdAt,
                       emailStatus, emailSentAt, emailAttempts, emailError }
document_updates     { docId, seq, update: BinData, createdAt }
document_snapshots   { docId, seq, state: BinData, createdAt }
versions             { docId, name, state, seq, previewHtml, previewText,
                       contentJSON, createdBy, createdAt }
users                { _id, name, email, passwordHash, avatarUrl, createdAt }
```

Indexes:

```js
users:             { email: 1 } unique
document_members:  { docId: 1, userId: 1 } unique, { userId: 1 }
document_invites:  { docId: 1, email: 1 } unique, { email: 1 }
document_updates:  { docId: 1, seq: 1 } unique
document_snapshots:{ docId: 1, seq: -1 }
documents:         { ownerId: 1 }, text index { title, previewText }
versions:          { docId: 1, createdAt: -1 }
```

Load: newest snapshot + all updates with a greater `seq`. Flush: debounce
updates ~1 s, store one `Y.mergeUpdates` per flush. Compact every ~200 updates
or 5 minutes: write a snapshot, then delete updates covered by it. See
`PLAN.md` §5 for the exact algorithm and the eviction/graceful-shutdown notes.

---

## CORS

With the Vite proxy the frontend is same-origin, so CORS is only needed if you
run the client on a different origin. Then:

```js
cors({ origin: process.env.CLIENT_ORIGIN, credentials: true })
```

Also validate the `Origin` header on the websocket upgrade.
