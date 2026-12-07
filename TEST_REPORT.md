# Test Report — Vehicle Catalog Specs (Backend)

**Date:** 2026-12-07 · **Runtime:** Deno 2.9.4, MongoDB (local `mongod`, throwaway instance per run). **No model call is involved:** C4 is verified on the prompt input.

## C1. Commands and results

| Check | Command | Result |
|---|---|---|
| Type check | `deno check serve.ts tests/*.ts tests/fixtures/*.ts` | Pass |
| Lint | `deno lint` (whole project) | Pass |
| Format | `deno fmt --check <files of this change>` | Pass |
| Tests | the same command as M1 plus `tests/vehicle-catalog.test.ts` | **80 passed, 0 failed** (61 integration steps) |

| File | Kind | Count | Result |
|---|---|---|---|
| `tests/vehicle-catalog.test.ts` | New unit | 8 | 8 passed |
| `tests/vehicle-catalog.test.ts` | New integration (real HTTP + MongoDB) | 1 test, 11 steps | Passed |
| Previous files | Regression | 71 (50 steps) | All passed |

`tests/app.test.ts` was not run: it drops the local `epic-api` database (SECURITY_REVIEW F-08).

## C2. Coverage

| Area | Verified |
|---|---|
| Validator | The §7.1 example round-trips unchanged; trimming, control-character stripping, one-decimal rounding; `null`, `""` and `[]` treated as unknown; every field's invalid value reported; numeric bounds; 24 h future limit; offset normalised to UTC; non-object `specs` |
| C1 | Store 200 (`applied: true`); idempotent repeat; full replace removes absent fields; older `updatedAt` ⇒ 200 `applied: false` with the stored specs kept; `{}` clears. Errors: unknown keys named in `messages[]`, bad enum ⇒ 400, `updatedAt` > 24 h ahead ⇒ 400, missing or `null` specs ⇒ 400, invalid JSON ⇒ 400, > 4 KB ⇒ 413, unknown vehicle (ObjectId or `veh_*`) ⇒ `404 VEHICLE_NOT_FOUND`, owned vehicle hidden from anonymous callers exactly as `GET` |
| C2 | `GET /vehicles/{id}/` by `_id` and by public id, and `GET /vehicles/search/`, return the specs straight after the `PUT`; a vehicle without specs omits the field |
| C3 | Registration with `specs` stores them and ignores unknown keys; an invalid enum ⇒ 400 and no vehicle created; registration without `specs` is unchanged; a VIN without a valid check digit is accepted |
| C4 | Assistant facts (`vehicle:<veh_*>` and `vehicle:<_id>`), the vehicle block (absent fields `"unknown"`, no VIN) and the analysis prompt input carry the specs; with no specs stored, the analysis prompt gets `specs: null`; a specs edit changes the assistant's vehicle data version |

## C3. Unverified

| Item | Why |
|---|---|
| Model behaviour with specs (does it really say "unknown"?) | No real Gemini call; only the prompt input and the instruction were checked |
| App ↔ Backend end to end (outbox `vehicleSpecs`) | The Flutter app was not run against this backend |
| C5/C6 catalog service and VIN proxy | Optional (P3) and not built |

---

# Test Report — Vehicle and Live-Data Monitoring (Backend)

**Date:** 2026-12-07 · **Runtime:** Deno 2.9.4, MongoDB (local `mongod`, throwaway instance per run) · **Model:** scripted provider injected with `setSensorReferenceProvider`. **No real Gemini call was made.**

## M1. Commands and results

| Check | Command | Result |
|---|---|---|
| Type check | `deno check serve.ts tests/*.ts tests/fixtures/*.ts` | Pass (0 errors) |
| Lint | `deno lint` (whole project) | Pass (no findings) |
| Format (new/changed files) | `deno fmt --check <files of this change>` | Pass |
| Tests | `ENV_TYPE=test deno test --unstable-raw-imports -A tests/health-backend-api.test.ts tests/obd-parser.test.ts tests/frontend-integration.test.ts tests/assistant-unit.test.ts tests/assistant-integration.test.ts tests/vehicle-monitoring-unit.test.ts tests/vehicle-monitoring-integration.test.ts`, with `FRONTEND_TEST_DATABASE_URL` pointing at a throwaway `mongod` | **71 passed, 0 failed** (50 integration steps) |

`tests/app.test.ts` was again not run: it drops the local `epic-api` database (SECURITY_REVIEW F-08).

| File | Kind | Count | Result |
|---|---|---|---|
| `tests/vehicle-monitoring-unit.test.ts` | New unit | 19 | 19 passed |
| `tests/vehicle-monitoring-integration.test.ts` | New integration (real HTTP + MongoDB) | 1 test, 20 steps | Passed |
| Previous files (assistant, health API, parser, frontend) | Regression | 51 (30 steps) | All passed |

## M2. Coverage

