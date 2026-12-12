# Quill Backend — Documentation Index

These documents describe the **Quill** collaborative-editor backend
(`backend/`) based on the current source tree. The documents describe
implemented behavior and label recommendations or inferences separately.

Start with **`BACKEND_DOCUMENTATION.md`** and follow the links forward.

---

## Reading order

| # | File | What it answers | Read it for |
| --- | --- | --- | --- |
| 1 | [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) | *What is this system?* | Overview, technology stack and why each piece is used, source layout, full endpoint index, authentication, end-to-end workflows, business logic, persistence, security, configuration, deployment, performance, testing, limitations, and a verification appendix. **Start here.** |
| 2 | [`ARCHITECTURE.md`](./ARCHITECTURE.md) | *How is it structured and how does a request flow?* | Layered module map, REST request lifecycle, authentication architecture, realtime upgrade and frame handling, persistence pipeline, export architecture, error flow, startup/shutdown, concurrency model, deployment topology. |
| 3 | [`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md) | *How is data stored?* | Why MongoDB, entity-relationship overview, all eight collections with every field and index, relationship summary, query patterns, realtime data lifecycle, search, schema-level risks, and alternatives considered. |
| 4 | [`API_REFERENCE.md`](./API_REFERENCE.md) | *What does one endpoint do?* | Conventions, cookies, error envelope, shared shapes, then every REST operation and the WebSocket endpoint with auth, body, validation, response, errors, and cURL/Postman examples. Use as a lookup while integrating. |
| 5 | [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) | *Why is it built this way?* | Technology rationale with named market alternatives and trade-offs, plus 14 narrated engineering challenges and their solutions, and the future scope. Read to review or contest a decision. |

---

## Quick answers

| Question | Go to |
| --- | --- |
| How do I run it locally? | [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) §16.1 |
| What environment variables exist? | [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) §15 |
| What are all the endpoints? | [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) §7.1, or [`API_REFERENCE.md`](./API_REFERENCE.md) §2 |
| How does login / refresh / logout work? | [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) §8, or [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) §4 |
| How do two browsers stay in sync? | [`ARCHITECTURE.md`](./ARCHITECTURE.md) §6, or [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) §9.2 |
| How is document content persisted? | [`ARCHITECTURE.md`](./ARCHITECTURE.md) §7, or [`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md) §8 |
| Why Yjs and not ShareDB/Automerge/Liveblocks? | [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) §5.1 |
| Why MongoDB and not PostgreSQL? | [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) §3.1, or [`DATABASE_DESIGN.md`](./DATABASE_DESIGN.md) §11 |
| Why Argon2 and not bcrypt/scrypt? | [`TECHNICAL_DECISIONS.md`](./TECHNICAL_DECISIONS.md) §4.1 |
| What error codes can the API return? | [`API_REFERENCE.md`](./API_REFERENCE.md) §10 |
| What is deliberately **not** built? | [`BACKEND_DOCUMENTATION.md`](./BACKEND_DOCUMENTATION.md) §1.1 and §19 |

---

## Other files in this folder

| File | What it is |
| --- | --- |
| `API.md` | Earlier human-readable API reference kept for continuity. Prefer `API_REFERENCE.md` for anything current — it is verified against the source and the tests. |
| `openapi.yaml` | Machine-readable OpenAPI 3.1 specification covering all 25 REST operations (the WebSocket endpoint is not expressible in OpenAPI and is documented in `API_REFERENCE.md` §9). |

Project-level documents outside this folder: `backend/README.md` (setup and
contract notes — note it is partially stale in places, see
`BACKEND_DOCUMENTATION.md` §23.6), and the root `README.md`, `FEATURES.md`,
`PLAN.md`.

---

## Conventions in these documents

- **Implemented vs recommended:** statements about current behaviour are
  verified against `backend/src` and `backend/tests`. Suggestions are labelled
  *Recommended* and are not current code.
- **`[Inferred]`:** marks a conclusion that is reasonable but not proven by the
  repository.
- **No secrets:** only variable *names* and *defaults* from `.env.example` are
  reproduced. No live value from `.env` appears anywhere.
- **Mermaid:** diagrams render on GitHub, GitLab, VS Code preview, and most
  Markdown viewers. 20 diagrams are spread across these files.
