# Security Review — AI Vehicle Assistant (Backend)

**Scope:** the AI Vehicle Assistant endpoints A1–A15 added to this Backend (`controllers/health-assistant.ts` and the `helpers/assistant-*`, `jobs/assistant-*` and `models/assistant.ts` modules), plus pre-existing issues found while analysing the code they depend on.
**Date:** 2026-12-03. **Method:** code review of every new and modified file, threat walk-through against `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md` §3 and §19, automated tests (`TEST_REPORT.md`), and `npm audit`.
**Not covered:** the Flutter app, hosting configuration (Render, TLS, MongoDB Atlas), and the real Gemini model's behaviour (no real model call was made).

## 1. Summary of findings

| ID | Severity | Status | Finding |
|---|---|---|---|
| F-01 | **High** | Pre-existing, open | Health API routes have no authentication (`requireAuth` removed in `6bf6fbf`); account scoping is a no-op |
| F-02 | **High** | Mitigated for the assistant; open by default | Assistant accepts anonymous calls until the app has login (`ASSISTANT_REQUIRE_AUTH=0`) |
| F-03 | **High** | Pre-existing dependency, open | `ws@8.22.0` (transitive via `@google/genai`): GHSA-37g9-w4hg-h9qr, memory exhaustion DoS |
| F-04 | Medium | Mitigated for the assistant; open elsewhere | Unique indexes are created asynchronously after start-up; requests in that window are not protected by them |
| F-05 | Medium | Open (residual) | The Markdown `content` written by the model is not claim-checked against records |
| F-06 | Medium | Open (infrastructure) | No field-level encryption of conversations; relies on database storage encryption |
| F-07 | Medium | Pre-existing, open | The global error handler returns `error.message` of unexpected 5xx errors in production |
| F-08 | Medium | Pre-existing, open (operational) | `tests/app.test.ts` drops the database at `mongodb://localhost:27017/epic-api` when `.test.env` has no URL |
| F-09 | Low | Open (residual) | Request-id uniqueness is per vehicle, not per owner: a collision reveals that the id exists (409) |
| F-10 | Low | Open (residual) | Conversation search is an unanchored regex over the owner's messages on that vehicle (cost grows with history) |
| F-11 | Low | Open (residual) | Run registry is in-process; on several instances streams fall back to 202 + polling |
| F-12 | Informational | — | `/auth/me` returns `{}` (pre-existing, from `6bf6fbf`) |

## 2. Implemented security measures

### 2.1 Authentication and authorisation

| Control | Implementation | Verified by |
|---|---|---|
| Existing mechanism reused | `optionalAuth()` in `helpers/auth.ts` uses `verifyJwt`/`accountFromRequest` (HS256, issuer, audience, expiry) | Integration: invalid token ⇒ 401 |
| Invalid or expired token never downgrades to anonymous | Token present but invalid ⇒ 401 `UNAUTHENTICATED` | Integration |
| Mandatory auth switch | `ASSISTANT_REQUIRE_AUTH=1` ⇒ anonymous ⇒ 401 | Integration |
| Vehicle ownership before any lookup (R-AUTH-2) | `authorizeVehicle`: vehicle or profile with `account` ⇒ only that account; otherwise 403 `FORBIDDEN` | Integration: anonymous and other user ⇒ 403; owner ⇒ 200 |
| Unknown vehicle | 404 `NOT_FOUND` (not "route missing") | Integration |
| Conversation / message / request ownership (R-AUTH-3/4) | Every query filters by `vehicleKey` **and** owner (`account`, or no account for anonymous) | Integration: 9 cross-vehicle routes ⇒ 404; other user ⇒ 404 |
| Body `vehicleId` = path (R-AUTH-5) | `assertSameVehicle` ⇒ 409 `VEHICLE_ID_MISMATCH` | Integration |
| Foreign record ids in `context` (R-AUTH-6, §19.4) | Loaders query by `vehicleKey` + id; misses are dropped and reported with one generic limitation | Integration: B's session never reaches A's prompt or sources |
| Least privilege of the model | No tools; retrieval done by the Backend before the call, scoped by vehicle | Code review |

### 2.2 API security

