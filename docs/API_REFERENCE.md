# Quill Backend — API Reference

**Scope:** every REST operation and the realtime WebSocket endpoint implemented in
`backend/src`.

| Property | Value |
| --- | --- |
| Base URL (local) | `http://localhost:4000/api` |
| WebSocket URL (local) | `ws://localhost:4000/ws/<documentId>` |
| API version | `0.1.0` |
| Default content type | `application/json` |
| File downloads | `text/html`, `text/plain`, `text/markdown`, `application/pdf`, DOCX |
| Authentication | httpOnly cookies (`access`, `refresh`) |
| Machine-readable spec | `backend/docs/openapi.yaml` (25 REST operations) |

> Every endpoint and response shape below was verified against
> `backend/src/routes/*.js`, `backend/src/services/*.js`,
> `backend/src/serializers/*.js`, and `backend/tests/*.test.js`.

---

## 1. Conventions

### 1.1 Cookies

| Cookie | Contents | Lifetime | Path | Flags |
| --- | --- | --- | --- | --- |
| `access` | JWT with `sub` (user id) and `sid` (session id) | 15 min by default | `/` | `HttpOnly`, `SameSite=Lax`, `Secure` in production |
| `refresh` | 64-character opaque random token | 7 days by default | `/api` | `HttpOnly`, `SameSite=Lax`, `Secure` in production |

Browsers must call the API with `credentials: 'include'`. There is **no**
`Authorization` header support. The refresh cookie is scoped to `/api` so any
API request can trigger silent access-token renewal
(`backend/src/auth/cookies.js`, `backend/src/auth/middleware.js`).

### 1.2 Error envelope

```json
{
  "error": {
    "message": "Human-readable reason.",
    "code": "MACHINE_READABLE_CODE",
    "details": [
      { "path": "password", "message": "Password must be at least 8 characters long." }
    ]
  }
}
```

