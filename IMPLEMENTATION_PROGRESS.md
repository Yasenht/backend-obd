# Implementation Progress — AI Vehicle Assistant (Backend)

Requirement-by-requirement status for this repository (the Backend). The app-side tracking lives in the app repository (`IMPLEMENTATION_PROGRESS.md` Part 2 there).

**Sources:** `BR` = `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md` (section), `EG` = `AI_VEHICLE_ASSISTANT_EXECUTION_GUIDELINES.md`, `IM` = `AI_VEHICLE_ASSISTANT_IMPLEMENTATION.md`.
**Statuses:** Pending · In Progress · Implemented · Tested · Requires Backend Implementation · Requires Integration Testing · Blocked.
**Tests:** `U` = `tests/assistant-unit.test.ts`, `I` = `tests/assistant-integration.test.ts` (step name in quotes). "Tested" means an automated test passed on 2026-12-03 with a scripted model and real MongoDB; nothing here has been run against the real app or the real Gemini model.

File shorthands: `ctl` = `controllers/health-assistant.ts`, `acc` = `helpers/assistant-access.ts`, `val` = `helpers/assistant-validators.ts`, `exc` = `helpers/assistant-exchange.ts`, `ctx` = `helpers/assistant-context.ts`, `ret` = `helpers/assistant-retrieval.ts`, `out` = `helpers/assistant-output.ts`, `cnv` = `helpers/assistant-conversation.ts`, `sug` = `helpers/assistant-suggestions.ts`, `cfg` = `helpers/assistant-config.ts`, `mdl` = `jobs/assistant-model.service.ts`, `run` = `jobs/assistant-runner.service.ts`, `db` = `models/assistant.ts`.

## 1. Endpoints (BR §4, §7)

| ID | Requirement | Source | Status | Files | Security considerations | Testing | Evidence | Dependencies / limitations |
|---|---|---|---|---|---|---|---|---|
| A1 | Create conversation, idempotent by key | BR §7 A1 | Tested | ctl, acc, val, db | Ownership, quota 50/day, `runIdempotent` | I "A1 creates…" | Replay ⇒ same id; other body ⇒ 409 | Title defaults to the first question when omitted |
| A2 | List + search conversations | BR §7 A2 | Tested | ctl | Owner scope; escaped regex, `q` ≤100 | I "A2/A3/A6…" | totalCount, search hit/miss, 400 paging | Search cost grows with history (SR F-10) |
| A3 | Get conversation | BR §7 A3 | Tested | ctl | Foreign ⇒ 404 | I "A2/A3/A6…", "cross-vehicle…" | — | — |
| A4 | Rename | BR §7 A4 | Tested | ctl, val | Title cleaned, 1–120 | I "A4 rename…" | Newline collapsed; empty ⇒ 422 | — |
| A5 | Delete (cancels running request) | BR §7 A5 | Tested | ctl | Content purged; tombstone 7 days | I "A4 … A5 delete" | Repeat ⇒ 200; messages/feedback/requests gone | — |
| A6 | Message history, newest first | BR §7 A6 | Tested | ctl, cnv | Owner scope; hidden/superseded excluded | I "A2/A3/A6…", "A9…" | Order assistant→user per turn | — |
| A7 | Send message (JSON, 200/202) | BR §7 A7 | Tested | ctl, exc, run | Validation, quotas, idempotency, busy lock | I "A7 answers…", "A7 replay…", "one running request…" | 202 + Retry-After; replay without duplicates | Waits 45 s before 202 |
| A8 | Send message (SSE) | BR §7 A8, §8 | Tested | ctl, exc, run | Same as A7; disconnect ≠ cancel | I "A8 streams…", "A8: a client disconnect…" | Event order, seq, prefix | Run on another instance ⇒ 202 JSON |
| A9 | Regenerate (JSON) | BR §7 A9 | Tested | ctl, exc, run | Assistant message of this conversation only | I "A9 regenerates…" | New id; old superseded; user message ⇒ 404 | — |
| A10 | Regenerate (SSE) | BR §7 A10 | Tested | ctl, exc | As A9 | I "A9 regenerates…" (stream part) | Ends with `done` | — |
| A11 | Feedback, latest wins | BR §7 A11, §15 | Tested | ctl | Comment untrusted, never sent to the model | I "A11 feedback…" | One row; 422 invalid; 404 user message | No analytics pipeline exists yet |
| A12 | Suggested questions | BR §7 A12, §14 | Tested | ctl, sug, ctx | Cached by vehicle + data version | U "suggestions…", I "A15 sources and A12…" | 3–8 items; no foreign codes | Rule-based (no model call) — design decision |
| A13 | Request status | BR §7 A13 | Tested | ctl, run | Owner scope | I "one running request…", "a request lost…" | Stage, error, assistant message | — |
| A14 | Cancel request | BR §7 A14 | Tested | ctl, run | Cross-instance via DB flag | I "one running request…" | `cancelled`; idempotent | — |
| A15 | Message sources (optional) | BR §7 A15 | Tested | ctl | Owner scope | I "A15 sources…" | Paging | — |

