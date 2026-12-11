# Quill API — Authentication

Human-readable reference for the authentication layer. The machine-readable
version is [`openapi.yaml`](./openapi.yaml) (OpenAPI 3.1).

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
- Email changes are not supported yet. There is no password-reset email flow.

## Implementation map

| Concern | File |
| --- | --- |
| Routes | `src/routes/auth.routes.js` |
| Business logic | `src/services/auth.service.js` |
| JWT sign/verify | `src/auth/jwt.js` |
| Refresh tokens + HMAC | `src/auth/tokens.js` |
| Cookies | `src/auth/cookies.js` |
| `requireAuth` + silent renewal | `src/auth/middleware.js` |
| Validation schemas | `src/validators/auth.schemas.js` |
| User / Session models | `src/models/User.js`, `src/models/Session.js` |
| Tests | `tests/auth.test.js` |