`details` appears only for validation errors. See
[§10 Error catalogue](#10-error-catalogue).

### 1.3 Status codes used

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `201` | Created |
| `204` | Success with empty body |
| `400` | Malformed JSON or invalid identifier |
| `401` | Not authenticated / bad credentials |
| `403` | Authenticated but forbidden |
| `404` | Resource not found |
| `409` | Conflict (duplicate, immutable owner, version cap) |
| `422` | Body validation failed |
| `429` | Rate limited (register/login) |
| `500` | Unexpected server error |

### 1.4 Shared response shapes

**DocumentSummary** — produced by `toDocumentSummary()` in
`backend/src/serializers/document.js`.

```json
{
  "id": "665f1c2ab7d4e93f0c9a1234",
  "title": "Product spec",
  "role": "owner",
  "previewText": "The first lines of the document…",
  "createdAt": "2026-12-11T09:00:00.000Z",
  "updatedAt": "2026-12-11T10:30:00.000Z",
  "owner": { "id": "665e1c2ab7d4e93f0c9a0001", "name": "Ada Lovelace" }
}
```

`previewText` is `null` when the stored string is empty. `owner` is `null` if the
owner user was deleted.

**Member** — `toMember()`.

```json
{
  "userId": "665e1c2ab7d4e93f0c9a0001",
  "name": "Ada Lovelace",
  "email": "ada@example.com",
  "role": "owner",
  "avatarUrl": null
}
```

**Invite** — `toInvite()`; only returned to the document owner.

```json
{
  "id": "6660a1b2c3d4e5f60718293a",
  "email": "future@example.com",
  "role": "editor",
  "invitedBy": { "id": "665e1c2ab7d4e93f0c9a0001", "name": "Ada Lovelace" },
  "emailStatus": "sent",
  "emailSentAt": "2026-12-11T09:00:03.000Z",
  "createdAt": "2026-12-11T09:00:00.000Z"
}
```

**VersionSummary** — `toVersionSummary()`.

```json
{
  "id": "6661b2c3d4e5f60718293a44",
  "name": "Before the rewrite",
  "createdAt": "2026-12-12T09:00:00.000Z",
  "createdBy": { "id": "665e1c2ab7d4e93f0c9a0001", "name": "Grace Hopper" },
  "previewText": "The first lines of the document…"
}
```

**VersionDetail** — summary plus `previewHtml` and `contentJSON`.

### 1.5 Role hierarchy

`backend/src/services/docs.service.js` defines:

```js
const ROLE_RANK = { viewer: 1, commenter: 2, editor: 3, owner: 4 }
```

| Action | viewer | commenter | editor | owner |
| --- | --- | --- | --- | --- |
| List / open / read members | ✅ | ✅ | ✅ | ✅ |
| List / preview versions | ✅ | ✅ | ✅ | ✅ |
| Export | ✅ | ✅ | ✅ | ✅ |
| Save / restore versions | — | — | ✅ | ✅ |
| Rename / update preview text | — | — | ✅ | ✅ |
| Invite / change roles / remove others | — | — | — | ✅ |
| Delete a version | author only | author only | author only | any |
| Leave the document | ✅ | ✅ | ✅ | — |
| Delete the document | — | — | — | ✅ |

`commenter` is currently read-only; comments are not implemented.

---

## 2. Endpoint index

| # | Method | Path | Auth | Purpose |
| --- | --- | --- | --- | --- |
| 1 | `GET` | `/health` | — | Liveness probe |
| 2 | `POST` | `/auth/register` | — | Create account |
| 3 | `POST` | `/auth/login` | — | Sign in |
| 4 | `POST` | `/auth/refresh` | refresh | Rotate refresh token |
| 5 | `POST` | `/auth/logout` | optional refresh | Revoke session |
| 6 | `GET` | `/auth/me` | access/refresh | Current profile |
| 7 | `PATCH` | `/auth/me` | access/refresh | Update name/avatar |
| 8 | `PATCH` | `/auth/password` | access/refresh | Change password |
| 9 | `GET` | `/docs?q=` | access | List/search documents |
| 10 | `POST` | `/docs` | access | Create document |
| 11 | `GET` | `/docs/:docId` | member | Document + members |
| 12 | `PATCH` | `/docs/:docId` | editor+ | Rename / preview text |
| 13 | `DELETE` | `/docs/:docId` | owner | Delete document |
| 14 | `GET` | `/docs/:docId/members` | member | Member list |
| 15 | `POST` | `/docs/:docId/members` | owner | Invite by email |
| 16 | `PATCH` | `/docs/:docId/members/:userId` | owner | Change role |
| 17 | `DELETE` | `/docs/:docId/members/:userId` | owner / self | Remove access |
| 18 | `DELETE` | `/docs/:docId/invites/:inviteId` | owner | Revoke invite |
| 19 | `POST` | `/docs/:docId/invites/:inviteId/resend` | owner | Resend invite email |
| 20 | `GET` | `/docs/:docId/versions` | member | List versions |
| 21 | `POST` | `/docs/:docId/versions` | editor+ | Save version |
| 22 | `GET` | `/docs/:docId/versions/:versionId` | member | Version detail |
| 23 | `POST` | `/docs/:docId/versions/:versionId/restore` | editor+ | Restore version |
| 24 | `DELETE` | `/docs/:docId/versions/:versionId` | owner / author | Delete version |
| 25 | `GET` | `/docs/:docId/export?format=` | member | File download |
| — | `WS` | `/ws/<docId>` or `/ws?doc=<docId>` | member | Yjs sync + awareness |

Route mounting lives in `backend/src/routes/index.js`:

```js
apiRouter.use('/auth', authRouter)
apiRouter.use('/docs/:docId/versions', versionsRouter)
apiRouter.use('/docs', docsRouter)
```

The versions router is mounted first so its nested paths win over
`/docs/:docId`.

---

## 3. Health

### 3.1 `GET /api/health`

No authentication. Returns process liveness; used by uptime checks and the test
suite.

**200**

```json
{
  "status": "ok",
  "uptime": 42,
  "timestamp": "2026-12-12T10:30:00.000Z"
}
```

`uptime` is `Math.round(process.uptime())` in seconds. Implemented directly in
`backend/src/app.js`.

---

## 4. Authentication

All handlers live in `backend/src/routes/auth.routes.js`; business logic is in
`backend/src/services/auth.service.js`.

### 4.1 `POST /api/auth/register`

Creates a user with an Argon2id password hash, claims any pending document
invitations for that email, creates a refresh session, and returns both cookies.

**Headers:** `Content-Type: application/json`

**Body**

```json
{
  "name": "Ada Lovelace",
  "email": "ada@example.com",
  "password": "correct-horse-battery-staple"
}
```

| Field | Validation |
| --- | --- |
| `name` | required, trimmed, 1–80 chars |
| `email` | required, trimmed, lower-cased, valid email, ≤254 chars |
| `password` | required, 8–128 chars |

**201** — sets `access` and `refresh` cookies.

```json
{
  "user": {
    "id": "665f1c2ab7d4e93f0c9a1234",
    "name": "Ada Lovelace",
    "email": "ada@example.com",
    "avatarUrl": null
  }
}
```

**Errors:** `409 EMAIL_TAKEN` · `422 VALIDATION_ERROR` · `429 RATE_LIMITED` ·
`400 MALFORMED_JSON`

**Implementation:** `authService.register()` hashes the password, inserts the
user, calls `acceptPendingInvites()`, then `issueTokens()`. A duplicate-key
error from Mongo (`E11000`) is mapped to `EMAIL_TAKEN`.

**Database operations:** `User.create`, `DocumentInvite.find`,
`DocumentMember.updateOne` (upsert per invite), `DocumentInvite.deleteMany`,
`Session.create`.

---

### 4.2 `POST /api/auth/login`

**Body**

```json
{ "email": "ada@example.com", "password": "correct-horse-battery-staple" }
```

| Field | Validation |
| --- | --- |
| `email` | valid email, trimmed/lower-cased |
| `password` | 1–128 chars |

**200** — same body as register; sets both cookies.

**Errors:** `401 INVALID_CREDENTIALS` (always the same message) ·
`422 VALIDATION_ERROR` · `429 RATE_LIMITED`

**Implementation:** loads `passwordHash` explicitly (`select('+passwordHash')`).
When the email does not exist it verifies a cached dummy hash so response time
does not reveal account existence. It also re-claims pending invitations,
covering invitations created after sign-up.

**Database operations:** `User.findOne`, `DocumentInvite.find`,
`DocumentMember.updateOne`, `DocumentInvite.deleteMany`, `Session.create`.

---

### 4.3 `POST /api/auth/refresh`

Requires the `refresh` cookie. Rotates the token: the presented session row is
deleted and a new refresh token + access token are issued.

**200** — same `{ user }` body; sets both cookies.

**Errors:** `401 UNAUTHENTICATED` (no cookie) · `401 SESSION_EXPIRED` (unknown,
expired, or previously rotated). Cookies are cleared on failure.

**Implementation:** `authService.refresh()` looks up the HMAC of the presented
token, deletes it, then calls `issueTokens()`.

**Database operations:** `Session.findOne`, `Session.deleteOne`,
`User.findById`, `Session.create`.

---

### 4.4 `POST /api/auth/logout`

Deletes the session matching the refresh cookie and clears both cookies. The
access token becomes unusable immediately because `requireAuth` checks the
session row on every request.

**200/204** — the route responds `204` with no body.

**Errors:** none for an already-signed-out caller (idempotent).

**Database operations:** `Session.deleteMany({ tokenHash })`.

---

### 4.5 `GET /api/auth/me`

Requires a valid access cookie, or a valid refresh cookie (which triggers silent
access-token renewal).

**200**

```json
{
  "user": {
    "id": "665f1c2ab7d4e93f0c9a1234",
    "name": "Ada Lovelace",
    "email": "ada@example.com",
    "avatarUrl": null
  }
}
```

**Errors:** `401 UNAUTHENTICATED`

**Implementation:** `requireAuth` (`backend/src/auth/middleware.js`) either
validates the JWT and the live session, or mints a new access cookie from the
refresh session. The route simply returns `req.auth.user`.

---

### 4.6 `PATCH /api/auth/me`

Send at least one field.

```json
{
  "name": "Ada Byron",
  "avatarUrl": "https://example.com/ada.png"
}
```

| Field | Validation |
| --- | --- |
| `name` | optional, trimmed, 1–80 chars |
| `avatarUrl` | optional, valid URL, ≤500 chars, `null` or `""` clears it |

**200** → `{ "user": { ... } }`

**Errors:** `401 UNAUTHENTICATED` · `404 USER_NOT_FOUND` ·
`422 VALIDATION_ERROR` (empty body, invalid URL, name too long)

**Implementation:** `authService.updateProfile()` builds a partial `$set` and
uses `findByIdAndUpdate` with `runValidators` and `returnDocument: 'after'`.

**Database operations:** `User.findByIdAndUpdate`.

---

### 4.7 `PATCH /api/auth/password`

```json
{
  "currentPassword": "correct-horse-battery-staple",
  "newPassword": "a-brand-new-password"
}
```

| Field | Validation |
| --- | --- |
| `currentPassword` | required, 1–128 chars |
| `newPassword` | required, 8–128 chars, different from current |

**204** — empty body. The current session stays valid; every other session for
the account is deleted.

**Errors:** `401 INVALID_PASSWORD` · `422 VALIDATION_ERROR`

**Implementation:** `authService.changePassword()` verifies the current hash,
stores the new Argon2id hash, then runs
`Session.deleteMany({ userId, _id: { $ne: currentSessionId } })`.

**Database operations:** `User.findById`, `User.save`,
`Session.deleteMany`.

---

## 5. Documents

Implemented in `backend/src/routes/docs.routes.js` and
`backend/src/services/docs.service.js`. Every route in this router runs
`requireAuth` first (`docsRouter.use(requireAuth)`).

### 5.1 `GET /api/docs?q=<search>`

Any signed-in user. Returns only documents where a `DocumentMember` row exists,
most recently updated first, capped at 200.

**Query parameters**

| Name | Type | Rules |
| --- | --- | --- |
| `q` | string | optional; trimmed, capped at 200 chars; literal text (regex metacharacters escaped) |

**200**

```json
{ "docs": [ { "...DocumentSummary...": true } ] }
```

**Errors:** `401 UNAUTHENTICATED`

**Implementation:** `listDocuments()` loads the caller's memberships, builds a
role map, queries `Document` by `_id: { $in: ... }`, applies a case-insensitive
regex to `title` and `previewText`, sorts by `updatedAt: -1`, and maps with the
caller's role.

**Database operations:** `DocumentMember.find`, `Document.find().populate('ownerId')`.

---

### 5.2 `POST /api/docs`

**Body**

```json
{ "title": "Product spec" }
```

`title` is optional, 1–200 characters; defaults to `Untitled document`.

**201**

```json
{ "doc": { "...DocumentSummary...": true, "role": "owner" } }
```

**Errors:** `401 UNAUTHENTICATED` · `422 VALIDATION_ERROR`

**Implementation:** `createDocument()` writes the document, then the owner
membership. If membership creation fails, the document is deleted so no
inaccessible document is left behind.

**Database operations:** `Document.create`, `DocumentMember.create`,
`User.findById` (owner name), rollback `Document.deleteOne` on failure.

---

### 5.3 `GET /api/docs/:docId`

Any member. Returns metadata, members, and (for the owner only) pending invites.

**200**

```json
{
  "doc": {
    "...DocumentSummary...": true,
    "members": [ { "...Member...": true } ],
    "invites": [ { "...Invite...": true } ]
  }
}
```

`invites` is an empty array for viewers/editors/commenters.

**Errors:** `401 UNAUTHENTICATED` · `403 DOCUMENT_FORBIDDEN` ·
`404 DOCUMENT_NOT_FOUND`

**Implementation:** `getDocument()` calls `requireDocument()` (validates
ObjectId, existence, membership), populates the owner, and loads members and
invites concurrently.

**Database operations:** `Document.findById`, `DocumentMember.findOne`,
`DocumentMember.find().populate('userId')`, `DocumentInvite.find().populate('invitedBy')`.

---

### 5.4 `PATCH /api/docs/:docId`

Editors and owners. Send at least one field.

```json
{
  "title": "Roadmap Q1",
  "previewText": "Quarterly planning notes"
}
```

| Field | Validation |
| --- | --- |
| `title` | optional, trimmed, 1–200 chars |
| `previewText` | optional, ≤2000 chars |

**200** → `{ "doc": DocumentSummary }` with the caller's role.

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `404 DOCUMENT_NOT_FOUND` ·
`422 VALIDATION_ERROR`

**Implementation:** `updateDocument()` requires `editor`, applies a partial
`$set`, and returns the updated summary.

**Database operations:** `Document.findById`, `DocumentMember.findOne`,
`Document.findByIdAndUpdate().populate('ownerId')`.

---

### 5.5 `DELETE /api/docs/:docId`

Owner only. Removes memberships, pending invites, Yjs update log, snapshots,
versions, and the document row. The in-memory Y.Doc is discarded **without**
flushing so deleted content cannot be written back.

**204** — empty body.

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `404 DOCUMENT_NOT_FOUND`

**Implementation:** `deleteDocument()` calls `discardDocument()` from
`backend/src/realtime/docManager.js`, then runs all six deletes in parallel.

**Database operations:** `DocumentMember.deleteMany`,
`DocumentInvite.deleteMany`, `DocumentUpdate.deleteMany`,
`DocumentSnapshot.deleteMany`, `Version.deleteMany`, `Document.deleteOne`.

---

## 6. Members and invitations

### 6.1 `GET /api/docs/:docId/members`

Any member.

**200**

```json
{
  "members": [ { "...Member...": true } ],
  "invites": [ { "...Invite...": true } ]
}
```

Members are sorted by `createdAt` ascending (join order). Only the owner receives
pending invites.

**Errors:** `401` · `403 DOCUMENT_FORBIDDEN` · `404 DOCUMENT_NOT_FOUND`

**Database operations:** `Document.findById`, `DocumentMember.findOne`,
`DocumentMember.find().populate('userId')`, `DocumentInvite.find().populate('invitedBy')`.

---

### 6.2 `POST /api/docs/:docId/members`

Owner only. Invites an email address.

```json
{ "email": "grace@example.com", "role": "editor" }
```

| Field | Validation |
| --- | --- |
| `email` | valid email, trimmed/lower-cased, ≤254 chars |
| `role` | `editor`, `commenter`, or `viewer` (`owner` is not assignable) |

**Behaviour**

- If the email belongs to an existing account: creates the membership
  immediately, deletes any stale pending invite, and queues a notification email
  (fire-and-forget).
- If no account exists: creates a `DocumentInvite` row and queues the invitation
  email; delivery status is recorded on the row.
- The email is sent **after** the HTTP response (`setImmediate`), so SMTP latency
  cannot fail the request.

**201**

```json
{
  "members": [ { "...Member...": true } ],
  "invites": [ { "...Invite...": true } ]
}
```

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `409 ALREADY_A_MEMBER` ·
`409 ALREADY_INVITED` · `422 VALIDATION_ERROR`

**Implementation:** `inviteMember()` in `docs.service.js`; email templates are
built in `backend/src/mail/mailer.js`.

**Database operations:** `Document.findById`, `DocumentMember.findOne`,
`User.findOne`, `DocumentMember.create` or `DocumentInvite.create`,
`DocumentInvite.deleteOne`, member/invite reads for the response.

---

### 6.3 `PATCH /api/docs/:docId/members/:userId`

Owner only.

```json
{ "role": "viewer" }
```

**200** → `{ "members": [...], "invites": [...] }`

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `404 MEMBER_NOT_FOUND` ·
`409 OWNER_ROLE_IMMUTABLE` · `422 VALIDATION_ERROR`

**Implementation:** `updateMemberRole()` loads the membership, refuses to change
the owner row, then saves the new role.

**Note:** an open WebSocket keeps the role captured at upgrade time, so a
downgrade takes effect on the realtime socket only after that user reconnects.
REST checks always use the current role.

**Database operations:** `DocumentMember.findOne`, `DocumentMember.save`.

---

### 6.4 `DELETE /api/docs/:docId/members/:userId`

The owner can remove anyone; any member can remove themselves (leave). The owner
can never be removed.

**204** — empty body.

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `404 MEMBER_NOT_FOUND` ·
`409 CANNOT_REMOVE_OWNER`

**Implementation:** `removeMember()` checks the requester is the owner or the
target user, loads the target row, refuses owner removal, then deletes it.

**Database operations:** `DocumentMember.findOne`, `DocumentMember.deleteOne`.

---

### 6.5 `DELETE /api/docs/:docId/invites/:inviteId`

Owner only. Revokes an unclaimed pending invitation.

**200** → `{ "members": [...], "invites": [...remaining...] }`

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `404 INVITE_NOT_FOUND`

**Database operations:** `DocumentInvite.findOneAndDelete`, then member/invite reads.

---

### 6.6 `POST /api/docs/:docId/invites/:inviteId/resend`

Owner only. Re-sends the pending invitation email and waits for the result, so
the returned invite row already reflects `sent` or `failed`.

**200** → `{ "members": [...], "invites": [...] }`

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `404 INVITE_NOT_FOUND`

**Implementation:** `resendInvite()` calls `deliverInviteEmail()` synchronously
(unlike the original queued send) and then reloads the access payload.

**Database operations:** `DocumentInvite.findById().populate(...)`,
`DocumentInvite.updateOne` (status/attempts), member/invite reads.

---

## 7. Versions

Implemented in `backend/src/routes/versions.routes.js` and
`backend/src/services/versions.service.js`. Versions are application-level
snapshots (`contentJSON`, `previewHtml`, `previewText`), not binary Yjs snapshots.

### 7.1 `GET /api/docs/:docId/versions`

Any member. Newest first, capped at 200 rows. Content fields are omitted.

**200**

```json
{ "versions": [ { "...VersionSummary...": true } ] }
```

**Errors:** `401` · `403 DOCUMENT_FORBIDDEN` · `404 DOCUMENT_NOT_FOUND`

**Database operations:** `Document.findById`, `DocumentMember.findOne`,
`Version.find().sort({ createdAt: -1 }).limit(200).populate('createdBy')`.

---

### 7.2 `POST /api/docs/:docId/versions`

Editors and owners. Captures a named version. The client supplies the rendered
preview and ProseMirror JSON.

```json
{
  "name": "Before the rewrite",
  "previewHtml": "<p>Snapshot body</p>",
  "previewText": "Snapshot body",
  "contentJSON": { "type": "doc", "content": [] }
}
```

| Field | Validation |
| --- | --- |
| `name` | required, trimmed, 1–120 chars |
| `previewHtml` | optional, ≤500 000 chars |
| `previewText` | optional, ≤2000 chars |
| `contentJSON` | optional, any JSON value |

At least one of `previewHtml` or `contentJSON` must be present.

**201** → `{ "version": VersionSummary }`

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `409 VERSION_LIMIT_REACHED` ·
`422 VALIDATION_ERROR`

**Implementation:** `createVersion()` requires `editor`, counts existing rows,
rejects at 200, then inserts.

**Database operations:** `Version.countDocuments`, `Version.create`,
`Version.populate('createdBy')` (implicit reload).

---

### 7.3 `GET /api/docs/:docId/versions/:versionId`

Any member. Returns the full version, including `previewHtml` and `contentJSON`.

**200**

```json
{ "version": { "...VersionDetail...": true } }
```

**Errors:** `401` · `403 DOCUMENT_FORBIDDEN` · `404 DOCUMENT_NOT_FOUND` ·
`404 VERSION_NOT_FOUND` (unknown, malformed, or belonging to another document)

**Database operations:** `Document.findById`, `DocumentMember.findOne`,
`Version.findOne({ _id, docId }).populate('createdBy')`.

---

### 7.4 `POST /api/docs/:docId/versions/:versionId/restore`

Editors and owners. Returns the stored content and updates the document's
`updatedAt` and `previewText`. The **client** applies `contentJSON` inside the
collaborative editor, which produces a normal Yjs transaction.

**200**

```json
{
  "doc": { "...DocumentSummary...": true },
  "version": { "...VersionDetail...": true }
}
```

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `404 VERSION_NOT_FOUND`

**Implementation:** `restoreVersion()`; see the note below about content
replacement.

**Database operations:** `Document.findById`, `DocumentMember.findOne`,
`Version.findOne`, `Document.findByIdAndUpdate`.

> **Important limitation:** restore replaces the whole document content; edits
> made after the version was saved are discarded. It is not a CRDT rewind, so no
> branch is created.

---

### 7.5 `DELETE /api/docs/:docId/versions/:versionId`

The owner can delete any version; any other member can delete only the versions
they created.

**204** — empty body.

**Errors:** `401` · `403 INSUFFICIENT_ROLE` · `404 VERSION_NOT_FOUND`

**Database operations:** `Version.findOne` (without populating the author),
`Version.deleteOne`.

---

## 8. Export

### 8.1 `GET /api/docs/:docId/export?format=html|txt|md|pdf|docx`

Any member, including viewers. Returns a downloadable file built from the live
Y.Doc (when loaded) or snapshot + update log.

**Query parameters**

| Name | Required | Accepted values | Output |
| --- | --- | --- | --- |
| `format` | yes | `html`, `txt`, `md` / `markdown`, `pdf`, `docx` / `word` / `doc` | HTML page, plain text, Markdown, PDF, DOCX |

**Response headers**

```
Content-Type: text/html; charset=utf-8
            | text/plain; charset=utf-8
            | text/markdown; charset=utf-8
            | application/pdf
            | application/vnd.openxmlformats-officedocument.wordprocessingml.document
Content-Disposition: attachment; filename="product-spec.md"
Cache-Control: no-store
```

The filename is a slug of the document title (`slugify()`), truncated to 80
characters, with `document` as fallback. **200** returns the file body directly;
there is no JSON envelope.

**Errors:** `401` · `403 DOCUMENT_FORBIDDEN` · `404 DOCUMENT_NOT_FOUND` ·
`422 VALIDATION_ERROR` (unknown format)

**Implementation:** `exportService.exportDocument()`:

1. Normalises the format and rejects unknown values with `422`.
2. Calls `requireDocument()` (any member).
3. Loads the entry with `docManager.getEntry()` and calls `docManager.touch()`.
4. Converts the `default` `Y.XmlFragment` to ProseMirror JSON with
   `yXmlFragmentToProsemirrorJSON`.
5. Serialises with the HTML/Markdown/text writers, or PDFKit / `docx`.
6. Calls `docManager.scheduleEviction(entry)` so a read-only export does not keep
   the document resident forever.

**Database operations:** `Document.findById`, `DocumentMember.findOne`, and
realtime load (`DocumentSnapshot.findOne`, `DocumentUpdate.find`) when the
document is not already in memory.

**Supported content:** StarterKit nodes and marks — headings, paragraphs,
bullet/ordered lists, blockquotes, code blocks, horizontal rules, hard breaks,
bold/italic/strike/code. Unknown nodes fall back to their children.

---

## 9. Realtime WebSocket

The server attaches a `ws` `WebSocketServer({ noServer: true })` to the same
HTTP server (`backend/src/realtime/server.js`).

| Item | Value |
| --- | --- |
| URL | `ws://<host>/ws/<documentId>` or `ws://<host>/ws?doc=<documentId>` |
| Auth | `access` cookie, falling back to `refresh` |
| Origin | must equal an entry in `CLIENT_ORIGIN`, or be same-origin |
| Protocol | binary y-websocket v3 (`y-protocols/sync`, `y-protocols/awareness`) |
| Max frame | `MAX_WS_PAYLOAD_BYTES` (default 5 MiB) |
| Heartbeat | ping every `WS_HEARTBEAT_MS` (default 30 s) |

### 9.1 Close codes

| Code | Meaning |
| --- | --- |
| `4400` | missing document id |
| `4401` | not authenticated |
| `4403` | origin not allowed, or authenticated non-member |
| `4404` | malformed id or document does not exist |
| `1011` | unexpected server error during upgrade |

The upgrade is accepted and then closed with one of these codes so the browser
provider surfaces a terminal close instead of retrying forever.

### 9.2 Wire messages

| Type | Name | Direction | Effect |
| --- | --- | --- | --- |
| `0` | sync | both | sync step 1/2 and incremental Yjs updates |
| `1` | awareness | both | presence/cursor state |
| `3` | query awareness | client → server | server replies with all presence states |

Unknown message types are ignored. Malformed frames are caught and logged; the
document stays alive (`protocol.handleMessage`).

### 9.3 Write permission

`WRITABLE_ROLES = new Set(['owner', 'editor'])` in `server.js`. In
`protocol.handleSync`, a non-writable connection may send only
`messageYjsSyncStep1`; step 2 and incremental updates are dropped. Viewers still
receive every broadcast.

### 9.4 Example client

The frontend uses `y-websocket`; no custom framing is needed. A minimal raw
client is shown in `backend/tests/realtime.test.js`, which encodes sync and
awareness frames with `lib0/encoding` and `y-protocols`.

---

## 10. Error catalogue

| Code | Status | Source |
| --- | --- | --- |
| `VALIDATION_ERROR` | 422 | Zod / Mongoose validation |
| `MALFORMED_JSON` | 400 | Express body parser |
| `INVALID_ID` | 400 | Mongoose `CastError` |
| `CONFLICT` | 409 | Unhandled duplicate key |
| `EMAIL_TAKEN` | 409 | `auth.service.js` |
| `INVALID_CREDENTIALS` | 401 | `auth.service.js` |
| `UNAUTHENTICATED` | 401 | `requireAuth` |
| `SESSION_EXPIRED` | 401 | `auth.service.js` |
| `INVALID_PASSWORD` | 401 | `auth.service.js` |
| `USER_NOT_FOUND` | 404 | `auth.service.js` |
| `RATE_LIMITED` | 429 | `rateLimit.js` |
| `NOT_FOUND` | 404 | `notFound.js` |
| `ORIGIN_NOT_ALLOWED` | 403 | CORS callback |
| `DOCUMENT_NOT_FOUND` | 404 | `docs.service.js` |
| `DOCUMENT_FORBIDDEN` | 403 | `requireDocument` |
| `INSUFFICIENT_ROLE` | 403 | `assertRole` / version delete |
| `MEMBER_NOT_FOUND` | 404 | `docs.service.js` |
| `ALREADY_A_MEMBER` | 409 | `inviteMember` |
| `ALREADY_INVITED` | 409 | `inviteMember` |
| `OWNER_ROLE_IMMUTABLE` | 409 | `updateMemberRole` |
| `CANNOT_REMOVE_OWNER` | 409 | `removeMember` |
| `INVITE_NOT_FOUND` | 404 | `revokeInvite` / `resendInvite` |
| `VERSION_NOT_FOUND` | 404 | `versions.service.js` |
| `VERSION_LIMIT_REACHED` | 409 | `createVersion` |
| `INTERNAL_ERROR` | 500 | `errorHandler.js` |

---

## 11. API testing quick start

### cURL

```bash
# Register and keep cookies
curl -i -c cookies.txt -X POST http://localhost:4000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Ada Lovelace","email":"ada@example.com","password":"correct-horse-battery-staple"}'

# Current profile
curl -s -b cookies.txt http://localhost:4000/api/auth/me

# Create and list documents
curl -s -b cookies.txt -X POST http://localhost:4000/api/docs \
  -H "Content-Type: application/json" -d '{"title":"Product spec"}'
curl -s -b cookies.txt "http://localhost:4000/api/docs?q=product"

# Save a version, then preview / restore it
curl -s -b cookies.txt -X POST http://localhost:4000/api/docs/<id>/versions \
  -H "Content-Type: application/json" \
  -d '{"name":"Before rewrite","previewText":"Snapshot body"}'
curl -s -b cookies.txt http://localhost:4000/api/docs/<id>/versions
curl -s -b cookies.txt -X POST http://localhost:4000/api/docs/<id>/versions/<vid>/restore

# Export
curl -b cookies.txt -OJ "http://localhost:4000/api/docs/<id>/export?format=html"
```

### Postman

1. Create a collection with base URL `http://localhost:4000/api`.
2. Turn **Settings → General → Automatically follow redirects** off if desired.
3. In the collection **Cookies** manager, add `localhost`; Postman stores
   `access`/`refresh` automatically after register/login.
4. Alternatively use the Postman cookie jar and call `/auth/register` once.
5. Send `Content-Type: application/json` on mutating requests.
6. For WebSocket, use a WebSocket client that supports custom headers/cookies;
   the browser's `y-websocket` provider is the reference implementation.

---

## 12. Cross-references

New here? [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) §0 gives the
reading order; start with its overview before using this file as a lookup.

| Document | What it contains | Read it when |
| --- | --- | --- |
| [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) | Full overview: stack and rationale, endpoint index, auth model, workflows, configuration, testing | You are new to the project — start there first |
| [`ARCHITECTURE.md`](./ARCHITECTURE.md) | Layered module map, request lifecycle, realtime protocol, persistence pipeline, error flow | You need to trace what happens behind an endpoint |
| [`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md) | Every collection, field, index, relationship, query pattern, schema risk | A response shape or stored value needs explaining |
| [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) | Why each technology was chosen over its alternatives, trade-offs, 14 challenge narratives | You want to review or contest a design decision |

Source locations:

- Endpoint implementation: `backend/src/routes/`
- Business logic: `backend/src/services/`
- Request/response shapes: `backend/src/serializers/`
- Validation: `backend/src/validators/`
- Realtime: `backend/src/realtime/`
- OpenAPI: `backend/docs/openapi.yaml`
