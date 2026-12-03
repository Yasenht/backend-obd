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