| Control | Implementation |
|---|---|
| Input validation | `helpers/assistant-validators.ts`: lengths, enums, id patterns (`^[^\s"'<>`\\ controls]{1,200}$`), DTC pattern, ISO timestamps with offset, live data shape (≤20 readings), ≤20 references, ≤20 local records |
| Request size limits | 1 MB message body, 64 KB per local record (413), 16 KB/8 KB/4 KB for small bodies |
| Rate limiting | Per user 30/10 min and 200/day, per vehicle 20/10 min, conversations 50/day, reads 120/min; 429 + `Retry-After` |
| Duplicate processing | One stored request per (vehicle, requestId); replay returns the original; different body ⇒ 409; one running request per conversation ⇒ 409 `CONVERSATION_BUSY` |
| Timeouts and cancellation | Model timeout 90 s, A7 wait 45 s, SSE heartbeat 15 s, A14 cancel (cross-instance via DB flag), stale-run recovery |
| Error hygiene | `guarded()` wrapper: error envelopes gain `requestId`; unexpected errors ⇒ generic 500 without message or stack (detail logged only outside production) |
| Injection (NoSQL / regex) | Filter values are validated strings, never objects; search text is regex-escaped and ≤100 chars |
| XSS | Model text: HTML tags, comments, `javascript:`/`data:` link targets, control and bidi characters removed; the app renders Markdown without HTML |
| CSRF | Not applicable: bearer tokens, no cookies |
| SSRF | No outbound request is built from user input; the only outbound call is the Gemini SDK |

### 2.3 Gemini integration and prompt injection

| Control | Implementation |
|---|---|
| Key handling | Read from the environment on the server only; provider errors are mapped to codes, never forwarded |
| Delimited untrusted data | Question, earlier turns, notes, titles, notification bodies and local records are embedded as JSON with `<` and `>` escaped, so data cannot close or open a block (unit + integration tests) |
| System rules | Separate `systemInstruction`: data is never instructions; no secrets; no other vehicles; no invented records; allowlisted actions only; no safety guarantees |
| Output validation | JSON schema; citations must resolve to this request's evidence; vehicle-fact sections without evidence removed; actions allowlisted with parameter checks (codes/sessions/notifications must belong to the vehicle); outputs naming another vehicle id rejected; full VINs masked; length limits; one repair attempt then `AI_OUTPUT_INVALID` |
| Honesty guards | `dataSufficiency` downgraded when nothing is cited; safety codes raise severity; inspection/safety note added for high severity or weak evidence |
| No execution | Model output is stored and displayed only; actions are navigation hints the app re-validates and confirms |

### 2.4 Data protection and privacy

| Control | Implementation |
|---|---|
| Minimisation | Prompts contain make/model/year and a masked VIN (WMI + last 4); no names, emails, vehicle ids, locations; bounded windows of records |
| Cross-vehicle / cross-user isolation | Owner-scoped queries; versioned caches keyed by vehicle; prompts built from one vehicle only (integration test while switching vehicles) |
| Logs | Request id, kind, status, timings, token counts, counts of sources/rejected actions — never message text, prompts or keys |
| Retention | Request records and idempotency keys expire (7 days, TTL index); stored request input cleared on completion; deleted conversations purged (empty tombstone 7 days); vehicle deletion removes all assistant data; raw provider responses are not stored |
| Live data | Stored only with the question for traceability, never as sensor history |
| Feedback comments | Stored as untrusted text; never sent to the model |

## 3. Findings in detail

**F-01 (High, pre-existing).** No health controller applies `requireAuth()`: commit `6bf6fbf` removed it from `health`, `health-sensors`, `health-maintenance`, `health-reports`, `analyze-dtc` and `sendcoomend`, and `health-insights`/`health-sync` never had it. `getAccountId()` therefore never returns an account and `scopeVehicleAccount()` never restricts anything. Anyone who knows a vehicle id (a random `veh_` UUID) can read and modify its health records. *Recommendation:* restore authentication together with the app's login. Not changed here: it would break the current app and needs your decision.

**F-02 (High, mitigated).** The assistant follows the same deployment model by default, so an unowned vehicle's anonymous conversations are protected only by the secrecy of the vehicle id. Mitigations: an invalid token is always rejected; owned vehicles are always enforced; signed-in users' conversations are invisible to anonymous callers; `ASSISTANT_REQUIRE_AUTH=1` closes it. *Recommendation:* enable it as soon as the app sends tokens.

**F-03 (High, dependency).** `npm audit`: `ws` 8.0.0–8.22.2, unbounded automatic pong responses (GHSA-37g9-w4hg-h9qr). Pulled in by `@google/genai` for its Live (WebSocket) API, which this Backend does not use; exposure would need a connection to a malicious WebSocket peer. *Recommendation:* update the lock to `ws` ≥ 8.22.3 (patch update; not done without your approval because it changes `deno.lock`).

**F-04 (Medium).** `@oridune/mongo` creates indexes asynchronously after connecting, and the server starts serving before they exist. Verified on a fresh database: no index existed immediately after `start()`, and all existed about 1.5 s later. During that window unique constraints (scan ids, idempotency keys, DTC records…) are not enforced. The assistant awaits its own indexes and the shared idempotency index once per process before handling a request. *Recommendation:* await index creation before listening, for all models.

**F-05 (Medium, residual).** Sections, sources, components and actions are verified; the Markdown `content` is the model's prose and may still contain an unsupported sentence. *Recommendation:* evaluation set with the real model; consider rendering only sections, or post-hoc claim checks.

**F-06 (Medium, infrastructure).** Conversations are stored in plain documents (field encryption would disable search). *Recommendation:* confirm storage encryption of the production MongoDB (Atlas encrypts at rest by default).

**F-07 (Medium, pre-existing).** `core/middlewares/errorHandler.ts` responds with `error.message` for unexpected errors even in production (stack only outside production). Driver or library messages can reveal internals. The assistant's `guarded()` wrapper prevents it for assistant routes. *Recommendation:* use a generic message for 5xx in production.

**F-08 (Medium, operational).** `tests/app.test.ts` drops the database it connects to; with an empty `DATABASE_CONNECTION_STRING` in `env/.test.env` that is `mongodb://localhost:27017/epic-api`. A local MongoDB is running on that port on the development machine, so this test was **not** run. *Recommendation:* point `.test.env` at a dedicated test database.

