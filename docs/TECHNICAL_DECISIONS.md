# Quill Backend — Technical Decisions

This document records **why** the backend is built the way it is: technology
choices, alternatives, trade-offs, and the concrete engineering problems the
implementation solves. Challenges are grounded in code, comments, configuration,
and tests. Where a point is a reasonable inference rather than something the
repository proves, it is labelled **[Inferred]**.

---

## 1. Runtime and language

### 1.1 Node.js 22 + JavaScript (CommonJS)

| Aspect | Decision |
| --- | --- |
| Runtime | Node.js `>=22` (`backend/package.json`) |
| Language | Plain JavaScript, `'use strict'` at the top of every file |
| Modules | CommonJS (`require` / `module.exports`) |
| Build step | None |

**Why Node.js:** the realtime layer is I/O-bound and event-driven; Yjs and
`y-protocols` are JavaScript libraries; one runtime serves REST and WebSocket on
the same port. Node 22 supplies `process.loadEnvFile()` (used in
`src/config/env.js`), native `fetch` (not used server-side), and a stable test
runner.

**Why CommonJS:** the backend was authored as a plain Node service with no
transpiler. CommonJS avoids an ESM migration and keeps `require` order explicit —
important because `env.js` must run before modules that read configuration.

**Why no TypeScript:** the frontend is TypeScript, but the backend relies on Zod
for runtime validation (the part TypeScript cannot provide) and JSDoc for editor
hints. A TypeScript build would add a compile step and configuration without
removing the need for runtime validation.

**Trade-offs:** no compile-time type checking; refactors rely on tests and
JSDoc. CommonJS is increasingly legacy for new libraries; several dependencies
are ESM-first, though the ones used here ship CJS builds.

**Alternative:** NestJS (structure + DI + TS), Fastify (faster JSON), Koa
(smaller), ESM + TS. The chosen stack optimises for directness and low
ceremony.

---

## 2. HTTP framework and middleware

### 2.1 Express 5

**Where:** `src/app.js`, all `src/routes/*.js`.

**Why:**

- The routing needs are conventional (nested routers, `mergeParams`).
- Express 5 natively forwards rejected promises from async handlers, and the
  code still wraps handlers with `asyncHandler` for explicitness and
  compatibility.
- Middleware composition makes the global request pipeline readable in ~40
  lines.

**Alternatives:** Fastify (schema-first, faster), NestJS (opinionated,
decorator-heavy), Koa (minimal). Express has the smallest conceptual overhead for
this route surface.

**Trade-offs:** Express is unopinionated, so validation, error mapping, and
serialisation are hand-built. Its default error handling is weak, which is why
`errorHandler.js` exists.

### 2.2 `helmet`

**Where:** `app.use(helmet())`.

Sets security headers (CSP defaults, `X-Content-Type-Options`, frame options,
referrer policy, HSTS in suitable deployments) and removes `X-Powered-By`
(reinforced by `app.disable('x-powered-by')`). No custom configuration: the API
returns JSON and files, so defaults are appropriate. HSTS only takes effect over
HTTPS.

### 2.3 `cors`

**Where:** `src/app.js`.

An explicit allow-list from `CLIENT_ORIGIN` (comma-separated), with
`credentials: true`. Requests without an `Origin` header (curl, server-to-server)
are allowed; unknown origins receive `403 ORIGIN_NOT_ALLOWED` from the CORS
callback.

**Why not `origin: true`:** reflecting any origin with credentials would let any
site make authenticated calls with the user's cookies. The allow-list is a
security requirement, not a convenience.

### 2.4 `cookie-parser`

Parses `Cookie` into `req.cookies`. The WebSocket upgrade path cannot use it
(Express does not handle `upgrade`), so `realtime/server.js` implements an
equivalent parser.

### 2.5 `pino` + `pino-http`

**Where:** `src/utils/logger.js`, `src/app.js`.

- Structured JSON in production/tests, pretty output in development.
- `autoLogging` is disabled under `NODE_ENV=test` to keep test output readable
  and deterministic.
- Request logs include method, URL, status, and timing; errors are logged with
  the `err` serialiser.

**Alternatives:** Winston (more transports, heavier), Morgan (HTTP-only).
Pino is chosen for low overhead and first-class structured logging.

### 2.6 `express-rate-limit`

**Where:** `src/middleware/rateLimit.js`, applied only to register and login.

30 requests per 15 minutes per IP, standard `RateLimit-*` headers, custom
`429 RATE_LIMITED` envelope, and `skip: () => isTest` so integration tests are
deterministic.

**Why only auth:** credential endpoints are the brute-force/signup-abuse surface.
Document routes are authenticated and bounded by membership. A determined
authenticated user can still create many documents; per-route quotas are a future
improvement.

**Trade-off:** the default MemoryStore is per-process. With multiple instances,
limits are not shared. A Redis store would be required.

