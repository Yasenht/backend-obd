# Backend changes — BACKEND_API_REQUIREMENTS.md implementation

| Item | Value |
| --- | --- |
| Date | 2026-12-01 |
| Implements | `BACKEND_API_REQUIREMENTS.md` (§4 changes H3, H8, H9, H10, H7; §5 N1–N17, O1; §7–§10) |
| Status | Uncommitted working-tree changes; not deployed |
| Verified by | `deno lint`, `deno check`, 20 new unit tests, a 40-check end-to-end smoke run against a throwaway local MongoDB (details in §7) |

All paths below are under `/api`. `{v}` is the app's health identity `vehicle:<serverId>`, URL-encoded (`vehicle%3Aveh_123`).

---

## 1. Summary

* **17 new endpoints (N1–N17), the optional O1 and the new H10** are implemented with the `{ status: true, data }` envelope, the error envelope `{ status: false, messages: [{ code, message, field }] }`, and the status codes of §2.4.
* **Scan save (H3)** now accepts `liveSnapshot` and `comprehensive` modes and the new fields (`pendingCodes`, `permanentCodes`, `firmwareVersion`, `odometerKm`, `odometerSource`, `userNotes`, `details`). `milOn`/`dtcCount` stay `null` when unknown, and a saved scan updates the DTC lifecycle.
* **DTC lifecycle (H8/H9/H10)** is rebuilt from a chronological history, so replays never double-count and an old scan uploaded late cannot corrupt the "latest" state. The new lifecycle fields are returned.
* **Health score (§7)**, **baseline (§8)**, **multi-session AI analysis (§9)** and **backend notifications (§10)** run server-side.
* **Idempotency (§2.6)** is implemented for every POST that creates records: keys are stored for 30 days (14 before ODOMETER_SYNCHRONIZATION_BACKEND_REQUIREMENTS.md §6.6), a replay returns the original status and data, and reusing a key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`.
* **Vehicle deletion (H7)** now also deletes every new resource.

## 2. Endpoint status after this change

| # | Method | Path | Status now | Notes |
| --- | --- | --- | --- | --- |
| H3 | POST / PUT | `/health/vehicles/{v}/scans[/{scanId}]` | **Modified** | See §3.1 |
| H8 | GET | `/health/vehicles/{v}/dtcs` | **Modified** | Lifecycle fields always present |
| H9 | POST | `/health/vehicles/{v}/dtcs/observations` | **Modified** | `states`, `ecuByCode`, `odometerKm`; idempotent per `(vehicle, scanId)` |
| H10 | POST | `/health/vehicles/{v}/dtcs/clear-events` | **New** | `201`, replay → `200` with the same event |
| H7 | DELETE | `/health/vehicles/{v}` | **Modified** | Also deletes all §5 resources |
| H11 | POST | `/health/vehicles/{v}/sensors` | **Modified** | All 33 `HealthSensorKeys` accepted; batch validated before any write |
| E2 | POST | `/analyze/dtc` | **Modified** | `[]` is no longer reported as "healthy"; see §3.4 |
| N1 | POST | `/health/vehicles/{v}/analysis/multi-session` | **New** | `200` completed/failed or `202` pending |
| N2 | GET | `/health/vehicles/{v}/analysis/{analysisId}` | **New** | `Retry-After: 5` while pending |
| N3 | GET | `/health/vehicles/{v}/analysis` | **New** | Summaries with `partial: true` |
| N4 | POST | `/health/vehicles/{v}/health-score/evaluate` | **New** | Synchronous, idempotent by `requestId` |
| N5 | GET | `/health/vehicles/{v}/health-score` | **New** | `data: null` when none |
| N6 | GET | `/health/vehicles/{v}/health-score/history` | **New** | Oldest → newest; no insufficient-data points |
| N7 | POST | `/health/vehicles/{v}/baseline/collections` | **New** | `collectionId` is never applied twice |
| N8 | GET | `/health/vehicles/{v}/baseline` | **New** | `data: null` when nothing exists |
| N9 | PUT | `/health/vehicles/{v}/maintenance-plan` | **New** | Optional `If-Match: <version>` → `412` |
| N10 | GET | `/health/vehicles/{v}/maintenance-plan` | **New** | `data: null` when none |
| N11 | POST | `/health/vehicles/{v}/odometer` | **New** | Lower reading → `warning: "ODOMETER_DECREASED"` |
| N12 | POST | `/health/vehicles/{v}/trips` | **New** | Upsert by `trip_id` |
| N13 | GET | `/health/vehicles/{v}/trips` | **New** | Newest first; payload + `received_at` |
| N14 | POST | `/health/vehicles/{v}/live-recordings` | **New** | ≤ 5 MB, ≤ 20,000 samples (`413` beyond) |
| N15 | GET | `/health/vehicles/{v}/notifications?since=` | **New** | Bare array, newest first |
| N16 | PATCH | `/health/vehicles/{v}/notifications/{id}` | **New** | `200` with the updated notification |
| N17 | PUT | `/health/vehicles/{v}/capabilities` | **New** | New version per change; history kept |
| O1 | GET | `/health/vehicles/{v}/report-data?scanIds=` | **New (optional)** | ≤ 20 ids; omitted = latest scan |

**Rules shared by every new endpoint**

* Unknown vehicle → `404` with `code: "NOT_FOUND"`. A vehicle is known when it is registered (`POST /vehicles/`) or already has a health profile. A known vehicle with no data gets `200` with `data: null` or an empty list, never `404`.
* A `vehicleId` / `vehicle_id` in the body must match the path → `409 VEHICLE_ID_MISMATCH`.
* Timestamps must carry an offset (`Z` or `±hh:mm`). Values without one → `422 TIMESTAMP_OFFSET_REQUIRED`. Values more than 5 minutes in the future → `422 FUTURE_TIMESTAMP`.
* Body size limits:

  | Endpoint | Limit |
  | --- | --- |
  | N1 | 2 MB |
  | N7 | 1 MB |
  | N12 | 512 KB |
  | N9, N17 | 256 KB |
  | N14 | 5 MB |
  | N4, N11 | 16 KB |

  A larger body → `413 PAYLOAD_TOO_LARGE`.
* Unknown enum values on write endpoints → `422 INVALID_FIELD`. Unknown extra fields are ignored.
* Nothing is written until the whole request has validated. A rejected request never creates a profile or a partial record.

## 3. Behaviour changes to existing routes

### 3.1 H3 — save scan

* `mode` accepts `liveSnapshot` and `comprehensive`. The legacy `liveData` and `other` are still accepted.
* `readOnly: true` is required for every mode except the legacy `other`. Previously it was required only for `firstConnection`, `dtcScan` and `freezeFrame`.
* A modifying raw command now returns `422` (was `400`), as the spec requires.
* `milOn` omitted or `null` is stored as `null` (was `false`). `dtcCount` omitted is stored as `null`.
* New fields are stored as described at the top of this document. `details` must be an object and ≤ 512 KB (`413 DETAILS_TOO_LARGE`).
* **Timestamps without an offset are now rejected** (`422 TIMESTAMP_OFFSET_REQUIRED`). This applies to `startedAt`, `completedAt`, `rawRecords[].recordedAt` and `sensorReadings[].recordedAt`. Dart's `toIso8601String()` on a UTC `DateTime` includes the `Z`, so app scans are unaffected **as long as the app sends UTC values**. This is the §12 item 14 risk; see §8.
* `201` on create, **`200` on update** (previously always `201`).
* The conflict code for "same id, different session" is now `SCAN_CONFLICT` (was `SCAN_ID_CONFLICT`). The status is still `409`.
* After saving, the scan's `dtcCodes` (stored), `pendingCodes` and `permanentCodes` update the DTC lifecycle. The reporting ECU comes from `details.dtcs[].ecuId`. Failed and `liveSnapshot` sessions record that codes were **not** read, so a missing code there is never treated as cleared. An explicit H9 observation for the same scan takes precedence over this derived data.

### 3.2 H8 / H9 / H10 — DTC lifecycle

* Each scan contributes one "read" (new collection `dtcRead`, unique per `(vehicle, scanId)`). DTC records are **rebuilt by replaying all reads and clear events in time order**:
  * a code absent from a read where codes were observed gets `lastNotReportedAt` and becomes inactive (`historical`);
  * a code that appears again after such an absence increments `reappearanceCount`;
  * a clear event sets `manuallyClearedAt` on every code that is **active at the time of the clear**; a code that appears afterwards gets `returnedAfterClear: true`;
  * `firstSeenOdometerKm` / `lastSeenOdometerKm` are the odometer readings at the first and last sighting (`null` if unknown);
  * `statesSeen` is every state ever reported for the code.
* The rebuild makes replays harmless and makes upload order irrelevant (this fixes findings 6 and the H9 idempotency issue in `PROJECT_ERROR_REPORT.md`).
* H9: `states` (`{code: DtcState}`), `ecuByCode` (`{code: ecuId}`) and `odometerKm` are accepted. `DtcState` now also allows `confirmed`, `intermittent` and `unknown`.
* H9 with a `scanId` that is not stored for this vehicle → **`409 SCAN_NOT_FOUND_FOR_VEHICLE`** (was `404`), as the spec requires.
* Existing data is converted automatically: the first time a vehicle's lifecycle is touched, its stored scans and observations become reads.

### 3.3 H11 — sensors

* The accepted sensor keys now match the full `HealthSensorKeys` list (33 keys). Previously `map_kpa`, `fuel_rate_lph`, `lambda` and 17 other keys were rejected.
* The whole batch is validated before anything is written, so a bad reading no longer leaves earlier readings saved (fixes finding 4).

### 3.4 E2 — `/analyze/dtc`

* `codes: []` → `status: "no_codes_submitted"`, with a title and description stating that this does not mean the vehicle is healthy (was `status: "healthy"`, "السيارة سليمة").
* When every code fails to analyse → `status: "analysis_failed"`. Partial failure → `status: "partially_analyzed"`. New fields `analyzedCount` and `failedCount`.
* `success: true`, `title`, `description` and `faults[]` keep their shape. **The app must not depend on the literal strings `healthy` / `faults_found`.**

## 4. How the server-side features work

### 4.1 Health score (§7) — `helpers/health-score.ts`

* The method is rule-based (`methodVersion: "rules-v1"`). No ML is used.
* `overallScore = clamp(100 + Σ factors[].impact, 0, 100)`, so the factors fully explain the score.

| Factor | Impact |
| --- | --- |
| Active DTC | low −6, medium −12, high −20, critical −30, scaled by state (permanent ×1.2, stored/confirmed ×1, intermittent ×0.7, pending ×0.5) |
| Severity source | Cached E2 analysis in the scan; otherwise a built-in table, and confidence is lowered |
| Code returned after a clear | −6 |
| Code reappeared | −3 each, max −9 |
| Low or high battery voltage | Penalty (device-measured) |
| Low control voltage | Penalty |
| Coolant above 105 / 112 °C | Penalty |
| Long-term fuel trim beyond ±15 % | Penalty |
| Trip overheating | Penalty |
| Trips with abnormal readings | Penalty |
| Overdue maintenance-plan item (by km and/or months) | −5 each, max −15 |
| Repair verification "worse" | −4 |
| Baseline deviation | Severity × confidence, max −20 |

* **Coverage:** weighted share of the 9 `HealthSystem`s that were actually read.
  * Systems marked `unsupported`, `notScanned` or `communicationFailed` (in `details.systems` or N17 capabilities) get `score: null`, `supported: false` and `status: "insufficient_data"`. They never count as healthy.
* **Insufficient data:** `insufficientData: true` and `overallScore: null` when there are fewer than 2 successful scans or coverage is below 0.4.
* **Status:** `good` ≥ 85, `attention` ≥ 70, `warning` ≥ 50, `critical` below that. An active critical-severity code caps the status at `warning`.
* **Drop notification:** a score drop of 5 points or more creates a `healthScoreDropped` notification (at most one per day).

### 4.2 Baseline (§8) — `helpers/baseline.ts`

* Versions are immutable, and every change writes version n+1.
* **While establishing**, healthy aggregates under baseline-eligible conditions (`idle`, `cruise`, `warmUp`, `coldStart`, `highLoad`) are merged exactly (Welford count/mean/m2). Means are never averaged.
* **Established** requires at least 3 sensor/condition entries with ≥ `minReferenceSamples` samples and ≥ `targetDays` distinct days each, and completeness ≥ 0.8.
* **Once established, new windows are compared, never merged** (no automatic normalisation of degradation).
  * A deviation is reported only when both sides exist (≥ 10 current samples) under the same condition and, when known, the same ambient band.
  * Severity comes from the z-score (or from the percentage change when the reference has no spread).
  * Medium or high deviations create a `baselineDeviation` notification.
* `faultContextAggregates` are stored with the collection but never enter the reference.
* N8 also returns `repairComparison` when a repair record splits the stored windows into before and after.

### 4.3 Multi-session analysis (§9) — `jobs/multi-session-analysis.service.ts`

**Running the model**

* N1 starts the model run and waits up to 25 s:
  * finished in time → `200` with `completed` or `failed`;
  * still running → `202 { analysisId, status }`, and the app polls N2.
* One model run per `requestId`. Replays return the same analysis; the same `requestId` with a different body → `409`.
* Rate limit: 10 new analyses per vehicle per hour (`429` with `Retry-After`).
* A run interrupted by a restart is resumed on the next N1 replay or N2 read (up to 3 attempts), then marked `failed`.

**Prompt hygiene**

* VIN, vehicle ids, vehicle names, maintenance notes and workshop names are removed before the prompt.
* `userNotes` is passed only as quoted, untrusted data.

**Output validation**

* The model returns schema-constrained JSON, which is validated server-side:
  * codes and sensor keys the request never contained are dropped;
  * confidences are clamped to 0..1;
  * `causalityConfirmed` is always `false`;
  * `confirmed` is downgraded to `likely` unless the request contains a verified repair.
* Invalid output is retried once; after that the analysis is `failed` with a user-facing `error`.

**Facts computed by the server, not the model**

* `recurringFaults` comes deterministically from the request `timeline`.
* Data-coverage limitations come from `codesObserved: false` sessions and `unavailable[]`.
* When a submitted session differs from the stored scan, the stored DTC lists are used and a `limitations` entry says so.

**Stored with each analysis:** model name and `promptVersion` (`msa-v1`).

### 4.4 Notifications (§10) — `helpers/notifications.ts`

* Only `healthScoreDropped` and `baselineDeviation` are generated.
* Each notification has a stable `id` and `dedupeKey` and a `link` to its evidence.
* Rate limit: at most 5 non-critical notifications per vehicle per 10 minutes.
* N16 read state is stored on the server, so it is shared across devices.

## 5. Files

New:

| File | Purpose |
| --- | --- |
| `models/health-extended.ts` | 13 new collections, all keyed by `vehicleKey`, with an optional `account` for future ownership checks:<br>• DTC reads<br>• clear events<br>• idempotency keys (TTL index)<br>• analyses<br>• health scores<br>• baseline collections and versions<br>• maintenance plan<br>• odometer readings<br>• trips<br>• live recordings<br>• notifications<br>• capability snapshots |
| `helpers/health-api.ts` | Body limits, strict timestamps, vehicle resolution, pagination, idempotency |
| `helpers/health-validators.ts` | Payload validation for §6.7, §6.9–§6.11, §6.13, §6.16, §6.17 |
| `helpers/dtc-lifecycle.ts` | Reads, legacy backfill, chronological replay, record shape |
| `helpers/health-score.ts` | §7 score |
| `helpers/baseline.ts` | §8 baseline |
| `helpers/notifications.ts` | §10 notifications |
| `jobs/multi-session-analysis.service.ts` | §9 AI analysis |
| `controllers/health-insights.ts` | N1–N8 |
| `controllers/health-sync.ts` | N9–N17, O1 |
| `tests/health-backend-api.test.ts` | 20 unit tests (no database, network or AI) |

Modified: `models/health.ts`, `helpers/health.ts`, `controllers/health.ts`, `controllers/health-sensors.ts`, `controllers/analyze-dtc.ts`, `controllers/.sequence.json`, `models/.sequence.json`.

## 6. Configuration

* `GEMINI_API_KEY`: already used. N1 needs it. Without it, analyses complete as `failed` with "AI analysis is not configured on the server".
* `GEMINI_ANALYSIS_MODEL` (optional, new): model for N1. Falls back to `GEMINI_MODEL`, then to `gemini-3.5-flash-lite`.
* New MongoDB indexes, including a TTL index on `idempotencyRecord.expiresAt`, are created automatically at start-up. No migration script is needed.

## 7. Verification

| Check | Result |
| --- | --- |
| `deno lint` | Passed (103 files) |
| `deno check serve.ts` + all controllers, helpers, jobs, models | Passed |
| `deno test tests/health-backend-api.test.ts tests/obd-parser.test.ts` | 22 passed, 0 failed |
| End-to-end smoke run (40 checks covering every endpoint in §2, including replays, conflicts, `404`/`409`/`412`/`422` paths and H7 cleanup) | All passed |

The smoke run used a copy of the project with its own env files and a throwaway local `mongod`, with no Gemini key. It did **not** touch the configured database, Gemini, or the deployed service. Not tested:

* a real Gemini analysis (only the "not configured → failed" path was exercised);
* concurrency under load;
* the Flutter app against these endpoints.

`deno task test` was deliberately **not** run, because `tests/app.test.ts` drops the database it connects to (`PROJECT_ERROR_REPORT.md` finding 1).

## 8. Known limitations and follow-ups

1. **Authentication and ownership are still not enforced** (§2.5, §11). This follows the earlier decision to keep all routes public: anyone who knows a `vehicleId` can read or write its data. The new collections store `account` when one is available, and the existing `scopeVehicleAccount` middleware is applied, so enforcing ownership later is a policy change, not a schema change.
2. **No multi-document transactions.** H3 saves the scan and then updates the lifecycle as separate steps. If the second step fails, the scan is saved and the lifecycle is repaired on the next write for that vehicle. Two concurrent lifecycle rebuilds for the same vehicle could briefly leave a stale result until the next write.
3. **H6 migrate** now also moves the new collections, but it still has the existing delete-on-collision behaviour (`PROJECT_ERROR_REPORT.md` finding 2), which now applies to them as well. It should be fixed before identity migration is relied on.
4. **Asynchronous analyses run in-process.** On a host that sleeps or restarts (e.g. Render free tier), a `202` analysis resumes only when N1 is replayed or N2 is read.
5. **Timestamp strictness on H3:** if any app path still sends local timestamps without `Z` (open issue §12-14), those scans are now rejected with `422 TIMESTAMP_OFFSET_REQUIRED` instead of being misread. The maintenance routes (H12/H13) were not changed.
6. **Not implemented** (optional or out of scope in the spec):
   * `recurringFault` / `maintenanceOverdue` notifications;
   * a `/sendcommand` alias;
   * cursor paging;
   * VIN encryption at rest.
