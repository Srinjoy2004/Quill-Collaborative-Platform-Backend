# Quill Backend — Database Design

| Property | Value |
| --- | --- |
| Database | MongoDB (Atlas in normal use, `mongodb-memory-server` in tests) |
| ODM | Mongoose 9 (`backend/src/models`) |
| Connection | `backend/src/db/mongoose.js` |

This document describes every collection, field, index, relationship, and the
design reasoning behind the schema. It reflects the models as implemented, not
an earlier plan.

---

## 1. Why MongoDB

The backend stores three very different kinds of data:

1. **Relational-looking metadata** — users, documents, memberships, invitations.
2. **Append-only binary logs** — Yjs updates (`Buffer`).
3. **Whole-document JSON snapshots** — ProseMirror JSON for named versions.

MongoDB fits because:

- A Yjs update is naturally a BSON `Binary`/`Buffer`; no encoding round-trip is
  needed.
- Version `contentJSON` is a deeply nested, schema-flexible ProseMirror tree.
  `Schema.Types.Mixed` stores it without migrations.
- The dominant access pattern is “all rows for one `docId`”, which maps directly
  to a compound index.
- Atlas provides a managed replica set, backups, and connection pooling.

**Trade-offs:** there are no multi-document transactions in the application
code. Cascades and invite claiming rely on ordering, idempotent upserts, and
rollback logic rather than `session.withTransaction()`. This keeps the code
portable and simple but is weaker than a relational transaction for
multi-collection invariants (see §10).

---

## 2. Entity-relationship overview

```mermaid
erDiagram
    USER ||--o{ SESSION : "owns"
    USER ||--o{ DOCUMENT : "owns"
    USER ||--o{ DOCUMENT_MEMBER : "has"
    USER ||--o{ DOCUMENT_INVITE : "created"
    USER ||--o{ VERSION : "created"

    DOCUMENT ||--o{ DOCUMENT_MEMBER : "has access rows"
    DOCUMENT ||--o{ DOCUMENT_INVITE : "has pending invites"
    DOCUMENT ||--o{ VERSION : "has named versions"
    DOCUMENT ||--o{ DOCUMENT_UPDATE : "has update log"
    DOCUMENT ||--o{ DOCUMENT_SNAPSHOT : "has snapshots"

    USER {
        ObjectId _id PK
        string name
        string email UK
        string passwordHash
        string avatarUrl
        date createdAt
        date updatedAt
    }

    SESSION {
        ObjectId _id PK
        ObjectId userId FK
        string tokenHash UK
        date expiresAt
        string userAgent
        string ip
        date createdAt
    }

    DOCUMENT {
        ObjectId _id PK
        string title
        ObjectId ownerId FK
        string previewText
        date createdAt
        date updatedAt
    }

    DOCUMENT_MEMBER {
        ObjectId _id PK
        ObjectId docId FK
        ObjectId userId FK
        string role
        date createdAt
        date updatedAt
    }

    DOCUMENT_INVITE {
        ObjectId _id PK
        ObjectId docId FK
        string email
        string role
        ObjectId invitedBy FK
        string emailStatus
        date emailSentAt
        number emailAttempts
        string emailError
        date createdAt
        date updatedAt
    }

    VERSION {
        ObjectId _id PK
        ObjectId docId FK
        string name
        string previewHtml
        string previewText
        mixed contentJSON
        ObjectId createdBy FK
        date createdAt
    }

    DOCUMENT_UPDATE {
        ObjectId _id PK
        ObjectId docId FK
        number seq
        buffer update
        date createdAt
    }

    DOCUMENT_SNAPSHOT {
        ObjectId _id PK
        ObjectId docId FK
        number seq
        buffer state
        date createdAt
    }
```

> The diagram is logical. MongoDB does not enforce the foreign keys; referential
> integrity is maintained by the service layer and cascade deletes.

---

## 3. Collections

### 3.1 `users`

Model: `backend/src/models/User.js` · Collection: `users`