---

## 3. Database and ODM

### 3.1 MongoDB + Mongoose 9

**Where:** `src/db/mongoose.js`, `src/models/*`.

**Why:**

- Native `Buffer`/BSON `Binary` storage for Yjs updates and snapshots.
- Flexible `Mixed` storage for ProseMirror JSON versions.
- Compound indexes match the “all rows for a document” access pattern.
- Atlas provides managed backups, monitoring, and connection pooling.

**Mongoose specifics used deliberately:**

- `strictQuery: true` — strips unknown filters.
- Schema enums (`role`, `emailStatus`) enforce domain values.
- `timestamps` per model, with `updatedAt: false` for immutable logs.
- `select: false` on `passwordHash`.
- `autoIndex: true` for first-boot index creation.

**Alternatives:** PostgreSQL + JSONB (stronger constraints/transactions, but
binary CRDT storage and flexible JSON are less natural); Redis (fast but not the
system of record); SQLite (single-node only).

**Trade-offs:** no transactions in application code; weak referential integrity;
schema flexibility can hide malformed `contentJSON`; text search is not used.

### 3.2 Connection pool of 10

`maxPoolSize: 10` instead of the driver default of 100. One Node process with
short queries does not need 100 sockets; a smaller pool is friendlier to Atlas
connection limits and makes saturation visible earlier. `serverSelectionTimeoutMS:
10_000` fails startup in bounded time.

### 3.3 Index creation at startup

**Decision:** `autoIndex: true`.

**Why:** frictionless first boot and tests; unique constraints (email, session
token, membership, invite, update seq) must exist before those code paths run.

**Trade-off:** index builds can be expensive on large collections and run on every
process start. The code comment already flags moving this to a migration step.
**Future:** `autoIndex: false` in production plus a migration job.

---

## 4. Authentication design

### 4.1 Argon2id

**Where:** `src/auth/password.js`.

Parameters: `memoryCost: 19_456` KiB (19 MiB), `timeCost: 2`,
`parallelism: 1`, `hashLength: 32` — the OWASP baseline.

**Why Argon2id:** memory-hard, side-channel resistant (hybrid data-independent and
data-dependent addressing), and the current OWASP first choice for new systems.

**Alternatives:** bcrypt (mature, but 72-byte input limit and less memory-hard),
scrypt (good, fewer library choices in Node), PBKDF2 (weak against GPUs).

**Trade-off:** each hash/verify consumes ~19 MiB and measurable CPU. A login burst
can saturate the libuv threadpool; the auth rate limit is the mitigation.

### 4.2 Access JWT + opaque refresh token in httpOnly cookies

**Where:** `src/auth/jwt.js`, `src/auth/tokens.js`, `src/auth/cookies.js`,
`src/auth/middleware.js`.

**Why cookies instead of `localStorage`:**

- `HttpOnly` means injected JavaScript cannot read the tokens.
- `SameSite=Lax` blocks most cross-site form/fetch CSRF.
- The browser sends cookies automatically on `fetch` and WebSocket upgrades.
- No token juggling in React state.

**Why a JWT access token at all:** identity verification is cheap and stateless;
the session id claim allows immediate revocation with one indexed existence
query.

**Why an opaque refresh token:** refresh tokens live for 7 days. A signed JWT
would be valid until expiry even if stolen. An opaque random value checked
against a session row can be rotated and revoked. The database stores only an
HMAC-SHA256 digest keyed with `REFRESH_TOKEN_SECRET`, so a database leak cannot
be replayed.

**Why the refresh cookie is scoped to `/api`:** so *any* API request can silently
renew the access cookie, instead of only `/api/auth/*`. This removes refresh
timers and race conditions from the client.

**Alternatives:** pure stateless JWT (no immediate logout), server-side sessions
for everything (more DB reads), bearer tokens in memory (XSS risk, no WebSocket
cookie support), Auth0/Clerk (external dependency).

**Trade-offs:** cookie-based auth needs correct CORS + `SameSite` + `Secure`
configuration; mobile/native clients would need a different flow. There is no
CSRF token; SameSite=Lax is the primary defence.

### 4.3 Immediate revocation with a 15-minute JWT

Every authenticated request runs:

```js
const sessionAlive = await Session.exists({
  _id: payload.sid,
  userId: payload.sub,
  expiresAt: { $gt: new Date() },
})
```

This is the key decision that reconciles short-lived JWTs with “logout now”.
Without it, a stolen access token would remain valid until expiry.

**Trade-off:** one extra indexed query per request. **Future:** cache session
liveness in Redis with a short TTL, or use a denylist for revoked sessions.

### 4.4 Refresh rotation

`refresh()` deletes the presented session and issues a new one. Replaying the old
token returns `401 SESSION_EXPIRED` and clears cookies. This limits the damage
from a stolen refresh token and gives a detectable replay signal.