## 2. Authentication, authorisation and isolation (BR §3, EG §4)

| ID | Requirement | Source | Status | Files | Security considerations | Testing | Evidence | Dependencies / limitations |
|---|---|---|---|---|---|---|---|---|
| R-AUTH-1 | Authenticated user required | BR §3 | Implemented (configurable) | `helpers/auth.ts` `optionalAuth`, cfg | Bad token always 401 | I "ASSISTANT_REQUIRE_AUTH…", "ownership…" | 401 with and without switch | **Requires app login**; default off (SR F-02) |
| R-AUTH-2 | Vehicle ownership ⇒ 403 | BR §3 | Tested | acc | Checked before any lookup | I "ownership…" | anon/other 403, owner 200 | Unowned vehicles stay reachable (as rest of API) |
| R-AUTH-3 | Foreign conversation ⇒ 404 | BR §3 | Tested | ctl, acc | Vehicle + owner filter | I "cross-vehicle…", "conversation isolation…" | 9 routes ⇒ 404 | — |
| R-AUTH-4 | Foreign message/request ⇒ 404 | BR §3 | Tested | ctl | Same | I "cross-vehicle…", "switching vehicles…" | — | — |
| R-AUTH-5 | Body vehicleId = path ⇒ 409 | BR §3 | Tested | `assertSameVehicle` (reused) | — | I "validation…", "A7 validation…" | — | — |
| R-AUTH-6 | Foreign context ids dropped + limitation | BR §3, §19.4 | Tested | ret, ctx | Generic limitation, no existence leak | I "A7 answers…", "prompt isolation…" | scan-b-1 absent | — |
| R-AUTH-7 | Everything keyed by vehicle (+ user) | BR §3 | Tested | ctx, acc, db | Versioned cache keyed by vehicle | I "switching vehicles…", "conversation isolation…" | — | — |
| R-AUTH-8 | Gemini key server-only | BR §3, §11 | Tested | mdl | Errors mapped to codes | I "provider unavailable…" | No internals in body | — |

## 3. Conventions, streaming, errors, limits (BR §2, §8, §17, §18)

| ID | Requirement | Source | Status | Files | Security considerations | Testing | Evidence | Dependencies / limitations |
|---|---|---|---|---|---|---|---|---|
| C-1 | Envelope `{status,data}` / errors with `requestId` | BR §2 | Tested | ctl `guarded` | No stack/messages of internal errors | I (all steps) | `requestId` asserted | — |
| C-2 | 404 + `NOT_FOUND` for missing resources | BR §2 | Tested | ctl, acc | — | I "validation…" | Unknown vehicle ⇒ NOT_FOUND | — |
| C-3 | Pagination limit 1–500 / offset | BR §2 | Tested | `readPage` (reused) | — | I "A2/A3/A6…" | limit=0 ⇒ 400 | — |
| S-1 | SSE framing, events, `requestId` in each | BR §8.2–8.3 | Tested | exc, run | — | I "A8 streams…" | — | — |
| S-2 | Deltas = prefix of final content | BR §8.4 | Tested | run, mdl | — | U "content is extracted…", I "A8 streams…" | — | Not after a repair attempt (documented) |
| S-3 | Heartbeat ≤15 s | BR §8.3 | Implemented | exc, cfg | — | Configured in tests (150 ms); not asserted | — | — |
| S-4 | Recovery via A7 / no second generation | BR §8.5 | Tested | exc | — | I "A8 streams…" (replay), "A8: a client disconnect…" | — | — |
| S-5 | Disconnect ≠ cancel | BR §8.6 | Tested | exc, run | — | I "A8: a client disconnect…" | — | — |
| S-6 | No buffering, long requests | BR §8.7 | Requires Integration Testing | ctl (`X-Accel-Buffering: no`) | — | — | — | Render configuration |
| E-1 | Error codes and HTTP mapping | BR §17 | Tested | ctl, exc, run, cfg | Arabic default messages | I failure steps | 409/413/422/429/502/503 | — |
| L-1 | Quotas + 429 Retry-After | BR §18.1 | Tested | acc | — | I "rate limits…" | — | Read quota per Store (map store is per instance) |
| L-2 | One running request per conversation | BR §18.1 | Tested | exc | — | I "one running request…" | 409 CONVERSATION_BUSY | — |
| L-3 | Idempotency semantics, ≥7 days | BR §18.3 | Tested | exc, db, `runIdempotent` | — | I A1/A7/A8/A11 replays | — | Idempotency keys (A1/A11) keep the shared TTL (30 days since the odometer synchronization change) |