| Field | Type | Constraints / default | Notes |
| --- | --- | --- | --- |
| `_id` | ObjectId | primary key | Serialised as `id` |
| `name` | String | required, trimmed, max 80 | Display name |
| `email` | String | required, unique, lowercase, trimmed | Login identifier |
| `passwordHash` | String | required, `select: false` | Argon2id encoded hash |
| `avatarUrl` | String | default `null` | Optional URL |
| `createdAt` | Date | automatic | `timestamps: true` |
| `updatedAt` | Date | automatic | `timestamps: true` |

Indexes:

- `{ email: 1 }` unique (created by the field definition; `autoIndex` builds it).

Why `select: false` on `passwordHash`: no accidental API serialisation or log of
the hash. The only queries that need it opt in with
`.select('+passwordHash')` (`auth.service.js` login and change-password).

---

### 3.2 `sessions`

Model: `backend/src/models/Session.js` · Collection: `sessions`

One row per active refresh token. This is the server-side session registry that
makes logout and password-change revocation immediate.

| Field | Type | Constraints / default | Notes |
| --- | --- | --- | --- |
| `_id` | ObjectId | primary key | Also embedded in the access JWT as `sid` |
| `userId` | ObjectId | required, ref `User`, indexed | Session owner |
| `tokenHash` | String | required, unique | HMAC-SHA256 of the refresh token |
| `expiresAt` | Date | required | Refresh-token expiry |
| `userAgent` | String | default `null` | Captured at issue time |
| `ip` | String | default `null` | Captured at issue time |
| `createdAt` | Date | automatic | No `updatedAt` |

Indexes:

- `{ userId: 1 }` — list/revoke a user's sessions.
- `{ tokenHash: 1 }` unique — O(1) refresh lookup, prevents duplicates.
- `{ expiresAt: 1 }` with `expireAfterSeconds: 0` — MongoDB TTL monitor deletes
  expired sessions automatically.

The raw refresh token is **never stored**. See
`backend/src/auth/tokens.js`:

```js
function hashRefreshToken(token) {
  return createHmac('sha256', env.REFRESH_TOKEN_SECRET).update(token).digest('hex')
}
```

---

### 3.3 `documents`

Model: `backend/src/models/Document.js` · Collection: `documents`

Metadata only. Collaborative content lives in `document_updates` and
`document_snapshots`.

| Field | Type | Constraints / default | Notes |
| --- | --- | --- | --- |
| `_id` | ObjectId | primary key | |
| `title` | String | required, trimmed, max 200, default `Untitled document` | |
| `ownerId` | ObjectId | required, ref `User`, indexed | Also duplicated as an owner membership row |
| `previewText` | String | default `''`, max 2000 | Client-supplied plain-text snippet for lists/search |
| `createdAt` | Date | automatic | |
| `updatedAt` | Date | automatic | Bumped by REST updates and realtime flushes |

Indexes:

- `{ ownerId: 1 }` — owner lookups.
- `{ title: 'text', previewText: 'text' }` — created and reserved for future
  full-text search. The current list endpoint uses a case-insensitive regex
  instead, because partial words should match (see §9).

`previewText` is deliberately duplicated from the editor instead of parsing the
Y.Doc on every list request. It is a **projection**, not the source of truth.

---

### 3.4 `document_members`

Model: `backend/src/models/DocumentMember.js` · Collection: `document_members`

One row per user with access, including the owner.

| Field | Type | Constraints / default | Notes |
| --- | --- | --- | --- |
| `_id` | ObjectId | primary key | |
| `docId` | ObjectId | required, ref `Document`, indexed | |
| `userId` | ObjectId | required, ref `User`, indexed | |
| `role` | String | required, enum `owner / editor / commenter / viewer` | |
| `createdAt` | Date | automatic | Used for join-order sorting |
| `updatedAt` | Date | automatic | |

Indexes:

- `{ docId: 1 }`, `{ userId: 1 }` — the two lookup directions.
- `{ docId: 1, userId: 1 }` **unique** — one membership per user per document.

Why the owner also has a row: every permission check uses the same
`DocumentMember.findOne({ docId, userId })` lookup, with no special case for the
owner. The owner row is protected from deletion and role changes in the service.

---

### 3.5 `document_invites`

Model: `backend/src/models/DocumentInvite.js` · Collection: `document_invites`

Pending invitation for an email address that may not have an account yet.

| Field | Type | Constraints / default | Notes |
| --- | --- | --- | --- |
| `_id` | ObjectId | primary key | |
| `docId` | ObjectId | required, ref `Document` | |
| `email` | String | required, lowercase, trimmed | Invitee address |
| `role` | String | required, enum `editor / commenter / viewer` | `owner` is not assignable |
| `invitedBy` | ObjectId | required, ref `User` | Inviter |
| `emailStatus` | String | enum `pending / sent / failed`, default `pending` | Delivery state |
| `emailSentAt` | Date | default `null` | Last success |
| `emailAttempts` | Number | default `0` | Incremented per send |
| `emailError` | String | default `null` | Last failure, truncated to 500 chars |
| `createdAt` | Date | automatic | |
| `updatedAt` | Date | automatic | |

Indexes:

- `{ docId: 1, email: 1 }` unique — prevents duplicate pending invites.
- `{ email: 1 }` — claims all invites for an address on register/login.

Why a separate collection instead of a membership with `status: pending`: the
invitee has no `userId` yet, and the unique `(docId, userId)` constraint cannot
represent an unknown user. Keeping invites separate also lets revocation delete
the row cleanly and lets the owner see delivery status.

---

### 3.6 `versions`

Model: `backend/src/models/Version.js` · Collection: `versions`

User-created named history points. These are **application-level** snapshots,
not binary Yjs states.

| Field | Type | Constraints / default | Notes |
| --- | --- | --- | --- |
| `_id` | ObjectId | primary key | |
| `docId` | ObjectId | required, ref `Document` | |
| `name` | String | required, trimmed, max 120 | |
| `previewHtml` | String | default `''`, max 500 000 | Rendered preview |
| `previewText` | String | default `''`, max 2000 | List snippet |
| `contentJSON` | Mixed | default `null` | Authoritative ProseMirror JSON |
| `createdBy` | ObjectId | required, ref `User` | Author |
| `createdAt` | Date | automatic | No `updatedAt` (immutable row) |

Indexes:

- `{ docId: 1, createdAt: -1 }` — list newest first for one document.

Cap: `MAX_VERSIONS_PER_DOCUMENT = 200` enforced in
`versions.service.js` with a `countDocuments` check before insert. The cap is an
application invariant, not a database constraint.

Why `contentJSON` rather than Yjs binary: versions are captured by the client,
which already has the Tiptap JSON. Restoring applies that JSON as a normal Yjs
transaction, so every peer converges. Storing a binary snapshot would require
server-side Yjs surgery and a different restore path. The trade-off is that a
version is not a byte-perfect CRDT branch; it is a content replacement.

---

### 3.7 `document_updates`

Model: `backend/src/models/DocumentUpdate.js` · Collection: `document_updates`

Append-only log of merged Yjs updates.

| Field | Type | Constraints / default | Notes |
| --- | --- | --- | --- |
| `_id` | ObjectId | primary key | |
| `docId` | ObjectId | required, ref `Document` | |
| `seq` | Number | required, min 1 | Per-document counter |
| `update` | Buffer | required | One or more merged Yjs updates |
| `createdAt` | Date | automatic | No `updatedAt` |

Indexes:

- `{ docId: 1, seq: 1 }` **unique** — replay order and duplicate protection.

`seq` is assigned in memory by `flushPending()` (`entry.seq + 1`) after the
previous flush completes. The unique index turns an accidental duplicate insert
into a hard error instead of silent corruption.