| Area | Verified |
|---|---|
| VM1 | `AUTO 03/07/0A` accepted; `AUTO 04` and UDS `14…` ⇒ `422 NOT_READ_ONLY`; invalid `details.modes` ⇒ 400; DTC lifecycle updated; `id`/`vehicleId`/`vin` echoed; third automatic session in a minute ⇒ 429 |
| VM2–VM5 | Create 201, replay 200 unchanged, same id on another vehicle 201, repeated dedupe key allowed. Legacy global index dropped on an existing database. Idempotency-Key required and checked; `INVALID_ORIGIN`, `VEHICLE_ID_MISMATCH`, `FUTURE_TIMESTAMP`, unknown type 400, 16 KB ⇒ 413, unknown vehicle 404. Bulk update: forward-only, earliest timestamp wins, unknown ids skipped, 0 or 201 items ⇒ 400. Single update: 404 for an unknown id. `since` includes state changes; `limit`; `INVALID_SINCE` |
| VM6–VM9 | `null` before the first save; last-writer-wins; `reminderMinutes`; vehicle mismatch; `THRESHOLD_RANGE`, `THRESHOLD_ORDER`; `null` reset |
| VM10–VM12 | Upload, replay without a new version, signed download without a token (exact bytes, `Cache-Control`), tampered signature or other vehicle ⇒ 403, replace ⇒ old URL 404 and old bytes kept with a TTL, metadata stripped, restore ⇒ `source: default` and URL 404, repeated DELETE. Errors: `HASH_MISMATCH`, `UNSUPPORTED_MEDIA_TYPE` (magic bytes and non-multipart), `IMAGE_DIMENSIONS`, `IMAGE_DECODE_FAILED`, `IMAGE_TOO_LARGE`, missing key |
| LM1–LM2 | Upsert through confirmed → escalated → persistent → recovered; recovered → escalated ⇒ `STATUS_REGRESSION` with the stored copy kept; `ID_MISMATCH`; vehicle mismatch; unknown type 422; `FUTURE_TIMESTAMP`; ordering and the `status`, `since` and `limit` filters; other vehicles empty |
| LM3 | No key ⇒ `data: null`; model output validated (fuel keys, inverted and unsupported ranges dropped); request carries the profile only (no VIN); second call reuses the stored result without a model call; VM8 returns `aiSuggested`; provider failure ⇒ `503 AI_UNAVAILABLE` + `Retry-After`; 6th call in a day ⇒ 429 |
| Assistant #14 | Own vehicle only, open episodes first, labelled as aggregates |
| Auth | Owned vehicle: anonymous 403, other user 403, owner 200 with `account` stored; invalid token 401 |
| H7 | Vehicle deletion removes notifications, anomalies, images and thresholds |

## M3. Unverified

| Item | Why |
|---|---|
| Real Gemini suggestions (quality, schema adherence) | No API key used |
| Full pixel decode of uploaded JPEGs | No decoder dependency is installed (installing `jpeg-js` was not permitted in this session). The structural check rejects malformed, truncated and unsupported files, but not corrupt entropy data inside a well-formed scan |
| App ↔ Backend end to end | The Flutter app was not run against this Backend |
| HTTPS image URLs in production | Needs `PUBLIC_BASE_URL` (or `X-Forwarded-Proto`) on Render; locally URLs are `http:` |
| Rate limits across several instances | `STORE_TYPE=map` is per process; use Redis in production for shared limits |

---

# Test Report — AI Vehicle Assistant (Backend)

**Date:** 2026-12-03 · **Runtime:** Deno 2.9.4, MongoDB (local `mongod`, throwaway instance per run) · **Model:** scripted provider injected with `setAssistantModelProvider` — **no real Gemini call was made**.

## 1. Commands and results

| Check | Command | Result |
|---|---|---|
| Type check | `deno check serve.ts tests/*.ts` | Pass (0 errors) |
| Lint | `deno lint` (whole project) | Pass (no findings) |
| Format (new/changed files) | `deno fmt --check <assistant files> helpers/auth.ts helpers/health-score.ts models/health-extended.ts` | Pass. `deno fmt --check` on the whole project already reported 41 unformatted files before this work; they were left untouched |
| Dependency audit | `npm audit --omit=dev` | 1 high, pre-existing: `ws@8.22.0` via `@google/genai` (SECURITY_REVIEW F-03) |
| Tests | `ENV_TYPE=test deno test --unstable-raw-imports -A tests/health-backend-api.test.ts tests/obd-parser.test.ts tests/frontend-integration.test.ts tests/assistant-unit.test.ts tests/assistant-integration.test.ts` with `FRONTEND_TEST_DATABASE_URL` pointing at a throwaway `mongod` | **51 passed, 0 failed** (30 integration steps) |

### 1.1 Test files

| File | Kind | Count | Result |
|---|---|---|---|
| `tests/health-backend-api.test.ts` | Existing unit (regression) | 20 | 20 passed |
| `tests/obd-parser.test.ts` | Existing unit (regression) | 2 | 2 passed |
| `tests/frontend-integration.test.ts` | Existing integration, real DB (regression) | 1 | Passed |
| `tests/assistant-unit.test.ts` | New unit | 27 | 27 passed |
| `tests/assistant-integration.test.ts` | New integration/API contract, real HTTP + MongoDB | 1 test, 30 steps | Passed |