## 4. Context, Gemini, output (BR §9–§16)

| ID | Requirement | Source | Status | Files | Security considerations | Testing | Evidence | Dependencies / limitations |
|---|---|---|---|---|---|---|---|---|
| X-1 | Retrieve sources 1–13 + notifications | BR §9.1 | Implemented | ret, ctx | vehicleKey-scoped, projected | I "A7 answers…", "performance…" | Profile, sessions, DTCs, freeze frames, maintenance, plan, sensors, live, baseline, score, trips, analyses, notifications, reports | Freeze frames by session only |
| X-2 | Explicit refs first, question-driven, screen hint | BR §9.2 | Tested | ctx | — | U "questions are classified…", "sensor selection…" | — | Keyword classifier (ar/en) |
| X-3 | Missing data ≠ healthy | BR §9.2.4 | Tested | ctx, out | — | I "missing history…" | — | — |
| X-4 | Data age / dataAsOf | BR §9.2.5, §12.5 | Tested | ctx, out | — | U "sources and components…" | Old-scan limitation ≥30 days | — |
| X-5 | Stale live data not current | BR §9.2.6, §16 | Tested | ret, run | — | I "regenerating with an outdated…" | `isLive=false` | — |
| X-6 | Local records: server copy wins, not persisted, labelled, 64 KB | BR §9.3 | Implemented | ctx, val | Untrusted, bounded | U "local record over 64 KB", "local summaries are bounded" | — | Server-copy preference not covered by an integration test |
| T-1 | Multi-turn: summary + last turns | BR §10 | Implemented | cnv, run | Earlier turns are untrusted data | U "rolling summary…" | — | — |
| T-2 | Rolling summarisation | BR §10 | Implemented | cnv | User statements marked user-reported | U "rolling summary…" | — | Deterministic (decision) |
| T-3 | Versioned vehicle summary cache | BR §10 | Implemented | ctx | Keyed by vehicle | Exercised by I | — | — |
| T-4 | Duplicate prevention | BR §10 | Tested | ctx | — | U "duplicates are removed…" | — | — |
| T-5 | Token budget ≤12 k, explicit never trimmed | BR §10 | Tested | ctx | — | U "token budget…", I "performance…" | ~1.5 k tokens for large history | Estimate = chars/3 |
| T-6 | Token usage logged, no personal data | BR §10, §19.2 | Implemented | run | No text in logs | Code review | `assistant.request` log line | — |
| G-1 | Gemini server-side, configurable model | BR §11 | Implemented | mdl, cfg | — | — | — | **Requires Integration Testing** with a real key |
| G-2 | JSON schema output; Backend builds sources/components | BR §11, §12.7 | Tested | out, mdl | — | U output tests | — | — |
| G-3 | Prompt structure with delimited untrusted data | BR §11, §19.3 | Tested | mdl | `<`/`>` escaped | U "untrusted text cannot close…", I "prompt isolation…" | — | — |
| G-4 | Low temperature, bounded output | BR §11 | Implemented | cfg, mdl | — | — | 0.3 / 2048 tokens | 2048 rather than ~1.5 k (Arabic + JSON overhead), configurable |
| G-5 | Streaming from Gemini | BR §11 | Requires Integration Testing | mdl | — | Scripted stream only | — | Real chunking unverified |
| G-6 | Retry once; one repair; error codes | BR §11 | Tested | run | — | I "malformed…", "repair…", "provider unavailable…" | — | — |
| O-1 | Evidence-backed facts; invented citations removed | BR §12.1 | Tested | out | — | U, I | — | Markdown body not claim-checked (SR F-05) |
| O-2 | Eight information kinds | BR §12.2 | Tested | out | — | U | — | — |
| O-3 | Honest sufficiency | BR §12.3 | Tested | out | — | U "sufficiency…", I "missing history…" | — | — |
| O-4 | Safety: no guarantees, inspection advice | BR §12.4 | Tested | out, mdl | — | U "safety codes…" | — | — |
| O-5 | Live vs historical cards | BR §12.6 | Tested | ret, out | — | U, I | — | — |
| O-6 | Markdown subset, no HTML | BR §12.8 | Tested | cfg, out | Tags/scripts stripped | U "HTML, script links…" | — | — |
| AC-1 | Action allowlist + parameter rules, ≤4 | BR §13 | Tested | out | No CLEAR_DTC/ECU | U actions tests, I "A7 answers…" | — | — |
| F-1 | Feedback storage, latest wins | BR §15 | Tested | ctl, db | Untrusted comment | I "A11…" | — | Analytics/redaction pipeline not present |
| LD-1 | Live data only with its message; not stored as history | BR §16 | Implemented | exc, ret | Stored on the user message only | I "A7 answers…" | — | — |