**Trade-off:** two parallel tabs refreshing at the same moment can race; one
wins, the other receives 401 and must sign in or retry with the new cookie. The
frontend's silent renewal reduces the frequency of explicit refreshes.

**Future:** token families with reuse detection (if an old token is replayed,
revoke the whole family) and a short grace window for concurrent requests.

### 4.5 Password change revokes other sessions

```js
await Session.deleteMany({ userId, _id: { $ne: currentSessionId } })
```

This is a deliberate security/UX balance: the user changing the password stays
signed in, while every other device is logged out.

---

## 5. Collaborative editing and realtime

### 5.1 Yjs over `ws` (`noServer: true`)

**Where:** `src/realtime/server.js`.

**Why Yjs:** CRDTs merge concurrent edits without a central operational
transform (OT) server. Yjs is mature, compact on the wire, and interoperable with
the frontend's `y-websocket` provider and Tiptap binding.

**Why `noServer: true`:** the realtime server shares the HTTP port and performs
custom upgrade authentication (cookies, membership, origin). A standalone `ws`
server cannot see the Express app or its cookie configuration as naturally.

**Why `y-protocols` directly:** using the same sync/awareness protocol as
`y-websocket` means the stock browser provider works without custom client
framing. Only the server side is custom.

**Alternatives:** Socket.IO (custom protocol, heavier, not Yjs-native), Automerge
(strong CRDT, different ecosystem), ShareDB (OT, server-centric), Liveblocks
(hosted). The Yjs choice is shared with the frontend.

**Trade-off:** manual binary framing, manual cookie parsing on upgrade, and
responsibility for role enforcement in the protocol layer.

### 5.2 Per-document in-memory registry

**Where:** `src/realtime/docManager.js`.

- `entries: Map<docId, entry>` holds open documents.
- `loading: Map<docId, Promise>` deduplicates concurrent loads.
- One `Awareness` instance per document; the server sets `setLocalState(null)` so
  it does not appear as a phantom user.
- The Y.Doc is loaded from snapshot + tail and kept alive while connections
  exist.

**Why not load from Mongo on every frame:** replaying updates per message would be
catastrophically slow. The registry is the working set.

**Trade-off:** memory grows with open documents. Mitigations: eviction after the
last socket, `MAX_WS_PAYLOAD_BYTES`, and destruction of awareness/Y.Doc.

**Future:** an LRU cap, per-document memory accounting, and Shard/room placement.

### 5.3 Server-side read-only enforcement

`protocol.handleSync()` inspects the sync message type **before** delegating to
`y-protocols`:

```js
if (!conn.canWrite && syncMessageType !== syncProtocol.messageYjsSyncStep1) {
  return
}
```

**Why:** a malicious client can ignore UI restrictions. Enforcing at the protocol
boundary means viewers and commenters cannot inject updates even with a custom
client.

**Trade-off:** the role is captured at upgrade time. A role change applies to the
socket only after reconnect. REST checks are always current.

**Future:** re-check membership periodically or push a role-change message that
closes the socket.

### 5.4 Terminal close codes

The server completes the WebSocket upgrade and then closes with `4400`, `4401`,
`4403`, or `4404`. `y-websocket` treats these as terminal and stops retrying,
avoiding an infinite reconnect loop for permanent failures. A transient failure
during upgrade returns `1011`.

**Trade-off:** the client receives a close reason rather than an HTTP status for
auth/membership failures. This is the standard way to signal application-level
WebSocket rejection.

---

## 6. Persistence design

### 6.1 Debounced, merged updates

**Where:** `src/realtime/docManager.js`, `src/realtime/persistence.js`.

Every Yjs update is broadcast immediately and pushed to `entry.pending`. A
one-second timer triggers `flushPending()`, which merges all buffered updates with
`Y.mergeUpdates()` and inserts **one** `document_updates` row with `seq + 1`.

**Why:** writing per keystroke would multiply Mongo writes and grow the log
unboundedly. Merging preserves CRDT semantics (updates are commutative and
idempotent) while keeping rows coarse.

**Trade-off:** a hard crash can lose up to the last debounce window (1 s by
default). Graceful shutdown and last-disconnect drains remove that risk in normal
operation.

**Alternatives:** write-through per update (durable but expensive), Redis Streams
as a buffer, or an external message queue. Those add infrastructure; the
single-process design keeps it in memory.

### 6.2 Snapshot + tail

A snapshot stores `Y.encodeStateAsUpdate(ydoc)` and the highest `seq` it covers.
Loading applies the newest snapshot, then every update with a greater `seq`.
Compaction runs every `SNAPSHOT_EVERY_UPDATES` flushes (default 200), on
eviction, and on shutdown.

**Why:** loading thousands of small rows is slow and memory-heavy; a periodic
snapshot bounds replay cost while retaining an incremental log.

