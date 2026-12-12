# Quill API — Reference

Human-readable reference for the REST API and the realtime WebSocket endpoint.
The machine-readable version of the REST surface is
[`openapi.yaml`](./openapi.yaml) (OpenAPI 3.1); OpenAPI does not describe
WebSocket endpoints, so those live in [Realtime (WebSocket)](#realtime-websocket)
below.

- **Base URL (local):** `http://localhost:4000/api`
- **Content type:** `application/json` everywhere except file downloads and
  WebSocket frames.
- **IDs** are returned as strings (`id`), never Mongo `_id` objects.
- **Version:** `0.1.0`

---

## Authentication model

The API uses **httpOnly cookies**. There is no `Authorization` header and no
token handling in client JavaScript — the browser sends cookies automatically
on `fetch` (with `credentials: 'include'`, which the frontend already does) and
on the WebSocket upgrade.

| Cookie | Value | Lifetime | `Path` | Flags |
| --- | --- | --- | --- | --- |
| `access` | signed JWT (`sub` = user id, `sid` = session id) | 15 min | `/` | `HttpOnly`, `SameSite=Lax`, `Secure` in production |
| `refresh` | opaque 64-character random token | 7 days | `/api` | `HttpOnly`, `SameSite=Lax`, `Secure` in production |

How it behaves:

1. **Register / login** sets both cookies.
2. Any authenticated request accepts the `access` cookie.
3. If `access` is missing or expired but `refresh` is still valid, the server
   **silently mints a new access cookie** on that response — clients never have
   to call `/auth/refresh` themselves.
4. `/auth/refresh` **rotates** the refresh token. Replaying an old refresh token
   returns `401` and clears the cookies.
5. `logout` deletes the session, which revokes the access token **immediately**
   (the JWT carries its session id and is checked against the database).
6. Changing the password revokes every **other** session; the session that made
   the change stays signed in.

Because cookies are `HttpOnly`, JavaScript cannot read them — that is the point.
Call the API with `credentials: 'include'` (browser) or a cookie jar (curl).

---

## Conventions

### Error envelope

Every error has the same shape:

```json
{
  "error": {
    "message": "Human readable reason",
    "code": "MACHINE_READABLE_CODE",
    "details": [{ "path": "password", "message": "Password must be at least 8 characters long." }]
  }
}
```

`details` only appears on validation errors.

### Status codes

| Status | Meaning |
| --- | --- |
| `200` | OK |
| `201` | Created |
| `204` | No content (success, empty body) |
| `400` | Malformed request / JSON |
| `401` | Not authenticated or bad credentials |
| `403` | Authenticated but not allowed |
| `404` | Resource not found |
| `409` | Conflict (e.g. email already registered) |
| `422` | Validation failed |
| `429` | Rate limited |
| `500` | Internal server error |

### Error codes

| Code | Status | When |
| --- | --- | --- |
| `VALIDATION_ERROR` | 422 | Zod rejected the body |
| `EMAIL_TAKEN` | 409 | Registration email already exists |
| `INVALID_CREDENTIALS` | 401 | Wrong email or password (generic on purpose) |
| `UNAUTHENTICATED` | 401 | No valid access/refresh cookie |
| `SESSION_EXPIRED` | 401 | Refresh session invalid or expired |
| `INVALID_PASSWORD` | 401 | Wrong password on change-password |
| `USER_NOT_FOUND` | 404 | Token points to a deleted user |
| `MALFORMED_JSON` | 400 | Body is not valid JSON |
| `RATE_LIMITED` | 429 | Too many auth attempts |
| `NOT_FOUND` | 404 | Unknown route |
| `DOCUMENT_NOT_FOUND` | 404 | Missing or malformed document id |
| `MEMBER_NOT_FOUND` | 404 | No such member on the document |
| `INVITE_NOT_FOUND` | 404 | No such pending invitation |
| `DOCUMENT_FORBIDDEN` | 403 | Authenticated but not a member |
| `INSUFFICIENT_ROLE` | 403 | Role too low for the action |
| `ALREADY_A_MEMBER` | 409 | The person already has access |
| `ALREADY_INVITED` | 409 | A pending invitation already exists for that email |
| `OWNER_ROLE_IMMUTABLE` | 409 | The owner role cannot be changed |
| `CANNOT_REMOVE_OWNER` | 409 | The owner cannot be removed |
| `INTERNAL_ERROR` | 500 | Unexpected server error |

### Rate limiting

`POST /auth/register` and `POST /auth/login` are limited to **30 requests per
15 minutes per IP**. Exceeding it returns `429 RATE_LIMITED`.

---

## Endpoints

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/health` | — | Liveness check |
| `POST` | `/auth/register` | — | Create an account |
| `POST` | `/auth/login` | — | Sign in |
| `GET` | `/auth/me` | access | Current profile |
| `PATCH` | `/auth/me` | access | Update name / avatar |
| `PATCH` | `/auth/password` | access | Change password |
| `POST` | `/auth/refresh` | refresh | Rotate the refresh token |
| `POST` | `/auth/logout` | refresh | Revoke the session |
| `GET` | `/docs?q=` | access | List documents the user can access |
| `POST` | `/docs` | access | Create a document |
| `GET` | `/docs/:id` | member | Metadata + members |
| `PATCH` | `/docs/:id` | editor+ | Rename / update preview text |
| `DELETE` | `/docs/:id` | owner | Delete document |
| `GET` | `/docs/:id/members` | member | Member list |
| `POST` | `/docs/:id/members` | owner | Invite by email |
| `PATCH` | `/docs/:id/members/:userId` | owner | Change a member role |
| `DELETE` | `/docs/:id/members/:userId` | owner / self | Remove access |
| `DELETE` | `/docs/:id/invites/:inviteId` | owner | Revoke a pending invite |
| `POST` | `/docs/:id/invites/:inviteId/resend` | owner | Resend the invite email |
| `GET` | `/docs/:id/versions` | member | List named versions |
| `POST` | `/docs/:id/versions` | editor+ | Save the current content as a version |
| `GET` | `/docs/:id/versions/:vid` | member | Version preview + content |
| `POST` | `/docs/:id/versions/:vid/restore` | editor+ | Restore a version |
| `DELETE` | `/docs/:id/versions/:vid` | owner / author | Delete a version |
| `GET` | `/docs/:id/export?format=` | member | Download HTML / TXT / Markdown / PDF / Word |

---

### `GET /health`

No auth. Returns the process status.

**200**

```json
{
  "status": "ok",
  "uptime": 42,
  "timestamp": "2026-12-11T10:30:00.000Z"
}
```

---

### `POST /auth/register`

Creates a user, hashes the password with **Argon2id**, and signs them in.

**Request**

```json
{
  "name": "Ada Lovelace",
  "email": "ada@example.com",
  "password": "correct-horse-battery-staple"
}
```

| Field | Rules |
| --- | --- |
| `name` | 1–80 characters, trimmed |
| `email` | valid email, trimmed, lower-cased, unique |
| `password` | 8–128 characters |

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

**409** `EMAIL_TAKEN` · **422** `VALIDATION_ERROR` · **429** `RATE_LIMITED`

```bash
curl -i -c cookies.txt -X POST http://localhost:4000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Ada Lovelace","email":"ada@example.com","password":"correct-horse-battery-staple"}'
```

> The password hash is never returned or logged.

---

### `POST /auth/login`

**Request**

```json
{ "email": "ada@example.com", "password": "correct-horse-battery-staple" }
```

**200** — same body as register, and sets both cookies.

**401** `INVALID_CREDENTIALS` — always the generic message
`Invalid email or password.` (no account enumeration). **429** `RATE_LIMITED`.

```bash
curl -i -c cookies.txt -X POST http://localhost:4000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","password":"correct-horse-battery-staple"}'
```

---

### `GET /auth/me`

Requires a valid `access` cookie (or a valid `refresh` cookie, which triggers
silent renewal). Signed-out visitors get `401` — this is normal.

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

**401** `UNAUTHENTICATED`

```bash
curl -b cookies.txt http://localhost:4000/api/auth/me
```

If the response includes a new `access` cookie, it was silently renewed.

---

### `PATCH /auth/me`

Updates the signed-in user's profile. Send **at least one** of the fields.

**Request**

```json
{
  "name": "Ada Byron",
  "avatarUrl": "https://example.com/ada.png"
}
```

| Field | Rules |
| --- | --- |
| `name` | optional, 1–80 characters, trimmed |
| `avatarUrl` | optional, valid URL (max 500 chars), `null` or `""` to clear |

**200**

```json
{
  "user": {
    "id": "665f1c2ab7d4e93f0c9a1234",
    "name": "Ada Byron",
    "email": "ada@example.com",
    "avatarUrl": "https://example.com/ada.png"
  }
}
```

**401** `UNAUTHENTICATED` · **422** `VALIDATION_ERROR` (empty body, bad URL,
name too long)

```bash
curl -b cookies.txt -X PATCH http://localhost:4000/api/auth/me \
  -H "Content-Type: application/json" \
  -d '{"name":"Ada Byron","avatarUrl":null}'
```

---

### `PATCH /auth/password`

Verifies the current password, stores the new hash, and revokes every **other**
session for that account. The session making the request stays valid.

**Request**

```json
{
  "currentPassword": "correct-horse-battery-staple",
  "newPassword": "a-brand-new-password"
}
```

| Field | Rules |
| --- | --- |
| `currentPassword` | required, 1–128 characters |
| `newPassword` | required, 8–128 characters, different from the current one |

**204** — empty body. Cookies for this session stay valid.

**401** `INVALID_PASSWORD` · **422** `VALIDATION_ERROR`

```bash
curl -i -b cookies.txt -X PATCH http://localhost:4000/api/auth/password \
  -H "Content-Type: application/json" \
  -d '{"currentPassword":"correct-horse-battery-staple","newPassword":"a-brand-new-password"}'
```

After this call the old password no longer logs in.

---

### `POST /auth/refresh`

Exchanges a valid `refresh` cookie for a **new** access token and a **new**
refresh token (rotation). The old refresh token is deleted.

**200** — same `{ user }` body as login; sets both cookies.

**401** `UNAUTHENTICATED` (no refresh cookie) or `SESSION_EXPIRED` (unknown,
expired, or already-rotated token). Cookies are cleared on failure.

```bash
curl -i -b cookies.txt -c cookies.txt -X POST http://localhost:4000/api/auth/refresh
```

> Most clients do not need this endpoint — the access token renews silently on
> any authenticated request. Use it if you want to explicitly rotate.

---

### `POST /auth/logout`

Deletes the session behind the refresh cookie and clears both cookies.

**204** — empty body. The access token is revoked immediately even if its JWT
has not expired yet.

**401** is not returned for an already-signed-out caller; the call is
idempotent.

```bash
curl -i -b cookies.txt -c cookies.txt -X POST http://localhost:4000/api/auth/logout
```

---

## Documents

Every document belongs to an **owner** and has a membership row for each user
with access. Roles are ranked `viewer < commenter < editor < owner`.

| Action | viewer | commenter | editor | owner |
| --- | --- | --- | --- | --- |
| List / open / read members | ✅ | ✅ | ✅ | ✅ |
| Export to HTML / TXT / Markdown / PDF / Word | ✅ | ✅ | ✅ | ✅ |
| Rename, update preview text | — | — | ✅ | ✅ |
| Invite, change roles, remove others | — | — | — | ✅ |
| Leave the document | ✅ | ✅ | ✅ | — |
| Delete the document | — | — | — | ✅ |

`commenter` is currently read-only; comments are a later feature.

### Shapes

**DocumentSummary**

```json
{
  "id": "665f1c2ab7d4e93f0c9a1234",
  "title": "Product spec",
  "role": "owner",
  "previewText": "The first ~600 characters of plain text…",
  "createdAt": "2026-12-11T09:00:00.000Z",
  "updatedAt": "2026-12-11T10:30:00.000Z",
  "owner": { "id": "665e1c2ab7d4e93f0c9a0001", "name": "Ada Lovelace" }
}
```

**Member**

```json
{
  "userId": "665e1c2ab7d4e93f0c9a0001",
  "name": "Ada Lovelace",
  "email": "ada@example.com",
  "role": "owner",
  "avatarUrl": null
}
```

**Invite** (pending, only returned to the owner)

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

---

### `GET /docs?q=<search>`

Any signed-in user. Returns only documents they are a member of, most recently
updated first. `q` matches the title and preview text, case-insensitively, and
is treated as literal text (regex characters are escaped). Results are capped
at 200.

**200**

```json
{ "docs": [ { "...DocumentSummary...": true } ] }
```

```bash
curl -b cookies.txt "http://localhost:4000/api/docs?q=roadmap"
```

---

### `POST /docs`

Creates the document and an `owner` membership for the current user.

**Request**

```json
{ "title": "Untitled document" }
```

`title` is optional (1–200 characters); it defaults to `Untitled document`.

**201**

```json
{ "doc": { "...DocumentSummary...": true, "role": "owner" } }
```

**422** `VALIDATION_ERROR` (empty or too long title)

```bash
curl -b cookies.txt -X POST http://localhost:4000/api/docs \
  -H "Content-Type: application/json" \
  -d '{"title":"Product spec"}'
```

---

### `GET /docs/:id`

Any member. Returns the document plus its full member list.

**200**

```json
{
  "doc": {
    "...DocumentSummary...": true,
    "members": [ { "...Member...": true } ]
  }
}
```

**403** `DOCUMENT_FORBIDDEN` (authenticated non-member) ·
**404** `DOCUMENT_NOT_FOUND` (unknown or malformed id)

---

### `PATCH /docs/:id`

Editors and owners. Send at least one field.

**Request**

```json
{
  "title": "Roadmap Q1",
  "previewText": "Quarterly planning notes"
}
```

| Field | Rules |
| --- | --- |
| `title` | optional, 1–200 characters, trimmed |
| `previewText` | optional, max 2000 characters |

**200** → `{ "doc": DocumentSummary }` (with the caller's role)

**403** `INSUFFICIENT_ROLE` · **404** `DOCUMENT_NOT_FOUND` ·
**422** `VALIDATION_ERROR`

The frontend sends `previewText` from the editor about 1.5 s after typing stops,
so the list has a useful snippet without the server parsing Yjs state.

---

### `DELETE /docs/:id`

Owner only. Deletes the document and its membership rows, pending invitations,
version history and realtime state.

**204** — empty body.

**403** `INSUFFICIENT_ROLE` · **404** `DOCUMENT_NOT_FOUND`

```bash
curl -i -b cookies.txt -X DELETE http://localhost:4000/api/docs/665f1c2ab7d4e93f0c9a1234
```

---

### `GET /docs/:id/members`

Any member.

**200** → `{ "members": [ Member, ... ], "invites": [ Invite, ... ] }`, in join
order. `invites` is only populated for the owner.

---

### `POST /docs/:id/members`

Owner only. Invites by email.

**Request**

```json
{ "email": "grace@example.com", "role": "editor" }
```

`role` is one of `editor`, `commenter`, `viewer` (`owner` is not assignable).

If the email already belongs to an account, access is granted immediately and a
notification email is sent. Otherwise a **pending invitation** is stored and
claimed automatically when that email registers or next signs in.

The email is sent in the background (Nodemailer when `SMTP_HOST` is configured,
otherwise printed to the backend log). For pending invitations its delivery
status is recorded on the invite row.

**201** → `{ "members": [ ...updated list... ], "invites": [ ...pending... ] }`

**403** `INSUFFICIENT_ROLE` · **409** `ALREADY_A_MEMBER` (has access) ·
**409** `ALREADY_INVITED` (email already pending) · **422** `VALIDATION_ERROR`

```bash
curl -b cookies.txt -X POST http://localhost:4000/api/docs/665f.../members \
  -H "Content-Type: application/json" \
  -d '{"email":"grace@example.com","role":"editor"}'
```

> No real email is required in development: with `SMTP_HOST` empty the message
> is written to the server log. The invitation is always matched by address, so
> it works even if the email never arrives or is ignored.

---

### `PATCH /docs/:id/members/:userId`

Owner only.

**Request**

```json
{ "role": "viewer" }
```

**200** → `{ "members": [ ...updated list... ], "invites": [ ... ] }`

**403** `INSUFFICIENT_ROLE` · **404** `MEMBER_NOT_FOUND` ·
**409** `OWNER_ROLE_IMMUTABLE` (the owner's role can't change) ·
**422** `VALIDATION_ERROR`

---

### `DELETE /docs/:id/members/:userId`

The owner can remove anyone; any member can remove themselves (leave). The
owner can never be removed.

**204** — empty body.

**403** `INSUFFICIENT_ROLE` · **404** `MEMBER_NOT_FOUND` ·
**409** `CANNOT_REMOVE_OWNER`

---

### `DELETE /docs/:id/invites/:inviteId`

Owner only. Revokes a pending invitation that has not been claimed.

**200** → `{ "members": [ ... ], "invites": [ ...remaining... ] }`

**403** `INSUFFICIENT_ROLE` · **404** `INVITE_NOT_FOUND`

---

### `POST /docs/:id/invites/:inviteId/resend`

Owner only. Sends the pending invitation email again and waits for the result.

**200** → `{ "members": [ ... ], "invites": [ ... ] }`; the invite's
`emailStatus` is now `sent` or `failed`.

**403** `INSUFFICIENT_ROLE` · **404** `INVITE_NOT_FOUND`

---

### Documents example flow

```bash
# 1. Create a document (saves its id in the response)
curl -s -b cookies.txt -X POST http://localhost:4000/api/docs \
  -H "Content-Type: application/json" -d '{"title":"Product spec"}'

# 2. List / search
curl -s -b cookies.txt "http://localhost:4000/api/docs?q=product"

# 3. Rename
curl -s -b cookies.txt -X PATCH http://localhost:4000/api/docs/<id> \
  -H "Content-Type: application/json" -d '{"title":"Product spec v2"}'

# 4. Invite a teammate by email (pending until they sign up)
curl -s -b cookies.txt -X POST http://localhost:4000/api/docs/<id>/members \
  -H "Content-Type: application/json" \
  -d '{"email":"grace@example.com","role":"editor"}'

# 5. Delete (owner only)
curl -i -b cookies.txt -X DELETE http://localhost:4000/api/docs/<id>
```

---

## Versions

Named snapshots of a document. Any member can list and preview them; editors
and owners can save and restore. A version stores the rendered preview HTML,
a short plain-text snippet and the Tiptap/ProseMirror JSON used for restore.

**VersionSummary** (list rows)

```json
{
  "id": "6661b2c3d4e5f60718293a44",
  "name": "Before the rewrite",
  "createdAt": "2026-12-12T09:00:00.000Z",
  "createdBy": { "id": "665e1c2ab7d4e93f0c9a0001", "name": "Grace Hopper" },
  "previewText": "The first ~600 characters of plain text…"
}
```

**VersionDetail** adds `previewHtml` and `contentJSON`.

### `GET /docs/:id/versions`

Any member. Newest first, capped at 200 rows. Returns summaries without content.

**200**

```json
{ "versions": [ { "...VersionSummary...": true } ] }
```

**403** `DOCUMENT_FORBIDDEN` · **404** `DOCUMENT_NOT_FOUND`

---

### `POST /docs/:id/versions`

Editors and owners. Captures the current editor state.

**Request**

```json
{
  "name": "Before the rewrite",
  "previewHtml": "<p>Snapshot body</p>",
  "previewText": "Snapshot body",
  "contentJSON": { "type": "doc", "content": [] }
}
```

| Field | Rules |
| --- | --- |
| `name` | required, 1–120 characters, trimmed |
| `previewHtml` | optional, max 500 000 characters |
| `previewText` | optional, max 2000 characters |
| `contentJSON` | optional ProseMirror JSON; at least one of `previewHtml` / `contentJSON` is required |

**201** → `{ "version": VersionSummary }`

**403** `INSUFFICIENT_ROLE` · **409** `VERSION_LIMIT_REACHED` (200 versions) ·
**422** `VALIDATION_ERROR`

---

### `GET /docs/:id/versions/:vid`

Any member. Returns **VersionDetail**, including `contentJSON` used by restore.

**200** → `{ "version": VersionDetail }`

**404** `VERSION_NOT_FOUND` (unknown, malformed or from another document)

---

### `POST /docs/:id/versions/:vid/restore`

Editors and owners. Validates access, returns the stored content and touches the
document `updatedAt` / `previewText`. The client applies `contentJSON` inside the
collaborative editor, which is a normal Yjs transaction, so every connected peer
converges and the change is persisted like any edit.

> Restore is **content replacement**, not a CRDT rewind: the current content is
> discarded. The confirmation dialog warns about this.

**200**

```json
{
  "doc": { "...DocumentSummary...": true },
  "version": { "...VersionDetail...": true }
}
```

**403** `INSUFFICIENT_ROLE` · **404** `VERSION_NOT_FOUND`

---

### `DELETE /docs/:id/versions/:vid`

The document owner can delete any version; an editor can delete only versions
they created.

**204** — empty body.

**403** `INSUFFICIENT_ROLE` · **404** `VERSION_NOT_FOUND`

```bash
# Save a version
curl -s -b cookies.txt -X POST http://localhost:4000/api/docs/<id>/versions \
  -H "Content-Type: application/json" \
  -d '{"name":"Before the rewrite","previewText":"Snapshot body"}'

# List / preview / restore / delete
curl -s -b cookies.txt http://localhost:4000/api/docs/<id>/versions
curl -s -b cookies.txt http://localhost:4000/api/docs/<id>/versions/<vid>
curl -s -b cookies.txt -X POST http://localhost:4000/api/docs/<id>/versions/<vid>/restore
curl -i -b cookies.txt -X DELETE http://localhost:4000/api/docs/<id>/versions/<vid>
```

---

## Export

### `GET /docs/:id/export?format=html|txt|md|pdf|docx`

Any member, including viewers. Returns the document as a downloadable file.
The extension is taken from the document title.

| `format` | Content-Type | File |
| --- | --- | --- |
| `html` | `text/html; charset=utf-8` | Complete styled HTML page |
| `txt` | `text/plain; charset=utf-8` | Plain text with list markers |
| `md` | `text/markdown; charset=utf-8` | Markdown (`markdown` is also accepted) |
| `pdf` | `application/pdf` | A4 PDF generated with PDFKit |
| `docx` | `application/vnd.openxmlformats-officedocument.wordprocessingml.document` | Word document generated with `docx` (`word` / `doc` are also accepted) |

The response sets `Content-Disposition: attachment; filename="<slug>.<ext>"` and
`Cache-Control: no-store`.

The export reads the **live** Y.Doc when the document is open, so updates from
the last debounce window are included. If the document is not open it is loaded
from the newest snapshot plus the update log, then scheduled for eviction again.

Supported content is the StarterKit set: headings, paragraphs, bullet/ordered
lists, blockquotes, code blocks, horizontal rules, hard breaks, and
bold/italic/strike/code marks. PDF and Word keep the same structure with styled
headings, list indentation, monospace code blocks, and quote / rule treatments.
The document title is included as the HTML page title and as a heading or title
paragraph in Markdown, text, PDF, and Word output.

**200** — file body.

**403** `DOCUMENT_FORBIDDEN` · **404** `DOCUMENT_NOT_FOUND` ·
**422** `VALIDATION_ERROR` (unknown format)

```bash
curl -b cookies.txt -OJ "http://localhost:4000/api/docs/<id>/export?format=html"
curl -b cookies.txt -OJ "http://localhost:4000/api/docs/<id>/export?format=txt"
curl -b cookies.txt -OJ "http://localhost:4000/api/docs/<id>/export?format=md"
curl -b cookies.txt -OJ "http://localhost:4000/api/docs/<id>/export?format=pdf"
curl -b cookies.txt -OJ "http://localhost:4000/api/docs/<id>/export?format=docx"
```

---

## Realtime (WebSocket)

The collaborative document is a **Yjs** document synced over a WebSocket that
lives on the same HTTP server as the REST API. The browser uses the stock
`y-websocket` provider, so no custom client code is required.

| Item | Value |
| --- | --- |
| URL | `ws://<host>/ws/<documentId>` (also `/ws?doc=<documentId>`) |
| Auth | the same `access` (and `refresh`) cookies, read during the HTTP upgrade |
| Protocol | binary `y-websocket` v3: sync step 1/2, Yjs updates, awareness |
| Origin | must match `CLIENT_ORIGIN` when that variable is set |

### Roles on the wire

| Role | Receives updates | May send updates |
| --- | --- | --- |
| `owner` | ✅ | ✅ |
| `editor` | ✅ | ✅ |
| `commenter` | ✅ | ❌ dropped |
| `viewer` | ✅ | ❌ dropped |

### Close codes

The server accepts the upgrade and then closes with a terminal code, so the
browser provider surfaces a `closed` event instead of retrying forever:

| Code | Meaning |
| --- | --- |
| `4400` | malformed URL or missing `doc` id |
| `4401` | not authenticated / expired access cookie (client refreshes and retries) |
| `4403` | origin not allowed, or authenticated but not a member of the document |
| `4404` | document does not exist |
| `1011` | unexpected server error during the upgrade |

### Persistence

- Merged updates are appended to `document_updates` after a short debounce
  (`FLUSH_INTERVAL_MS`, default 1 s).
- When the last client leaves, the document is flushed, compacted into
  `document_snapshots` (`SNAPSHOT_EVERY_UPDATES`) and evicted after
  `DOC_EVICT_MS` (default 60 s).
- Re-opening a document replays the newest snapshot plus any later updates, so
  content survives restarts. Awareness is never persisted.
- `SIGINT`/`SIGTERM` flushes and snapshots every open document before Mongo
  disconnects.

Tunables live in [`../.env.example`](../.env.example):
`MAX_WS_PAYLOAD_BYTES`, `FLUSH_INTERVAL_MS`, `SNAPSHOT_EVERY_UPDATES`,
`DOC_EVICT_MS`, `WS_HEARTBEAT_MS`.

---

## Full example flow

```bash
# 1. Register (saves cookies)
curl -s -c cookies.txt -X POST http://localhost:4000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Ada Lovelace","email":"ada@example.com","password":"correct-horse-battery-staple"}'

# 2. Current profile
curl -s -b cookies.txt http://localhost:4000/api/auth/me

# 3. Update profile
curl -s -b cookies.txt -X PATCH http://localhost:4000/api/auth/me \
  -H "Content-Type: application/json" \
  -d '{"name":"Ada Byron"}'

# 4. Change password
curl -s -o /dev/null -w "%{http_code}\n" -b cookies.txt -X PATCH http://localhost:4000/api/auth/password \
  -H "Content-Type: application/json" \
  -d '{"currentPassword":"correct-horse-battery-staple","newPassword":"a-brand-new-password"}'

# 5. Sign out
curl -s -o /dev/null -w "%{http_code}\n" -b cookies.txt -X POST http://localhost:4000/api/auth/logout
```

### PowerShell equivalent

```powershell
$body = @{ name = "Ada Lovelace"; email = "ada@example.com"; password = "correct-horse-battery-staple" } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://localhost:4000/api/auth/register `
  -ContentType "application/json" -Body $body -SessionVariable session

Invoke-RestMethod -Uri http://localhost:4000/api/auth/me -WebSession $session
```

---

## Frontend integration notes

- The Vite dev server proxies `/api` → `http://localhost:4000`, so the browser
  sees same-origin requests and cookies work without CORS.
- The client calls these endpoints from `frontend/src/api/auth.ts`:
  `me`, `login`, `register`, `logout`, `updateProfile`, `changePassword`.
- `updateProfile` is wired to the **Profile** dialog in the account menu.
- Document calls live in `frontend/src/api/docs.ts` and are wired into
  `DocumentsPage` (list/search/create/delete), `DocumentPage` (open/rename/
  delete), `DocumentCard` and `ShareModal` (members and roles).
- Email changes are not supported yet. There is no password-reset email flow.

## Implementation map

| Concern | File |
| --- | --- |
| Auth routes | `src/routes/auth.routes.js` |
| Auth business logic | `src/services/auth.service.js` |
| JWT sign/verify | `src/auth/jwt.js` |
| Refresh tokens + HMAC | `src/auth/tokens.js` |
| Cookies | `src/auth/cookies.js` |
| `requireAuth` + silent renewal | `src/auth/middleware.js` |
| Document routes | `src/routes/docs.routes.js` |
| Document business logic + roles | `src/services/docs.service.js` |
| Pending invitations | `src/services/invites.service.js` |
| Invitation email | `src/mail/mailer.js` |
| Document serializers | `src/serializers/document.js` |
| Validation schemas | `src/validators/auth.schemas.js`, `src/validators/docs.schemas.js` |
| Models | `src/models/User.js`, `Session.js`, `Document.js`, `DocumentMember.js`, `DocumentInvite.js`, `DocumentUpdate.js`, `DocumentSnapshot.js` |
| WebSocket upgrade + auth | `src/realtime/server.js` |
| In-memory docs + broadcast | `src/realtime/docManager.js` |
| Sync / awareness frames | `src/realtime/protocol.js` |
| Update log + snapshots | `src/realtime/persistence.js` |
| Tests | `tests/auth.test.js`, `tests/docs.test.js`, `tests/realtime.test.js` |