## 5. Security, privacy, retention (BR §19, EG §4)

| ID | Requirement | Source | Status | Files | Security considerations | Testing | Evidence | Dependencies / limitations |
|---|---|---|---|---|---|---|---|---|
| P-1 | HTTPS / HSTS | BR §19.1 | Requires Integration Testing | — | — | — | — | TLS terminates at the host |
| P-2 | Encryption at rest | BR §19.1 | Requires Integration Testing | — | — | — | — | Database storage encryption to confirm (SR F-06) |
| P-3 | Vehicle deletion removes assistant data | BR §19.1 | Tested | `models/health-extended.ts`, db | — | I "deleting a vehicle…" | — | — |
| P-4 | No full VIN / PII to Gemini | BR §19.2 | Tested | ret, cfg | VIN masked | I "prompt isolation…" | — | — |
| P-5 | Logs without text; retention | BR §19.2 | Implemented | run, db | TTL on requests; input cleared | Code review | — | — |
| P-6 | Injection rules 1–6 | BR §19.3 | Tested (structural) | mdl, out, ctx | — | U, I | — | **Requires Integration Testing** with the real model |
| P-7 | Anomaly monitoring (long inputs, repeated injection phrases) | BR §19.3.5 | In Progress | acc (rate limits, length limits) | — | — | — | No anomaly detector; limits only |

## 6. Execution-guideline items (EG §5–§7)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| EG-1 | No deletion of existing functionality; no duplication | Implemented | Only additive changes; shared helpers reused (IM §25) |
| EG-2 | Request size limits, timeouts, cancellation | Tested | §3 above |
| EG-3 | Pagination | Tested | A2, A6, A15 |
| EG-4 | Controlled retries, no infinite loops | Tested | Provider retry once, one repair, app-bounded retries |
| EG-5 | Resource cleanup / no leaked runs | Tested | I "no run is left behind" |
| EG-6 | Race conditions on vehicle switch | Tested | I "switching vehicles…" |
| EG-7 | Performance with large history | Tested (local) | I "performance…"; no load test |
| EG-8 | Documentation set | Implemented | This file, `SECURITY_REVIEW.md`, `TEST_REPORT.md`, `CHANGELOG.md`, updated BR §23 and IM Part 2 |

## 7. Open items

1. App login, then `ASSISTANT_REQUIRE_AUTH=1` (R-AUTH-1).
2. Real Gemini key in staging (G-1, G-5, P-6).
3. App ↔ Backend end-to-end run (all A-rows ⇒ "Actual Backend integration").
4. Hosting checks (S-6, P-1, P-2).
5. Anomaly monitoring (P-7).