**Ordering for crash safety:** insert snapshot → delete updates `<= seq` → delete
older snapshots `<= seq`. A crash after insert leaves duplicate work, which Yjs
handles idempotently.

**Alternatives:** one blob per document (simple, but rewrites the entire state on
every save), pure log with no snapshots (unbounded load time), or MongoDB
change streams.

### 6.3 Per-document write chain

`entry.writeChain = entry.writeChain.then(task)` serialises flushes and
snapshots. Without it, two timer callbacks could read the same `entry.seq` and
attempt duplicate `(docId, seq)` inserts.

**Trade-off:** one slow write delays the next write for that document, but not for
other documents. `drain()` loops up to 20 times to catch updates that arrive
mid-flush.

### 6.4 Eviction

After the last socket disconnects, `scheduleEviction()` waits `DOC_EVICT_MS`
(default 60 s), drains, snapshots, waits for the write chain, re-checks for
reconnects, and destroys the entry. This keeps a document warm for quick
reconnects while eventually freeing memory.

**Trade-off:** idle memory is retained for 60 s; a reconnect during eviction
cancels destruction.

### 6.5 Document deletion vs in-flight writes

`deleteDocument()` calls `discardDocument()`, which marks the entry closed,
closes sockets with `4404`, and destroys the Y.Doc **without flushing**. Then the
cascade deletes rows.

**Why not flush first:** flushing would re-insert updates after (or racing with)
the delete, leaving orphan rows. The pending edits are intentionally discarded
because the document no longer exists.

**Trade-off:** a crash during the cascade can leave orphan rows. They are
unreachable through the API but consume storage; a background cleanup job is a
future improvement.

---

## 7. Validation, serialisation, and error handling

### 7.1 Zod at the boundary

**Where:** `src/validators/*.schemas.js`, `src/middleware/validate.js`.

Zod validates and **transforms** (`trim`, `toLowerCase`, `"" → null`) the body,
then replaces `req.body` with parsed data. Services can assume normalised input.

**Why Zod:** schema inference and runtime validation in one place; error issues
include paths and messages that map directly to `422 details`. It also validates
environment variables, so the same mental model applies to config.

**Alternatives:** Joi (older, heavier), express-validator (middleware chain,
less type-friendly), manual checks.

**Gap:** only bodies are validated. Path/query parameters are checked manually
(`mongoose.isValidObjectId`) or normalised in the service (`q`, `format`). This is
intentional for a small surface but means query validation messages are less
uniform.

### 7.2 Hand-written serializers

**Where:** `src/serializers/*`.

Mongo documents are converted to exact frontend shapes: `_id → id`, dates to ISO
strings, populated refs to `{ id, name }`, empty `previewText` to `null`.

**Why not `toJSON` transforms on schemas:** serializers keep the API contract
explicit and independent of Mongoose internals; the same model can be serialised
differently for summaries vs details; sensitive fields never leak by accident.

**Trade-off:** more code to maintain when shapes change. Tests assert key shapes,
which catches drift.

### 7.3 `ApiError` + central error handler

`ApiError` marks messages safe for clients. The handler maps:

- `ApiError` → its status/code/details
- `ZodError` → `422`
- Mongoose `ValidationError` → `422`
- `CastError` → `400 INVALID_ID`
- body-parser `entity.parse.failed` → `400 MALFORMED_JSON`
- duplicate key `11000` → `409 CONFLICT`
- anything else → log + `500 INTERNAL_ERROR`

**Why:** one predictable envelope for every failure, no stack traces or database
messages leaked, and one place to add mappings.

---

## 8. Export design

### 8.1 `y-prosemirror` for conversion

The live `Y.XmlFragment('default')` is converted with
`yXmlFragmentToProsemirrorJSON()`, then serialised by format-specific writers.

**Why not `@tiptap/html`:** the backend does not run a Tiptap editor instance, and
adding the full Tiptap HTML package would duplicate the frontend's schema. The
conversion library is smaller and gives plain JSON that all five renderers can
consume.

**Why not `prosemirror-markdown`:** it is frontend-only in this project and would
add a Markdown-it/ProseMirror schema to the backend. The document subset is small
and predictable (StarterKit), so ~200 lines of explicit writers cover it,
including escaping, code fences, list indentation, and nested lists.

### 8.2 PDFKit and `docx`

- **PDFKit** streams PDF primitives and buffers output; no headless browser.
- **`docx`** builds OOXML paragraphs/runs with native headings, bold/italic,
  monospace code, shading, and borders.

**Alternatives:** Puppeteer/Playwright + HTML→PDF (pixel-perfect, but a Chromium
runtime and much more memory), `pdf-lib` (lower-level), Pandoc (external binary),
`docxtemplater` (template-driven, not content-driven).