Rows are deleted in bulk by `takeSnapshot()` once a snapshot covers them, and by
the document delete cascade.

---

### 3.8 `document_snapshots`

Model: `backend/src/models/DocumentSnapshot.js` · Collection: `document_snapshots`

Compacted Yjs state.

| Field | Type | Constraints / default | Notes |
| --- | --- | --- | --- |
| `_id` | ObjectId | primary key | |
| `docId` | ObjectId | required, ref `Document` | |
| `seq` | Number | required, min 0 | Highest update seq covered |
| `state` | Buffer | required | `Y.encodeStateAsUpdate(ydoc)` |
| `createdAt` | Date | automatic | No `updatedAt` |

Indexes:

- `{ docId: 1, seq: -1 }` — newest snapshot first.

Load path (`persistence.loadState`):

1. Newest snapshot by `seq`.
2. `Y.applyUpdate` its `state`.
3. Apply every update with `seq > snapshot.seq`, ascending.
4. Continue `seq` from the highest row seen.

Compaction order is snapshot-first, then delete covered updates, then delete
older snapshots. A crash at any point leaves either duplicate work (safe for
Yjs, which is idempotent) or a still-valid older snapshot.

---

## 4. Relationship summary

| Relationship | Cardinality | Implementation | Cascade |
| --- | --- | --- | --- |
| User → Session | 1:N | `Session.userId` | Logout/delete session; TTL expiry |
| User → Document (owner) | 1:N | `Document.ownerId` | Document delete removes row |
| User ↔ Document (access) | N:M | `DocumentMember` | Deleting document removes memberships |
| User → DocumentInvite | 1:N | `DocumentInvite.invitedBy` | Deleting document removes invites |
| Document → Invite | 1:N | `DocumentInvite.docId` | Same |
| Document → Version | 1:N | `Version.docId` | Same |
| Document → Update | 1:N | `DocumentUpdate.docId` | Same |
| Document → Snapshot | 1:N | `DocumentSnapshot.docId` | Same |
| User → Version (author) | 1:N | `Version.createdBy` | Version delete is explicit |

There is no `User → Document` cascade when a user is deleted: account deletion is
not implemented.

---

## 5. Index strategy

| Collection | Index | Type | Why |
| --- | --- | --- | --- |
| `users` | `{ email: 1 }` | unique | Login, duplicate registration |
| `sessions` | `{ tokenHash: 1 }` | unique | Refresh lookup |
| `sessions` | `{ userId: 1 }` | normal | Revoke sessions per user |
| `sessions` | `{ expiresAt: 1 }` TTL | TTL | Reap expired sessions |
| `documents` | `{ ownerId: 1 }` | normal | Owner listing (owner membership is the real list path) |
| `documents` | `{ title: 'text', previewText: 'text' }` | text | Reserved for future search |
| `document_members` | `{ docId: 1, userId: 1 }` | unique | Permission check, prevent duplicates |
| `document_members` | `{ docId: 1 }`, `{ userId: 1 }` | normal | Member list / user's documents |
| `document_invites` | `{ docId: 1, email: 1 }` | unique | One pending invite per address |
| `document_invites` | `{ email: 1 }` | normal | Claim invites on register/login |
| `versions` | `{ docId: 1, createdAt: -1 }` | normal | History list |
| `document_updates` | `{ docId: 1, seq: 1 }` | unique | Ordered replay |
| `document_snapshots` | `{ docId: 1, seq: -1 }` | normal | Newest snapshot |

`autoIndex: true` is enabled in `connectToDatabase()`, so Mongoose builds these on
startup. The code comment explicitly notes this should move to a migration step
if the app scales, because index builds on a large production collection are
expensive.

---

## 6. Connection management

`backend/src/db/mongoose.js`:

```js
mongoose.set('strictQuery', true)

await mongoose.connect(env.MONGODB_URI, {
  serverSelectionTimeoutMS: 10_000,
  maxPoolSize: 10,
  autoIndex: true,
})
```