**Not run:** `tests/app.test.ts`. It drops the database it connects to, and with the empty URL in `env/.test.env` that is `mongodb://localhost:27017/epic-api`, where a local MongoDB is running on this machine. Running it would have deleted that local database (SECURITY_REVIEW F-08). Before this work the same 22 pre-existing unit tests also passed (baseline run).

## 2. Coverage by required test type

| Type (execution guidelines §7) | Where | Status |
|---|---|---|
| Unit | `assistant-unit.test.ts` | Pass |
| Integration | `assistant-integration.test.ts` (real server over HTTP, real MongoDB) | Pass |
| API contract | Envelope, status codes, error codes, `requestId`, paging, SSE framing — integration steps A1–A15 | Pass |
| Authentication | Invalid token 401; `ASSISTANT_REQUIRE_AUTH` | Pass |
| Authorisation / vehicle ownership | Owned vehicle: anonymous 403, other user 403, owner 200 | Pass |
| Conversation isolation | 9 routes from another vehicle ⇒ 404; user vs anonymous visibility | Pass |
| Cross-vehicle leakage | Foreign session dropped from context/sources/prompt; vehicle switch mid-generation | Pass |
| Cross-user leakage | Signed-in user's conversation invisible to anonymous and to another user | Pass |
| Prompt-injection resistance | Structural: escaped data blocks, injected maintenance note, break-out attempts in question and turns | Pass (structure only; model behaviour untested) |
| Input validation | Lengths, language, references, local record 413, live data, ids, titles, feedback | Pass |
| AI response validation | Citations, removed unsupported sections, allowlisted actions, HTML/VIN, foreign vehicle id, malformed JSON, out-of-range values, sufficiency, safety | Pass |
| Rate limiting | Messages per vehicle and reads per minute ⇒ 429 + `Retry-After` | Pass |
| Streaming | Event order, `seq` 1..n, deltas are a prefix of the final content, heartbeat config, replay without second generation, mid-stream error event | Pass |
| Request cancellation | A14 while running, repeated cancel, replay of a cancelled id, client disconnect ≠ cancel | Pass |
| Error handling | 502/503 mapping, retry once, repair attempt, stale request after restart, generic 500 | Pass |
| Performance | Context for 5,000 readings + 150 scans: built in about 12–18 ms (local), ~1,500 estimated tokens, bounded windows | Pass (local machine; not a load test) |
| Regression | Existing unit and frontend integration tests | Pass |

## 3. Scenarios required by the guidelines

| Scenario | Step | Result |
|---|---|---|
| A user accesses another user's vehicle | "ownership: an owned vehicle is 403…" | Pass |
| A user accesses another vehicle's conversation | "cross-vehicle access … 404 NOT_FOUND" | Pass |
| Unauthorised diagnostic record ids | `scan-b-1` referenced from vehicle A: dropped, generic limitation | Pass |
| Switching vehicles while generating | "switching vehicles while an answer is generated…" | Pass |
| Malformed / unexpected model output | "malformed model output…", "repair…" | Pass |
| Unsupported / unauthorised actions | `CLEAR_DTC`, ECU command, foreign session ⇒ dropped | Pass |
| Instructions in messages or records | Injected maintenance note and break-out strings stay data | Pass (structural) |
| Backend services unavailable | Provider unavailable ⇒ retry once ⇒ 503; lost run ⇒ failed + retryable | Pass |
| Same request submitted several times | A1/A7/A8/A11 replays; concurrent identical request joins (202) | Pass |
| Incomplete history | Vehicle without scans: `insufficient`, "no sessions stored", no invented fact | Pass |
| Live data outdated or disconnected | `liveData.available=false` ⇒ limitation; regenerate with a 10-minute-old snapshot ⇒ `isLive=false` + limitation | Pass |

## 4. Defects found and fixed during testing

| Defect | Fix |
|---|---|
| Route factories are called without the controller as `this` (TypeError on A7–A10) | Claim functions moved to module scope |
| A user message and its answer could share a millisecond, so thread order was unstable | Order by turn, then role |
| First requests after start-up could run before unique indexes existed (duplicate conversation on A1 replay) | Assistant awaits its indexes once per process (SECURITY_REVIEW F-04) |
| A deleted conversation's run on another instance would not stop | Missing request record is treated as cancellation |

## 5. Unverified functionality

| Item | Why | Next step |
|---|---|---|
| Real Gemini answers, schema adherence, chunking | No API key used in tests | Staging run with a real key |
| Model's behaviour against prompt injection | Requires the real model | Injection evaluation set in staging |
| App ↔ Backend end to end | The Flutter app was not run against this Backend | Run the app, record results here under "Actual Backend integration" |
| Hosting behaviour (SSE buffering, request duration, TLS/HSTS) | Infrastructure not available here | Check on Render |
| Load / concurrency at scale | Only single-machine functional timing was measured | Load test in staging |
| H6 identity migration of assistant data | Covered by code path (`ExtendedVehicleModels`), not by a dedicated test | Add a migration test |

## 6. Actual Backend integration

Not performed yet.