**Trade-off:** the renderers support the StarterKit subset only. Custom nodes
(images, tables, mentions) need explicit branches. Long code blocks in PDF are
measured as a single block, so they can overflow a page; pagination is a future
improvement.

### 8.3 Export reads the live document

`exportDocument()` calls `docManager.getEntry()`, so edits inside the debounce
window are included. It then calls `scheduleEviction(entry)` because export should
not keep a document resident.

**Trade-off:** export can load a large document into memory and block the event
loop while serialising. **Future:** background export jobs with signed download
URLs for very large documents.

---

## 9. Challenges and solutions

Each challenge below is evidenced by the code unless marked **[Inferred]**.

---

### Challenge 1 — Reconstructing a CRDT document without unbounded replay

**1. Problem.** Yjs produces many small updates. Replaying all of them on every
document open would grow without bound.

**2. Why it occurs.** CRDT updates are append-only; there is no natural
“checkpoint” unless one is created.

**3. Difficulty.** A checkpoint must be consistent with the log it replaces; a
crash between writes must not lose or duplicate data in a harmful way.

**4. Solution.** `document_updates` stores merged updates with a per-document
`seq`; `document_snapshots` stores `Y.encodeStateAsUpdate` plus the highest
covered `seq`. Load = newest snapshot + updates with greater `seq`.

**5. Why.** Yjs state is idempotent and commutative, so re-applying an update is
safe. The unique `(docId, seq)` index catches double writes.

**6. Alternatives.** One blob per document (simple but rewrites everything),
pure log (unbounded load), external object storage.

**7. Pros/cons.** Compact storage and fast loads; compaction adds code and an
extra delete step; snapshot creation briefly holds the full state in memory.

**8. Future.** Move old snapshots to object storage, add retention, and expose
document size metrics.

---

### Challenge 2 — Durability without writing on every keystroke

**1. Problem.** Writing every Yjs update is expensive; buffering forever risks
data loss.

**2. Why.** Editors emit updates continuously during typing.

**3. Difficulty.** Balancing write amplification, latency, and the loss window.

**4. Solution.** A 1 s debounce (`FLUSH_INTERVAL_MS`), `Y.mergeUpdates`, one row
per window, plus `drain()` on last disconnect, eviction, and graceful shutdown.
Shutdown force-exits after 10 s.

**5. Why.** One second is short enough for an interactive editor and long enough
to collapse many keystrokes into one write. The drain path removes the loss window
in normal operation.

**6. Alternatives.** Write-through (durable, expensive), Redis Streams (durable
buffer, extra infrastructure), periodic full dumps (lossy).

**7. Pros/cons.** Simple and fast; a hard crash (power loss, kill -9) can still
lose up to 1 s.

**8. Future.** Optional write-ahead log, configurable durability per document, or
an explicit “saved” acknowledgement to the client.

---

### Challenge 3 — Immediate logout with a short-lived JWT

**1. Problem.** A stateless JWT cannot be revoked before it expires.

**2. Why.** JWTs are verified without a database lookup by design.

**3. Difficulty.** Keeping request latency low while making “logout” and
password-change revocation immediate.

**4. Solution.** The access JWT carries `sid`; `requireAuth` checks
`Session.exists({ _id: sid, userId, expiresAt > now })` on every request. Logout
deletes the session. The refresh cookie is scoped to `/api` and silently mints a
new access cookie.

**5. Why.** One indexed existence query is cheap and gives exact revocation
semantics without abandoning JWTs.

**6. Alternatives.** Purely stateless JWTs with a 15-minute exposure window, a
Redis denylist, or server-side sessions for every request.

**7. Pros/cons.** Correct and simple; one extra query per request; the session
table is a single point of truth.

**8. Future.** Cache session liveness in Redis, or use a short-lived denylist
cache.

---

### Challenge 4 — Refresh-token theft and replay

**1. Problem.** A long-lived refresh token is a high-value credential.

**2. Why.** Access tokens expire quickly; refresh tokens must survive for days.

**3. Difficulty.** Storing refresh tokens safely and detecting reuse.

**4. Solution.** 48 random bytes (`base64url`), HMAC-SHA256 with
`REFRESH_TOKEN_SECRET` at rest, a unique `tokenHash` index, rotation on every
refresh, deletion of the old row, a TTL index on `expiresAt`, and revocation of
all other sessions on password change.

**5. Why.** A database leak yields only keyed digests; rotation limits the replay
window; the TTL index keeps the table clean.

**6. Alternatives.** Plaintext tokens (leak risk), refresh JWTs (not revocable),
cookie-only sessions.

**7. Pros/cons.** Strong at-rest protection; rotation can race across tabs;
rotating `REFRESH_TOKEN_SECRET` invalidates every session (acceptable).

**8. Future.** Token families with reuse detection and a short concurrent-refresh
grace window.

---

### Challenge 5 — Preventing account enumeration through login timing