- `strictQuery: true` — unknown query fields are stripped instead of silently
  matching everything.
- `maxPoolSize: 10` — modest pool sized for a single Node process; the default
  is 100, which is unnecessary for this workload.
- `serverSelectionTimeoutMS: 10_000` — fail startup in bounded time if Atlas is
  unreachable.
- Connection events (`error`, `disconnected`) are logged.
- `disconnectFromDatabase()` is called during graceful shutdown **after** all
  WebSocket documents are flushed.

No reconnect loop is written manually; the MongoDB driver handles reconnects.

---

## 7. Query patterns

### 7.1 List documents for a user

```js
const memberships = await DocumentMember.find({ userId }).lean()
const query = { _id: { $in: memberships.map((m) => m.docId) } }
const docs = await Document.find(query)
  .sort({ updatedAt: -1 })
  .limit(200)
  .populate('ownerId', 'name')
  .lean()
```

Two round trips, both indexed. The memberships are loaded first because the role
must be returned alongside each document. The `$in` list is bounded by the
number of documents the user can access.

### 7.2 Permission check

```js
const doc = await Document.findById(docId)
const membership = await DocumentMember.findOne({ docId: doc._id, userId })
```

The compound unique index serves the second query. This check runs on every
document/member/version/export operation.

### 7.3 Loading a Yjs document

```js
const snapshot = await DocumentSnapshot.findOne({ docId }).sort({ seq: -1 }).lean()
const tail = await DocumentUpdate.find({ docId, seq: { $gt: seq } }).sort({ seq: 1 }).lean()
```

Both queries use compound indexes. The tail is normally short because
compaction runs after every `SNAPSHOT_EVERY_UPDATES` flushes (default 200) and
on eviction/shutdown.

### 7.4 Claiming invites

```js
await DocumentMember.updateOne(
  { docId: invite.docId, userId },
  { $setOnInsert: { docId: invite.docId, userId, role: invite.role } },
  { upsert: true },
)
```

The upsert makes replay idempotent. The unique index catches concurrent
register/login races; the code swallows only duplicate-key errors.

### 7.5 Cascading delete

```js
await Promise.all([
  DocumentMember.deleteMany({ docId }),
  DocumentInvite.deleteMany({ docId }),
  DocumentUpdate.deleteMany({ docId }),
  DocumentSnapshot.deleteMany({ docId }),
  Version.deleteMany({ docId }),
  Document.deleteOne({ _id: docId }),
])
```

Each collection has a `docId` prefix index (or compound index starting with
`docId`), so the deletes are indexed scans. There is no transaction: a process
crash mid-cascade can leave orphan rows. They are unreachable through the API
because the document row is gone, but they still occupy storage. See §10.

---

## 8. Data lifecycle: realtime content

```mermaid
sequenceDiagram
    participant C as Client (Yjs)
    participant S as Server Y.Doc
    participant D as docManager entry
    participant M as MongoDB

    C->>S: binary Yjs update
    S->>D: updateHandler(update)
    D->>C: broadcast to other peers (immediate)
    D->>D: pending.push + scheduleFlush (1 s)
    D->>M: flushPending: Y.mergeUpdates(pending)
    M-->>D: insert document_updates { seq, update }
    D->>M: touch documents.updatedAt
    Note over D,M: every 200 flushes
    D->>D: takeSnapshot: Y.encodeStateAsUpdate
    D->>M: insert document_snapshots
    D->>M: delete updates <= snapshot.seq
    D->>M: delete older snapshots <= seq
    Note over D,M: last socket closes + 60 s
    D->>M: drain + final snapshot
    D->>D: destroy Y.Doc and awareness
```

Key invariants:

- Updates are **merged before insert**, so the log does not grow per keystroke.
- A snapshot is written **before** covered updates are deleted.
- `snapshotSeq` records what the newest snapshot covers.
- Awareness is never persisted.
- On load, snapshot + tail reconstructs the document.

---

## 9. Search

`listDocuments()` builds:

```js
const pattern = new RegExp(escapeRegex(term), 'i')
query.$or = [{ title: pattern }, { previewText: pattern }]
```

- `escapeRegex` escapes `.*+?^${}()|[]\`.
- A case-insensitive non-anchored regex cannot use the text index efficiently;
  it scans the documents the user can access. The result is capped at 200.
- The text index exists for a future Atlas Search / `$text` implementation, but
  it is not used today. This is an intentional trade-off: substring search is
  more useful for a document list than whole-word text search.

---

## 10. Schema-level limitations and risks

| Limitation | Impact | Possible improvement |
| --- | --- | --- |
| No multi-document transactions | A crash during cascade delete can leave orphans; invite claim is ordered but not atomic | Use a Mongo session/transaction for delete + claim, or a background cleanup job |
| 200-version cap enforced in app code | Two concurrent saves can exceed the cap | Atomic counter collection or a capped pattern; accept minor overrun |
| `contentJSON` is unbounded in schema | A large version payload increases document size (the only request cap is 1 MB JSON body) | Explicit size validation, GridFS/object storage for large payloads |
| No `docId`-prefixed index on `versions` beyond `(docId, createdAt)` | Deletes by `docId` still use it; fine | — |
| Session TTL granularity | Expired sessions may linger up to the TTL monitor interval (~60 s) | Auth still checks `expiresAt` explicitly, so correctness is unaffected |
| No unique index on `Document.ownerId` | A user can own many documents (intended) | — |
| `previewHtml` stored as a large string | Duplicates rendered content; increases storage | Store only JSON and render on demand, at the cost of CPU |
| No schema validation on `contentJSON` | Malformed JSON is accepted and returned to the client | Validate with a ProseMirror schema server-side |
| Cascade deletes are unbounded `deleteMany` | Very large documents can hold a request open | Batch deletes / background job |

---

## 11. Alternatives considered

| Choice | Alternative | Why the current choice |
| --- | --- | --- |
| MongoDB | PostgreSQL + JSONB | Binary Yjs blobs and flexible JSON are simpler here; horizontal document storage and Atlas ops are convenient |
| Separate `document_updates` log | Store one blob per document | Append-only rows reduce write amplification and make compaction incremental; a single blob would rewrite the full state on every flush |
| Snapshot + tail | Pure update log | Loading thousands of updates is slow and memory-heavy; snapshots bound replay cost |
| `document_members` join rows | `members: [{ userId, role }]` array inside `Document` | A join collection keeps permission checks indexed and avoids unbounded array growth; also makes “documents for user” a simple indexed query |
| Separate invites | Membership with `pending` status | Invitees may not have a user id yet; a separate row is the only clean representation |
| Application-level versions | Binary Yjs snapshot per version | The client already has ProseMirror JSON; restore is a normal collaborative edit. Binary snapshots would need server-side merging and a different restore protocol |
| `previewText` on Document | Parse Yjs on every list request | List latency stays low; the trade-off is a duplicated, eventually-consistent snippet |
| No transactions | `session.withTransaction()` everywhere | Simpler code and test setup; the invariants that matter (membership uniqueness, invite idempotency) are protected by unique indexes and ordering |

---

## 12. Related documents

| Document | What it contains | Read it when |
| --- | --- | --- |
| [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) | Full overview: stack, endpoint index, auth, workflows, configuration, testing | You are new to the project — start there first |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Layered module map, request lifecycle, realtime protocol, persistence pipeline, error flow | You need to trace how a request or write travels through the code |
| [`API_REFERENCE.md`](./API_REFERENCE.md) | Per-endpoint contract: path, auth, body, validation, response, errors, examples | You are integrating or debugging a specific call |
| [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) | Why MongoDB over PostgreSQL, why the log/snapshot split, trade-offs, 14 challenge narratives | You want to review or contest a schema decision |

Additional sources:

- Model source: `backend/src/models/`
- Persistence source: `backend/src/realtime/persistence.js`