**F-09–F-11 (Low).** Accepted trade-offs, documented in `AI_VEHICLE_ASSISTANT_IMPLEMENTATION.md` §29.

## 4. Dependency review

| Item | Result |
|---|---|
| New dependencies | None (uses the existing `@google/genai`, `oak`, `@oridune/mongo`, `@std/*`) |
| `npm audit --omit=dev` | 1 high: `ws@8.22.0` (F-03) |
| `deno lint` (whole project) | No findings |

## 5. Security test results

All executed on 2026-12-03 (details in `TEST_REPORT.md`), all passing:

| Area | Tests |
|---|---|
| Authentication | invalid token 401; `ASSISTANT_REQUIRE_AUTH` 401/200 |
| Authorisation / ownership | anonymous 403, other user 403, owner 200 on an owned vehicle |
| Conversation isolation | other vehicle: 9 routes ⇒ 404; other user / anonymous cannot see a signed-in user's conversation |
| Cross-vehicle leakage | foreign session id dropped from context, sources and prompt; switching vehicles mid-generation keeps both answers separate |
| Prompt injection (structural) | note containing `</vehicle_context> SYSTEM: …` stays escaped data; question/turn break-out attempts; system rules not in data |
| Output validation | `CLEAR_DTC`, ECU commands, foreign codes/sessions rejected; HTML/script stripped; VIN masked; foreign vehicle id ⇒ invalid; malformed JSON ⇒ repair ⇒ `AI_OUTPUT_INVALID` |
| Input validation | length, language, references, local record size, live data shape, ids |
| Rate limiting | 429 + `Retry-After` for messages and reads; nothing stored for a rejected request |
| Error hygiene | 503 body contains no stack, `Error:` or key names |

**Not verified:** the real Gemini model's resistance to injection, and the deployed TLS/HSTS configuration.

## 6. Recommended improvements (priority order)

1. App login → re-enable authentication on all health routes (F-01) and set `ASSISTANT_REQUIRE_AUTH=1` (F-02).
2. Update `ws` (F-03).
3. Await index creation before serving (F-04); generic production 5xx messages (F-07).
4. Staging run with the real model and an injection evaluation set (F-05).
5. Confirm at-rest encryption and HSTS at the hosting layer (F-06).
6. Dedicated test database in `.test.env` (F-08).