**1. Problem.** If a missing account returns faster than a wrong password, an
attacker can discover registered emails.

**2. Why.** Argon2 verification only runs when the user exists.

**3. Difficulty.** Equalising timing without storing fake users.

**4. Solution.** A cached dummy Argon2 hash is verified when the email is unknown,
and both paths throw the same `INVALID_CREDENTIALS` message.

**5. Why.** It costs one hash on invalid logins and removes the timing signal.

**6. Alternatives.** A constant fake user record, captchas, or accepting the
leak. Captchas add friction; the dummy hash is cheap and local.

**7. Pros/cons.** Effective and simple; invalid logins consume more CPU (a DoS
vector mitigated by rate limiting).

**8. Future.** Add monitoring for credential-stuffing patterns and optionally a
proof-of-work/captcha after repeated failures.

---

### Challenge 6 — Inviting people who do not have an account yet

**1. Problem.** The owner wants to share with an email before that person signs
up, but memberships require a `userId`.

**2. Why.** `DocumentMember` is keyed by `(docId, userId)`.

**3. Difficulty.** Representing a pending grant, emailing it, and applying it
exactly once when the account appears.

**4. Solution.** A separate `document_invites` collection keyed by
`(docId, email)`. On register/login, `acceptPendingInvites()` upserts a membership
with `$setOnInsert`, then deletes the invite rows.

**5. Why.** `$setOnInsert` plus the unique membership index makes replay safe;
writing membership before deleting the invite means a crash can only repeat, not
lose, the grant.

**6. Alternatives.** Pre-create shadow users (pollutes the user table), signed
invite links with tokens (more secure, more code), or requiring sign-up first.

**7. Pros/cons.** Works with the existing auth flow and email identity; invites
are matched by address, so an unverified email could be claimed by someone else
(no email verification exists yet).

**8. Future.** Signed, expiring invite tokens; verify email ownership before
claiming; notify the inviter on acceptance.

---

### Challenge 7 — Enforcing read-only roles against custom clients

**1. Problem.** Hiding the toolbar for viewers is not security.

**2. Why.** A custom WebSocket client can send any Yjs frame.

**3. Difficulty.** Distinguishing read requests from write frames inside the Yjs
sync protocol.

**4. Solution.** `protocol.handleSync()` reads the sync message type and drops
everything except `messageYjsSyncStep1` for non-writable connections. Viewers
still receive broadcasts.

**5. Why.** Enforcement at the protocol boundary cannot be bypassed by the UI.

**6. Alternatives.** Separate read-only endpoint that never attaches a Y.Doc
(complex), or trusting the client (insecure).

**7. Pros/cons.** Strong enforcement; the role is a snapshot from upgrade time;
no per-message membership query.

**8. Future.** Re-evaluate the role periodically, push a “role changed” message,
or close sockets on downgrade.

---

### Challenge 8 — Cookie-authenticated WebSockets on the same port

**1. Problem.** Browsers send cookies on the WebSocket upgrade, but Express
middleware does not run for `upgrade` events, and the `ws` server is separate
from the HTTP app.

**2. Why.** `ws` operates at the HTTP upgrade layer; Express routes are for
normal requests.

**3. Difficulty.** Reusing auth, CORS/origin policy, and membership checks
without duplicating too much logic.

**4. Solution.** `WebSocketServer({ noServer: true })` plus a manual `upgrade`
handler that parses cookies, verifies JWT/refresh, checks origin, validates the
document id, loads membership, and only then calls `handleUpgrade`. Failures close
with application codes.

**5. Why.** It keeps one port, one cookie policy, and one document registry.

**6. Alternatives.** Socket.IO (its own auth and protocol), a separate port
(simpler isolation, more deployment surface), token in the query string (leaks in
logs).

**7. Pros/cons.** Clean single-port deployment; manual cookie parsing and
duplicated auth logic; no Express middleware on upgrades.

**8. Future.** Extract a shared `authenticateRequest` helper, add per-IP upgrade
rate limits, and support a short-lived WebSocket ticket if native clients are
added.

---

### Challenge 9 — Deleting a document that is currently open

**1. Problem.** Pending debounced updates could be flushed after the delete,
recreating orphan rows.

**2. Why.** `docManager` holds a live Y.Doc and a flush timer independent of the
REST request.

**3. Difficulty.** Coordinating an in-memory writer with a database cascade.

**4. Solution.** `deleteDocument()` calls `discardDocument()` first: mark closed,
close sockets with `4404`, clear timers, destroy the Y.Doc without flushing. Then
delete all related rows in parallel.

**5. Why.** The document is gone, so its pending content is intentionally
discarded; not flushing guarantees the cascade cannot be undone.

**6. Alternatives.** Flush then delete (orphan risk), or a tombstone flag checked
by the flush loop (more state, more code).

**7. Pros/cons.** Deterministic delete; in-flight edits are lost by definition;
a crash mid-cascade can leave unreachable rows.

**8. Future.** A tombstone collection or background orphan cleanup, and batched
deletes for very large documents.

---

### Challenge 10 — Testing realtime and persistence deterministically

**1. Problem.** Real WebSocket convergence, Mongo persistence, and timers are
hard to test with mocks.

**2. Why.** The behaviour depends on actual Yjs binary protocol and MongoDB
indexes.

**3. Difficulty.** Fast, isolated, repeatable tests without touching Atlas.

**4. Solution.** `node:test` + `supertest` + real `ws` clients +
`mongodb-memory-server`. Each test file sets env vars before importing
`config/env.js`; the suite runs with `--test-concurrency=1`; realtime tests use a
real HTTP server and shortened timers (`FLUSH_INTERVAL_MS=20`,
`DOC_EVICT_MS=150`).

**5. Why.** This exercises the real protocol, real indexes, and real persistence
ordering — exactly where bugs hide.

**6. Alternatives.** Mocking Mongoose (misses index/duplicate behaviour),
Testcontainers (requires Docker), or a shared Atlas test database (slow, risky).

**7. Pros/cons.** High confidence and no external services; ~19 s suite; memory
server binary must be available; no parallel test files.

**8. Future.** Split pure unit tests (serializers, export renderers) from
integration tests; cache the memory-server binary in CI; add coverage reporting.

---

### Challenge 11 — Exporting live collaborative content in five formats

**1. Problem.** The current content may exist only in the in-memory Y.Doc, not
Mongo, and must become HTML/TXT/MD/PDF/DOCX.

**2. Why.** Writes are debounced, and Yjs stores an XML fragment, not HTML.

**3. Difficulty.** Reading a consistent live state, converting CRDT XML to a
traversable tree, and rendering five formats with escaping and list semantics.

**4. Solution.** `getEntry()` (loads snapshot + tail if needed),
`yXmlFragmentToProsemirrorJSON`, format-specific writers, then
`scheduleEviction()`. The route sets `Content-Disposition`, the correct MIME type,
and `Cache-Control: no-store`.

**5. Why.** `y-prosemirror` is the canonical bridge between the two data models;
custom writers keep the backend free of a Tiptap runtime.

**6. Alternatives.** `@tiptap/html` (schema duplication), Puppeteer for PDF
(heavy), Pandoc (external binary), client-side export (does not work for
viewers/downloads without an open editor).

**7. Pros/cons.** No browser dependency and one shared JSON source; renderer
coverage is limited to the StarterKit subset; large exports block the event loop.

**8. Future.** Add tables/images/custom nodes, paginate PDF code blocks, use a
worker thread or job queue for large exports, and test binary output more deeply.

---

### Challenge 12 — Cross-origin cookies plus CSRF exposure

**1. Problem.** Cookie auth with a separate frontend origin requires credentialed
CORS, and cookies introduce CSRF risk.

**2. Why.** The Vite dev server and production frontend may not share an origin
with the API.

**3. Difficulty.** Allowing the real frontend without allowing arbitrary sites.

**4. Solution.** Explicit `CLIENT_ORIGIN` allow-list with `credentials: true`,
`SameSite=Lax` cookies, `HttpOnly`, `Secure` in production, and no state-changing
GET endpoints. The WebSocket upgrade applies the same origin policy.

**5. Why.** It blocks cross-site credentialed reads/writes while keeping the
frontend functional.

**6. Alternatives.** Same-site deployment only (simpler, less flexible),
double-submit CSRF tokens (stronger), `SameSite=Strict` (breaks some navigation
flows).

**7. Pros/cons.** Practical and standard; no explicit CSRF token, so defence
relies on `SameSite` and CORS; `Lax` still allows top-level GET navigation (all
mutations are non-GET).

**8. Future.** Add a CSRF token for cookie-authenticated mutations and a strict
Content-Security-Policy tailored to the frontend.

---

### Challenge 13 — Safe configuration failures

**1. Problem.** A missing MongoDB URI or short JWT secret should fail at startup,
not at the first request.

**2. Why.** Configuration is spread across auth, mail, realtime, and deployment.

**3. Difficulty.** Giving actionable errors without leaking secrets.

**4. Solution.** `src/config/env.js` parses `process.env` with Zod, applies
defaults, coerces numbers/booleans, enforces ≥32-character secrets, and prints
field-level errors. `process.loadEnvFile()` loads `.env` if present; existing
variables win so tests can inject values before import.

**5. Why.** Fail fast with a readable message; the same schema documents the
expected environment.

**6. Alternatives.** `dotenv` + manual checks, `convict`, or no validation.

**7. Pros/cons.** Strong guardrails; a typo crashes startup by design; secrets
are never printed, only field names.

**8. Future.** Add a config check script and production startup assertions for
`CLIENT_ORIGIN`/`COOKIE_DOMAIN`.

---

### Challenge 14 — Memory growth from many open documents **[Inferred]**

**1. Problem.** Each open document keeps a Y.Doc, awareness map, and connection
set in memory.

**2. Why.** Replaying from Mongo on every frame is not viable.

**3. Difficulty.** Keeping active documents warm without unbounded growth.

**4. Solution.** Eviction after the last socket (`DOC_EVICT_MS`, default 60 s),
`touch()` on activity, awareness cleanup on disconnect, `MAX_WS_PAYLOAD_BYTES`,
and destruction of the Y.Doc/awareness.

**5. Why.** Most editing sessions are short; a 60 s warm window covers reconnects.

**6. Alternatives.** Evict immediately (slow reconnects), a global LRU (better
under load), or a separate realtime service with per-room workers.

**7. Pros/cons.** Simple and effective for an MVP; no global memory cap; a burst
of thousands of documents could exhaust the process.

**8. Future.** LRU cap with priority for active documents, memory metrics, and
per-document size limits.

---

## 10. Future scope

### 10.1 Realtime and scale

- **Multi-instance support.** Today `docManager` is process-local. Options: a
  Redis pub/sub adapter that forwards Yjs updates between instances, sticky
  sessions per document, or a dedicated realtime service with room ownership.
- **Per-socket rate limits and backpressure.** Cap frames per second per
  connection and use `ws.bufferedAmount` to drop or pause slow consumers.
- **Role changes on live sockets.** Re-check membership or close affected sockets
  when a role is downgraded or a member is removed.
- **Document size limits.** Enforce a maximum encoded state size and return a
  clear error instead of accepting unbounded growth.
- **Presence improvements.** Richer awareness payloads, idle/typing indicators,
  and cursor colours derived from user ids.

### 10.2 Persistence and data

- **Transactions for cascades and invite claiming.** Use a Mongo session for
  delete + claim, or add a background orphan cleanup job.
- **Migrations instead of `autoIndex`.** Move index creation to a controlled
  deployment step.
- **Snapshot retention and archival.** Move old snapshots to object storage;
  define a retention policy.
- **Version storage.** Validate ProseMirror JSON server-side, cap its size, and
  optionally store large versions in GridFS/S3.
- **Full-text search.** Use Atlas Search or `$text` with a maintained index
  instead of a scanning regex; add pagination.
- **Soft delete / restore.** A `deletedAt` tombstone would allow recovery and
  make cascades safer.

### 10.3 Security

- **CSRF tokens** for cookie-authenticated mutations.
- **Email verification and password reset**, plus account deletion.
- **Refresh-token reuse detection** (token families).
- **Per-route rate limits**, including document creation and invites.
- **Secret rotation** procedure for `ACCESS_TOKEN_SECRET` /
  `REFRESH_TOKEN_SECRET`.
- **Audit log** for membership changes and exports.
- **Dependency and container scanning** in CI.

### 10.4 API and product

- **Pagination** for documents, versions, and members.
- **Idempotency keys** for create/invite endpoints.
- **Comments** for the `commenter` role.
- **Attachments/images** with object storage and export support.
- **Asynchronous exports** for large documents (job + signed download URL).
- **OpenAPI-generated client types** to keep frontend/backend contracts in sync.
- **Webhooks / activity feed** for document events.

### 10.5 Operations

- **Dockerfile and CI pipeline** (lint, tests, build, image publish).
- **Structured metrics** (OpenTelemetry/Prometheus): request latency, WS
  connections, flush duration, snapshot size, loaded document count.
- **Health/readiness split** (`/health` liveness vs `/ready` with Mongo ping).
- **Backups and restore drills** for Atlas.
- **Horizontal scaling plan** with Redis and a shared session/rate-limit store.

### 10.6 Testing

- Unit tests for serializers, export writers, and token helpers.
- Load tests for concurrent WebSocket clients and flush throughput.
- Failure injection for Mongo disconnects and SMTP timeouts.
- Contract tests against `openapi.yaml`.
- Frontend end-to-end tests covering invite → edit → export flows.

---

## 11. Related documents

| Document | What it contains | Read it when |
| --- | --- | --- |
| [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) | Full overview: what the system is, endpoint index, workflows, configuration, testing, limitations | You are new to the project — start there first |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Layered module map, request lifecycle, realtime protocol, persistence pipeline, error flow | You want to see *where* a decision is implemented |
| [`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md) | Every collection, field, index, relationship, query pattern, schema risk | You are changing stored data or indexes |
| [`API_REFERENCE.md`](./API_REFERENCE.md) | Per-endpoint contract: path, auth, body, validation, response, errors, examples | You need the exact external contract |

This document is the **rationale** layer: it explains *why* the choices in the
other four were made and what they cost. The others explain *what* exists and
*how* it works.
