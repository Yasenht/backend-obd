# Backend API Requirements — Vehicle Diagnostics & Health App

| Item | Value |
| --- | --- |
| Document date | 2026-12-01 |
| Audience | Backend / API team |
| Source of truth | The Flutter app source in this repository (file paths are cited for every contract) |
| Supersedes | Nothing. `BACKEND_REQUIREMENTS.md` (Arabic, earlier proposal) and `updata_ui.md` (backend hand-off notes) remain useful background; where they disagree with this document on an endpoint the app actually calls, **this document reflects the code**. |

**How to read this document.** Every request/response shape below is what the app *sends* or *parses* today, taken from the Dart code. Where the app has a client but no producer of the payload yet, the section is explicitly marked **"Proposed — app does not send this yet"**. Nothing in this document claims that an endpoint is deployed; the status table says what the app knows.

---

## Table of contents

1. [Overview and scope](#1-overview-and-scope)
2. [Conventions](#2-conventions)
3. [Endpoint status table](#3-endpoint-status-table)
4. [Existing endpoints](#4-existing-endpoints)
5. [New endpoints (HealthBackendApi)](#5-new-endpoints-healthbackendapi)
6. [Shared payload schemas](#6-shared-payload-schemas)
7. [Vehicle Health Score — inputs and rules](#7-vehicle-health-score--inputs-and-rules)
8. [Baseline processing expectations](#8-baseline-processing-expectations)
9. [Multi-session AI analysis expectations](#9-multi-session-ai-analysis-expectations)
10. [Notifications from the backend](#10-notifications-from-the-backend)
11. [Security and data protection](#11-security-and-data-protection)
12. [Open issues found in the current backend docs / integration](#12-open-issues-found-in-the-current-backend-docs--integration)
13. [App-side integration status](#13-app-side-integration-status)

---

## 1. Overview and scope

The app connects to a Freematics ONE+ (firmware_v5, BLE) that talks OBD-II/UDS to the vehicle. It decodes everything locally (DTCs, freeze frames, PIDs, readiness, Mode 06) and stores a local health record. The backend stores the authoritative history per vehicle, runs analytics that need history across sessions/devices, and is the **only** component allowed to call an AI model.

### 1.1 Responsibilities

| Concern | App (Flutter) | Backend |
| --- | --- | --- |
| BLE / OBD-II / UDS communication | Yes — read-only diagnostics; DTC clear only on explicit user action | Never sends vehicle commands |
| Decoding raw responses (DTC, PIDs, freeze frame, Mode 06) | Yes | May re-validate; must not re-interpret differently without versioning |
| Local persistence + offline outbox | Yes (`SharedPreferences`, `lib/data/pending_submission_queue.dart`) | — |
| Authoritative per-vehicle history (scans, DTC lifecycle, sensors, maintenance, trips, odometer) | Sends data | Stores, de-duplicates, versions |
| Baseline creation, versioning and deviation analysis | Collects and aggregates statistics under classified operating conditions (`lib/services/baseline_collector.dart`) | Creates/approves/versions the baseline, computes deviations |
| Vehicle Health Score | Has a local, explicitly-labelled engine (`lib/services/health_analysis_engine.dart`) | Computes the server score from full history (§7) |
| Multi-session diagnostic analysis (AI) | Builds a structured, fact-only request (`lib/services/multi_session_aggregator.dart`) | Runs Gemini (or other model) server-side, returns structured JSON (§9) |
| Per-code DTC explanation (AI) | Calls `POST /api/analyze/dtc` | Runs the model server-side |
| Notifications that need history (score drop, baseline deviation) | Displays them (`NotificationCenter.ingestBackend`) | Generates them (§10) |

### 1.2 AI policy (mandatory)

* The app **never** calls Gemini or any AI provider directly and **never** holds AI API keys. All AI calls happen on the backend with server-side credentials.
* AI output reaching the app must be **structured JSON only** (no Markdown/HTML), evidence-based, with explicit uncertainty (§9).
* AI output is never presented as a vehicle measurement. The app keeps raw ECU facts and AI interpretations separate.

### 1.3 Out of scope for this document

Server implementation, database schema, prompt engineering details, model selection, deployment. The app needs only the HTTP contract described here.

---

## 2. Conventions

### 2.1 Base URL and configuration

| Client (file) | Base / URL | Configurable? |
| --- | --- | --- |
| `HealthBackendApi` (`lib/services/health_backend_api.dart`) — new capabilities | `--dart-define=HEALTH_API_BASE_URL`, default `https://backend-obd.onrender.com/api` | Yes (same define as below) |
| `RemoteHealthRecordRepository` (`lib/data/remote_health_repository.dart`) — scans, DTCs, sensors, maintenance, profile | same define and default | Yes |
| `HttpVehicleManagementApi` (`lib/services/vehicle_management_api.dart`) | `https://backend-obd.onrender.com/api` | Constructor only (hard-coded default) |
| `DtcAnalysisService` (`lib/services/dtc_analysis_service.dart`) | `https://backend-obd.onrender.com/api/analyze/dtc` | Constructor only |
| `ObdAnalysisApi` (`lib/obd_analysis_api.dart`) | `https://backend-obd.onrender.com/api/sendcoomend` | No (hard-coded) |

All paths in this document are relative to `/api` unless shown as absolute.

### 2.2 Transport and headers

* HTTPS only. UTF-8 JSON bodies.
* Request headers sent by `HealthBackendApi`:

| Header | When | Value |
| --- | --- | --- |
| `Accept` | always | `application/json` |
| `Content-Type` | requests with a body | `application/json; charset=utf-8` |
| `Authorization` | when a token is configured (none today) | `Bearer <token>` |
| `Idempotency-Key` | POST requests that carry a natural id (see §2.6) | opaque string ≤ 200 chars (ASCII; may contain `:`, `@`, `-`, `.`) |

`RemoteHealthRecordRepository` sends `Content-Type`, `Accept` and optional `Authorization`; for `PATCH .../analysis` it also sends `If-Match`. The vehicle, DTC-analysis and generic-analysis clients send only `Content-Type` and `Accept`.

### 2.3 Response envelope

**Success (required for every new endpoint):**

```json
{ "status": true, "data": { }, "metrics": { "handledInMs": 4 } }
```

* `status` must be the JSON boolean `true` (not the string `"success"`).
* The `data` key must be present. `"data": null` is allowed and means "nothing exists yet" for GET endpoints that say so (e.g. no score computed yet). It is **not** allowed to substitute placeholder data.
* `metrics` and other extra keys are ignored.
* `204 No Content` with an empty body is accepted only where stated (PATCH notification).

**Error:**

```json
{
  "status": false,
  "messages": [ { "code": "INVALID_FIELD", "message": "duration_s must be >= 0", "field": "duration_s" } ],
  "requestId": "req_01J8Z3K4"
}
```

* `messages[].message` is shown to the user (Arabic preferred; English acceptable). `messages[].code` is exposed to the app as `HealthApiException.code` (the first non-empty one). `msg`, top-level `message` and `error` are accepted as fallbacks.
* **Never return 2xx with `status: false`.** The new client treats it as a rejection (`validation`), the older health repository treats it as an error, and the vehicle client treats it as an error — but it makes retries and idempotency ambiguous.

### 2.4 Status codes and how the app reacts

`HealthBackendApi` maps every failure to `HealthApiException.kind` (`HealthApiErrorKind`):

| HTTP | Kind | App behaviour |
| --- | --- | --- |
| 2xx with valid envelope | — | success |
| 2xx without `status: true` / without `data` / non-JSON | `invalidResponse` | not retried in-request; outbox retries with backoff |
| 2xx with `status: false` | `validation` | not retried; outbox moves item to "failed" |
| 400, 409, 412, 413, 422, other 4xx | `validation` | not retried; outbox moves item to "failed" (user can retry/discard) |
| 401, 403 | `unauthorized` | not retried in-request; outbox keeps item with backoff |
| **404, 405, 501** | `endpointUnavailable` | not retried; UI shows "this server feature is not available yet"; outbox keeps the item and retries every **24 h** (never dropped) |
| 408 | `timeout` | retried (if retry-safe) |
| 429 | `server` (retryable) | retried (if retry-safe), honours `Retry-After` (seconds) |
| 5xx (except 501) | `server` (retryable) | retried (if retry-safe), honours `Retry-After` |
| network failure | `network` | retried (if retry-safe); outbox pauses the pass |
| client timeout | `timeout` | retried (if retry-safe); outbox pauses the pass |

**Important for 404:** because the app treats 404 as "route not deployed", existing routes must **not** use 404 for "no data yet". Use `200` with `data: null` (or an empty list / an explicit `insufficient_data` status as specified per endpoint). For a genuinely unknown resource id on an existing route (e.g. unknown `analysisId`), return 404 **with** the error envelope and `messages[0].code = "NOT_FOUND"`; the app then shows the server message (`HealthApiException.isResourceNotFound`).

### 2.5 Authentication

* **Today: none.** No endpoint verifies a token or ownership (confirmed by `updata_ui.md`: "These endpoints are currently public"). The app has no login flow; `HealthBackendApi` and `RemoteHealthRecordRepository` can send a static `Bearer` token if one is injected.
* **Required for production:** `Authorization: Bearer <JWT>` on every endpoint in this document (including the existing ones), short-lived access tokens (15–30 min) with refresh, per-account ownership checks on every `vehicleId`, and `401` (missing/expired token) vs `403` (not the owner). Until this exists, remote health data must not be presented to users as private storage. Auth endpoints (`/auth/register|login|refresh|logout`) are proposed in `BACKEND_REQUIREMENTS.md §5.1` and are not called by the app.

### 2.6 Idempotency

* `POST` endpoints that create records accept `Idempotency-Key`. The key sent by the app:

| Endpoint | Key |
| --- | --- |
| `POST .../analysis/multi-session` | `requestId` (also in the body) |
| `POST .../health-score/evaluate` | `requestId` (also in the body) |
| `POST .../baseline/collections` | `collectionId` (body), format `<vehicleId>@<windowStartedAt ISO-8601>` |
| `POST .../trips` | `trip_id` (body), format `trip-<base36 ms>-<suffix>` |
| `POST .../odometer` | `odo-<8 hex>` = FNV-1a of `vehicleId|recordedAt|km|source` (stable per reading) |
| `POST .../live-recordings` | `recordingId` (or `id`) from the body, only if present |

* Semantics required: same key + same vehicle + same body ⇒ return the **original** result (same status code and `data`), without creating a duplicate. Same key + different body ⇒ `409` with `code: "IDEMPOTENCY_KEY_REUSED"`. Keep keys for at least 7 days (the outbox may retry after 24 h, and up to several days while an endpoint is not deployed).
* The natural id in the body (`trip_id`, `collectionId`, …) must additionally be a unique key per vehicle in storage, so a replay after key expiry is still an upsert, not a duplicate.
* `PUT` endpoints are full-document replacements and must be idempotent by definition.

### 2.7 App retry behaviour (what the server will observe)

* Per request (`HealthBackendApi`): up to `maxRetries = 2` extra attempts (3 total) with delays **1 s, 2 s** (exponential, `1s × 2^n`), only for: `GET`, `PUT`, `DELETE`, `PATCH .../notifications/{id}`, and `POST` carrying an `Idempotency-Key`; and only on network error, client timeout, `408`, `429`, `5xx` (except 501). A `Retry-After` header in seconds is honoured when larger than the backoff, capped at 30 s.
* Timeouts: 30 s per attempt; **120 s** for `POST .../analysis/multi-session` and `POST .../health-score/evaluate`.
* Concurrent identical requests (same method + URL + idempotency key, or same body) share one HTTP call.
* Offline outbox (`PendingSubmissionQueue`): FIFO; transient failures back off `30 s × 2^(attempts-1)` capped at **6 h**; `endpointUnavailable` → retry after **24 h**; `validation` → moved to a user-visible "failed" list (user may retry or discard). Max 300 items; the oldest non-failed items are trimmed only with a visible warning.

### 2.8 Pagination

* Query: `limit` (1–500, app default 20) and `offset` (≥ 0, default 0).
* Response `data` (preferred): `{ "results": [ ... ], "totalCount": 123 }`. The app also accepts `items` or `records` instead of `results`, a bare array as `data`, and `total_count`/`total` for the count. Non-object items are ignored.
* Ordering must be documented per endpoint (newest first unless stated). Offset paging is acceptable; cursor paging (`cursor` + `nextCursor`) may be added later without breaking the app if `results` is kept.

### 2.9 Timestamps

* All timestamps are ISO-8601 strings in **UTC with `Z`**, e.g. `2026-11-30T09:14:02.000Z`. The app sends UTC for all new payloads (`toUtc().toIso8601String()`).
* Exception to watch: `DiagnosticScanSession.toJson()` and `MaintenanceRecord.toJson()` serialise with `toIso8601String()` without forcing UTC; app-generated values are UTC in practice, but the backend must parse offsets and must **not** assume local time for a value without `Z` — reject it with `422` (`code: "TIMESTAMP_OFFSET_REQUIRED"`) rather than guessing. (Open issue §12.)
* Reject timestamps more than 5 minutes in the future (`422`).

### 2.10 Vehicle identity in paths

* `{vehicleId}` is the app's health identity **`vehicle:<serverId>`**, where `<serverId>` is the `_id`/`id` returned by `POST /api/vehicles/` (e.g. `veh_123`). It is URL-encoded as **one** path segment: `vehicle%3Aveh_123`.
* `HealthBackendApi` refuses any other prefix locally (`vin:…`, `profile:…`, `adapter:…` are local-only identities). `RemoteHealthRecordRepository` may still send those prefixes if it is injected as the active repository (see `migrate`).
* Any `vehicleId` / `vehicle_id` inside a body must equal the decoded path value (the app validates this before sending; the server must too → `409 VEHICLE_ID_MISMATCH`).
* Other ids (`scanId`, `analysisId`, notification id, maintenance record id) are URL-encoded separate segments.

### 2.11 Null and unknown values

* Missing / `null` means **unknown**. The backend must never replace it with `0`, `false`, an epoch date or a default. Example: `milOn: null` must stay `null` (the current backend defaults an omitted `milOn` to `false` — open issue §12).
* Unknown extra fields must be ignored (forward compatibility); the app does the same.
* Enumerations are case-sensitive camelCase as listed; the app's parsers for server responses additionally accept snake_case keys and string-encoded numbers.

---

## 3. Endpoint status table

Legend — **Status**: *Existing & Working* = implemented by the backend per hand-off notes (`updata_ui.md`, `FRONTEND_API_REVIEW.md`) and parsed by the app; deployment on Render is **not verified** from this repository. *Requires Modification* = route exists but must accept/return more. *New* = must be built. *Optional* = nice to have / not required by current flows. **Called today** = whether the shipping composition (`lib/main.dart` → `AppController` defaults) issues the request.

| # | Method | Path (under `/api`) | Status | App client | Called today | Priority |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | POST | `/sendcoomend` | Existing & Working | `ObdAnalysisApi.analyzeCommand` | Yes | — |
| E2 | POST | `/analyze/dtc` | Existing & Working | `DtcAnalysisService.analyzeCodes` | Yes | — |
| E3 | POST | `/vehicles/` | Existing & Working | `HttpVehicleManagementApi.registerVehicle` | Yes | — |
| E4 | GET | `/vehicles/search/` | Existing & Working | `HttpVehicleManagementApi.searchVehicles` | Yes | — |
| E5 | GET | `/vehicles/{id}/` | Existing & Working | `HttpVehicleManagementApi.getVehicle` | No (client exists, not wired) | — |
| E6 | POST | `/vehicles/{id}/telemetry/` | Existing & Working | `HttpVehicleManagementApi.storeTelemetry` | No (client exists, not wired) | — |
| E7 | GET | `/vehicles/{id}/telemetry/` | Existing & Working | `HttpVehicleManagementApi.getTelemetry` | No (client exists, not wired) | — |
| H1 | GET | `/health/vehicles/{v}/scans?limit&offset` | Existing & Working | `RemoteHealthRecordRepository.getScanPage` / `getScans` | Yes (history screens) | — |
| H2 | GET | `/health/vehicles/{v}/scans/{scanId}` | Existing & Working | `getScanData` | Yes | — |
| H3 | POST | `/health/vehicles/{v}/scans` | **Requires Modification** | `saveScanConfirmed` / `saveScan` | Yes (`saveLatestHealthScanToServer`) | P0 |
| H4 | PATCH | `/health/vehicles/{v}/scans/{scanId}/analysis` | Existing & Working | `updateScanAnalysis` | Yes (history detail) | — |
| H5 | GET / PUT | `/health/vehicles/{v}/profile` | Existing & Working | `getProfile` / `saveProfile` | No (only if remote repo is injected) | — |
| H6 | POST | `/health/vehicles/{v}/migrate` | Existing & Working | `migrate` | No (only if remote repo is injected) | — |
| H7 | DELETE | `/health/vehicles/{v}` | Existing & Working | `deleteVehicleData` | No (only if remote repo is injected) | — |
| H8 | GET | `/health/vehicles/{v}/dtcs` | **Requires Modification** | `getDtcRecords` | No (only if remote repo is injected) | P1 |
| H9 | POST | `/health/vehicles/{v}/dtcs/observations` | **Requires Modification** | `recordDtcObservation` | No (only if remote repo is injected) | P1 |
| H10 | POST | `/health/vehicles/{v}/dtcs/clear-events` | **New** | `recordManualClear` | No (only if remote repo is injected; the call exists in `AppController` after a user-initiated clear) | P1 |
| H11 | GET / POST | `/health/vehicles/{v}/sensors` | Existing & Working | `getReadings` / `addReadings` | No (only if remote repo is injected) | — |
| H12 | GET | `/health/vehicles/{v}/maintenance` | Existing & Working | `getMaintenance` | No (only if remote repo is injected) | — |
| H13 | PUT / DELETE | `/health/vehicles/{v}/maintenance/{recordId}` | Existing & Working | `saveMaintenance` / `deleteMaintenance` | No (only if remote repo is injected) | — |
| H14 | GET | `/health/vehicles/profiles` | Optional (existence unverified) | `listProfiles` | No (never called) | P3 |
| N1 | POST | `/health/vehicles/{v}/analysis/multi-session` | **New** | `HealthBackendApi.submitMultiSessionAnalysis` | Yes — user submits selected sessions (`AppController.submitMultiSessionAnalysis`) | P1 |
| N2 | GET | `/health/vehicles/{v}/analysis/{analysisId}` | **New** | `getAnalysis` | Yes — polling while N1 returns pending (backoff 3→20 s, max 3 min) | P1 |
| N3 | GET | `/health/vehicles/{v}/analysis` | **New** | `listAnalyses` | No | P2 |
| N4 | POST | `/health/vehicles/{v}/health-score/evaluate` | **New** | `evaluateHealthScore` | Yes — after a scan is confirmed saved (H3) | P1 |
| N5 | GET | `/health/vehicles/{v}/health-score` | **New** | `getHealthScore` | Yes — on vehicle selection and after N4 | P1 |
| N6 | GET | `/health/vehicles/{v}/health-score/history` | **New** | `getHealthScoreHistory` | Yes — with N5 | P2 |
| N7 | POST | `/health/vehicles/{v}/baseline/collections` | **New** | `submitBaselineCollection` | Yes — user taps "submit collection" in the baseline screen | P1 |
| N8 | GET | `/health/vehicles/{v}/baseline` | **New** | `getBaseline` | Yes — baseline screen refresh | P1 |
| N9 | PUT | `/health/vehicles/{v}/maintenance-plan` | **New** | `putMaintenancePlan` | Yes — via outbox, 5 s after plan/odometer changes (id `maintenancePlan:<v>`, latest wins) | P2 |
| N10 | GET | `/health/vehicles/{v}/maintenance-plan` | **New** | `getMaintenancePlan` | No | P2 |
| N11 | POST | `/health/vehicles/{v}/odometer` | **New** | `submitOdometer` | Yes — via outbox when PID A6 is read (scan or live) | P2 |
| N12 | POST | `/health/vehicles/{v}/trips` | **New** | `submitTrip` | Yes — via outbox for complete and partial trips (insufficient trips are not sent) | P2 |
| N13 | GET | `/health/vehicles/{v}/trips` | **New** | `listTrips` | No | P3 |
| N14 | POST | `/health/vehicles/{v}/live-recordings` | **New** | `submitLiveRecording` | Yes — via outbox when the user stops a live recording | P3 |
| N15 | GET | `/health/vehicles/{v}/notifications` | **New** | `getNotifications` | Yes — on vehicle selection and after a comprehensive scan (`since` = last sync) | P1 |
| N16 | PATCH | `/health/vehicles/{v}/notifications/{id}` | **New** | `markNotificationRead` | No | P2 |
| N17 | PUT | `/health/vehicles/{v}/capabilities` | **New** | `putCapabilities` | Yes — via outbox after each successful comprehensive scan (id `capabilities:<v>`) | P2 |
| O1 | GET | `/health/vehicles/{v}/report-data?scanIds=` | Optional | `getReportData` | No | P3 |
| A1 | POST | `/auth/*` | Optional now, **required for production** | none | No | P0 before public launch |

Priorities: **P0** blocks a feature the app already uses; **P1** unlocks an implemented client/controller hook; **P2** completes sync of an existing local feature; **P3** later.

---

## 4. Existing endpoints

Standard errors referenced below ("**std errors**"): `400/422` validation (error envelope), `401/403` (when auth exists), `404 NOT_FOUND` for unknown vehicle/record, `429`, `5xx` — all with the error envelope of §2.3.

### E1. Generic OBD command analysis — `POST /api/sendcoomend`

| Item | Value |
| --- | --- |
| Description | AI explanation of one OBD command/response pair (Home "smart analysis" card). Spelling `sendcoomend` is intentional and must be kept. |
| Auth | None today; Bearer required for production |
| Headers | `Content-Type`, `Accept` |
| Client | `lib/obd_analysis_api.dart` (absolute URL, 30 s timeout, no retry) |
| Caller | `AppController.executeCommand` → `_runApiAnalysis` (fire-and-forget). Skipped for `03`, `DTCS?`, `DTC?`, `AT…`, empty or error responses. |
| Idempotency / pagination | none |

Request schema:

| Field | Type | Req. | Validation |
| --- | --- | --- | --- |
| `command` | string | yes | Uppercased, trimmed OBD command, e.g. `010C` |
| `response` | string | yes | Normalised raw response (`ObdParser.toRawObdResponse`), e.g. `41 0C 1A F8` |

Response (required by the client): `status: true`, `data` object, `data.success != false`, `data.analysis` object. Only `data.analysis` is used (free-form object rendered as key/value text).

```json
// request
{ "command": "010C", "response": "41 0C 1A F8" }
// response 200
{ "status": true, "data": { "success": true, "analysis": { "pid": "0C", "meaning": "Engine RPM", "value": "1726 rpm" } } }
```

Status codes: 200; std errors. Retry: none (app shows the error on the card).

### E2. DTC explanation — `POST /api/analyze/dtc`

| Item | Value |
| --- | --- |
| Description | AI explanation for a list of decoded DTCs. Does not store anything and receives no vehicle context. |
| Auth | None today; Bearer required for production |
| Client | `lib/services/dtc_analysis_service.dart` (90 s timeout, no retry; `completeCodes` splits into batches of 100) |
| Callers | `AppController` DTC/freeze-frame flows and report generation; `FaultDetailsScreen`; `VehicleDiagnosticHistoryScreen` (analysis is then attached with H4) |

Request:

| Field | Type | Req. | Validation |
| --- | --- | --- | --- |
| `codes` | string[] | yes | 0–100 unique, uppercase, trimmed. The app may send `[]`; the server must not present an empty list as "vehicle healthy". |

Response — accepted either directly or wrapped in `data` (`lib/models/dtc_analysis.dart`):

| Field | Type | Req. | Notes |
| --- | --- | --- | --- |
| `success` | bool | yes | Must be `true` or the client throws |
| `status` | string | yes | e.g. `faults_found`, `healthy` |
| `title`, `description` | string | yes | |
| `totalFaults` | int | no | defaults to `faults.length` |
| `codes` | string[] | no | |
| `faults[]` | object[] | yes | Per fault: `code` (req.), `success` (bool, default true), `error`, `category`, `type`, `nameEn`, `title`, `description`, `system`, `meaning`, `severity`, `severityPercentage` (number), `severityExplanation`, `possibleCauses[]`, `possibleSymptoms[]`, `diagnosticSteps[]`, `solutions[]`, `status`, `confidence` (number) |

A fault that could not be analysed must be `{ "code": "P1234", "success": false, "error": "..." }` without failing the whole batch.

```json
{ "status": true, "data": { "success": true, "status": "faults_found", "title": "...", "description": "...", "totalFaults": 1, "codes": ["P0171"],
  "faults": [ { "code": "P0171", "success": true, "title": "System too lean (Bank 1)", "severity": "medium", "severityPercentage": 55, "possibleCauses": ["Vacuum leak"], "confidence": 0.8 } ] } }
```

The full result is cached by the app inside the scan session (`DiagnosticScanSession.dtcAnalysis`) and only `title`/`severity` per code are forwarded to multi-session analysis.

### E3. Register vehicle — `POST /api/vehicles/`

Client: `HttpVehicleManagementApi.registerVehicle` (30 s, no retry). Response must be `{status: true, data: <Vehicle>}`.

| Field | Type | Req. | Validation |
| --- | --- | --- | --- |
| `vin` | string | yes | 17 chars `^[A-HJ-NPR-Z0-9]{17}$`, uppercase (validated by the app too) |
| `vehicle_name` | string | yes | non-empty, trimmed |
| `make`, `model` | string | no | trimmed |
| `year` | int | no | |

Vehicle object (response): `_id` (or `id`), `vin`, `vehicle_name` (or `vehicleName`), `createdAt`, `updatedAt`, `make`, `model`, `year`. Status: `201` created; `409` duplicate VIN (app surfaces `isConflict`); `400` validation. Idempotency: the VIN is the natural key (unique per account).

### E4. Search vehicles — `GET /api/vehicles/search/`

Query: `offset` (≥0), `limit` (1–100), `includeTotalCount` (`true|false`), and at least one of `search`, `vin` (normalised), `vehicle_name`. Response `data`: `{ "results": [Vehicle], "totalCount": 3 }` (the app reads `totalCount`, not `count`). Must be scoped to the caller's account once auth exists.

### E5. Get vehicle — `GET /api/vehicles/{id}/`

Response `data`: either a Vehicle, or `{ "vehicle": Vehicle, "latestTelemetry": Telemetry|null }` (`latest_telemetry`/`telemetry` also accepted). Not called by the app today.

### E6/E7. Telemetry — `POST|GET /api/vehicles/{id}/telemetry/`

POST body: `{ "speed": number (finite), "batteryVoltage": number (finite), "recordedAt": ISO-8601 UTC (optional) }` → `data`: Telemetry `{ _id|id, vehicle (id or object), speed, batteryVoltage|battery_voltage, recordedAt, createdAt, updatedAt }`.
GET query: `offset`, `limit` (1–100), `includeTotalCount`, optional `sort` → `data: { results: [Telemetry], totalCount }`.
Not wired in the app (live data uses BLE directly; history uses the health routes). Note `{id}` here is the raw server id (`veh_123`), **not** `vehicle:veh_123`.

### Health record routes (`RemoteHealthRecordRepository`)

Client behaviour (`lib/data/remote_health_repository.dart`): base URL from `HEALTH_API_BASE_URL`; paths `/health/vehicles/{encoded vehicleId}/…`; 30 s timeout; **no retry**; any non-2xx → `HealthRepositoryException(statusCode)`; a 2xx with `status: false` → error; "strict" calls additionally require `status: true` + `data`. Lists accept a bare array or `results|items|records`.

#### H1. List scans — `GET /health/vehicles/{v}/scans`

* Query: `limit` (default 100, max 500), `offset` (default 0). Optional server filters `mode`, `from`, `to`.
* Response `data`: `{ "results": [DiagnosticScanSession + "updatedAt"], "count": n, "totalCount": N }`, newest first (completion time, start time, id). The history screens use the strict variant and reject non-object items.
* A vehicle with a profile but no scans → `200` with empty `results` (not 404).

#### H2. Get scan — `GET /health/vehicles/{v}/scans/{scanId}`

* Response `data`: the stored scan (all fields of §6.1 plus `updatedAt`, optional `vehicleSnapshot`, `sensorReadings`). `404` when absent — the app treats this as "not on server yet" and then POSTs (H3). The app verifies `data.id`, `data.vehicleId` and `data.vin` match.

#### H3. Save scan — `POST /health/vehicles/{v}/scans` — **Requires Modification**

* Description: save one read-only diagnostic session. The app calls it from `AppController.saveLatestHealthScanToServer` via `saveScanConfirmed` (body = `DiagnosticScanSession.toJson()` + `vehicleSnapshot` + `sensorReadings`) and, when the remote repository is the active health repository, via `saveScan` (body = `DiagnosticScanSession.toJson()` only).
* Headers: `Content-Type`, `Accept`, optional `Authorization`. No idempotency header today; **`id` is the idempotency/upsert key** (unique per `(vehicleId, id)`; repeated POST with the same id must update, not duplicate).
* Request body: §6.1 `DiagnosticScanSession` plus:

| Field | Type | Req. | Validation |
| --- | --- | --- | --- |
| `vehicleSnapshot` | object | no | `{ vin, vehicle_name, make?, model?, year? }` — VIN must match the registered vehicle (`409 VIN_MISMATCH`) |
| `sensorReadings` | object[] | no | `{ key: string, value: number, unit: string, recordedAt: ISO-8601 }` |

* **Required modifications:**
  1. Accept `mode` values the app produces: `firstConnection`, `dtcScan`, `freezeFrame`, **`liveSnapshot`**, `manual`, **`comprehensive`**. (The current backend allows `firstConnection|dtcScan|freezeFrame|liveData|manual|other` per `updata_ui.md`, so `liveSnapshot` and `comprehensive` sessions are rejected today.) Read-only must be enforced for every diagnostic mode.
  2. Accept and store the new fields: `pendingCodes` (string[]), `permanentCodes` (string[]), `firmwareVersion` (string), `odometerKm` (number ≥ 0), `odometerSource` (`ecu|manual|estimated`), `userNotes` (string ≤ 2000), `details` (object = §6.2 `ComprehensiveScanResult`, ≤ 512 KB serialised).
  3. Keep `milOn: null` and `dtcCount: null` as null (do not default to `false`/`0`).
  4. Return `201` (or `200` on update) with `data` = the stored record including `id`, `vehicleId`, `vin` exactly as sent (the app rejects the confirmation otherwise) and `updatedAt`.
  5. Also update the DTC lifecycle (H8/H9) from `dtcCodes`/`pendingCodes`/`permanentCodes` in the same transaction, or document that the client must call H9.
* Status codes: `201`/`200`; `400` invalid; `409 VIN_MISMATCH | VEHICLE_ID_MISMATCH | SCAN_CONFLICT`; `413` body too large; `422` future timestamp / non-read-only raw command; std errors.
* Retry: none in the current client. The outbox kind `scan` is available for later wiring (§13).

```json
{
  "id": "scan-1764583200000000",
  "vehicleId": "vehicle:veh_123",
  "mode": "comprehensive",
  "startedAt": "2026-12-01T08:00:00.000Z",
  "completedAt": "2026-12-01T08:01:10.000Z",
  "status": "partial",
  "readOnly": true,
  "protocol": "ISO 15765-4 CAN 11/500",
  "adapterName": "Freematics ONE+",
  "vin": "1HGCM82633A004352",
  "modules": [],
  "rawRecords": [ { "id": "raw-1", "command": "03", "rawResponse": "43 01 71", "decodedSummary": "P0171", "ecu": "7E8", "protocol": "", "recordedAt": "2026-12-01T08:00:05.000Z", "source": "ecu", "quality": "good", "error": null } ],
  "dtcCodes": ["P0171"],
  "freezeFrameCodes": ["P0171"],
  "milOn": true,
  "dtcCount": 1,
  "readinessIncomplete": ["catalyst"],
  "unavailable": [ { "feature": "abs", "reason": "No response from module", "source": "application" } ],
  "dtcAnalysis": null,
  "dataCoverage": 0.8,
  "notes": "Read-only session",
  "pendingCodes": ["P0300"],
  "permanentCodes": [],
  "firmwareVersion": "telelogger 5.1.0",
  "odometerKm": 120500,
  "odometerSource": "ecu",
  "details": { "completeness": "partial", "dtcs": [ { "code": "P0171", "state": "stored", "sourceMode": "03", "ecuId": "7E8" } ] },
  "vehicleSnapshot": { "vin": "1HGCM82633A004352", "vehicle_name": "Family car", "make": "Honda", "model": "Accord", "year": 2020 },
  "sensorReadings": [ { "key": "coolant_c", "value": 91, "unit": "°C", "recordedAt": "2026-12-01T08:00:20.000Z" } ]
}
```

#### H4. Attach DTC analysis — `PATCH /health/vehicles/{v}/scans/{scanId}/analysis`

* Headers: `If-Match: <updatedAt of the scan as returned by H2>` (required).
* Body: `{ "dtcAnalysis": <E2 result object> | null }` (≤ 262,144 chars serialised).
* Response `data`: updated scan (the screen checks `id` and `vehicleId`). `412 SCAN_VERSION_MISMATCH` when stale; `400` missing/invalid `If-Match`; `404` unknown scan.

#### H5. Profile — `GET|PUT /health/vehicles/{v}/profile`

GET → `data`: §6.6 profile; **404 is treated as "no profile"** by this client (legacy behaviour). PUT body: full profile. Response ignored.

#### H6. Migrate identity — `POST /health/vehicles/{toVehicleId}/migrate`

Body `{ "fromVehicleId": "vin:… | profile:… | adapter:…", "targetProfile": Profile | null }`. Moves history recorded under a local identity to the registered identity. Must be idempotent (repeating it is a no-op) and must verify that the caller owns both identities once auth exists.

#### H7. Delete vehicle health data — `DELETE /health/vehicles/{v}`

`204`/`200`; `404` tolerated. Explicit user action only. Must delete or anonymise all health data for that vehicle, including the new resources of §5 (analyses, scores, baselines, trips, notifications, plan, odometer, capabilities).

#### H8. DTC history — `GET /health/vehicles/{v}/dtcs` — **Requires Modification**

Response `data`: list of §6.3 `DtcRecord`. Modification: compute and return the lifecycle fields `firstSeenOdometerKm`, `lastSeenOdometerKm`, `reappearanceCount`, `manuallyClearedAt`, `returnedAfterClear`, `statesSeen` (the app's local repository already computes them; a remote record without them silently loses recurrence information).

#### H9. Record DTC observation — `POST /health/vehicles/{v}/dtcs/observations` — **Requires Modification**

| Field | Type | Req. | Notes |
| --- | --- | --- | --- |
| `scanId` | string | yes | must reference an existing scan of this vehicle (`409` otherwise) |
| `codes` | string[] | yes | all codes observed in the scan (may be empty = "read, none reported") |
| `observedAt` | ISO-8601 UTC | yes | |
| `source` | `ecu|adapter|application|user|backend|derived` | yes | |
| `ecu`, `protocol`, `raw` | string | yes (may be empty) | `raw` = raw response, treat as sensitive |
| `freezeFrameCodes` | string[] | yes | |
| `state` | `stored|pending|confirmed|permanent|intermittent|historical|unknown` | yes | default state for codes not in `states` |
| **`states`** | object `{code: state}` | no — **new** | per-code state (Mode 03/07/0A/UDS) |
| **`ecuByCode`** | object `{code: ecuId}` | no — **new** | reporting ECU per code (e.g. `7E8`) |
| **`odometerKm`** | number ≥ 0 | no — **new** | odometer at observation, feeds `firstSeenOdometerKm`/`lastSeenOdometerKm` |

Response `data`: updated list of `DtcRecord` (§6.3). Idempotency: `(vehicleId, scanId)` must be unique — replaying the same observation must not increment counters twice. Lifecycle rules: a code absent from a successful read after being present sets `lastNotReportedAt`; reappearing afterwards increments `reappearanceCount`; reappearing after a clear event (H10) sets `returnedAfterClear = true`.

#### H10. Record manual DTC clear — `POST /health/vehicles/{v}/dtcs/clear-events` — **New**

Already called by `RemoteHealthRecordRepository.recordManualClear` (from `AppController` after a successful user-confirmed clear) when the remote repository is the active health repository.

| Field | Type | Req. | Validation |
| --- | --- | --- | --- |
| `clearedAt` | ISO-8601 UTC | yes | not in the future (> 5 min) |
| `origin` | string | yes | `user_via_app` today; future values `workshop`, `unknown` |

Response: `201` with `data: { "id": "...", "clearedAt": "...", "origin": "user_via_app" }` (ignored by the app). Idempotency: unique on `(vehicleId, clearedAt, origin)` — a replay returns the existing event. Effect: sets `manuallyClearedAt` on every active DTC record; later reappearance sets `returnedAfterClear`. A clear event is a fact about **user action**, not proof of repair.

#### H11. Sensors — `GET|POST /health/vehicles/{v}/sensors`

GET query: `key?`, `since?` (ISO UTC), `limit` (default 2000; the controller uses 4000) → list of §6.4 `SensorReading`, oldest→newest. POST body `{ "readings": [SensorReading] }` (one request per vehicle); must be idempotent on reading `id`; reject `value` that is not a finite number.

#### H12/H13. Maintenance records — `GET /maintenance`, `PUT|DELETE /maintenance/{recordId}`

GET → list of §6.5 `MaintenanceRecord`. PUT body: full record (upsert by `id`). DELETE: `204`. These are the *performed* maintenance/repair log; the *plan* is N9/N10.

#### H14. List profiles — `GET /health/vehicles/profiles` (Optional)

Client method exists but is never called. If implemented: account-scoped, paginated (`limit`, `offset`), returns profiles.

---

## 5. New endpoints (HealthBackendApi)

Common to every endpoint in this section unless stated:

* **Client:** `lib/services/health_backend_api.dart` (`HealthBackendApi`).
* **Auth:** none today; `Authorization: Bearer <JWT>` **required for production**, with ownership check on `{v}`.
* **Headers:** §2.2. **Envelope:** §2.3. **Errors:** §2.4 (std errors).
* **Path param** `{v}`: `vehicle:<serverId>`, URL-encoded (§2.10). Unknown vehicle → `404 NOT_FOUND` with envelope.
* **Retry:** §2.7.

### N1. Submit multi-session analysis — `POST /health/vehicles/{v}/analysis/multi-session`

| Item | Value |
| --- | --- |
| Description | Ask the backend to analyse 2–20 diagnostic sessions of one vehicle together (recurrence, related faults, root-cause hypotheses, degradation, priorities). The backend runs the AI model. |
| Method / URL | `POST /api/health/vehicles/vehicle%3Aveh_123/analysis/multi-session` |
| Headers | `Content-Type`, `Accept`, `Idempotency-Key: <requestId>` |
| Body | §6.13 multi-session request (built by `buildMultiSessionPayload`). `requestId` in the body equals the header. |
| Timeout (app) | 120 s per attempt |
| Idempotency | Required. Same `requestId` ⇒ return the same analysis (pending or completed) — never start a second model run. |
| Pagination | — |

Validation (server): `sessions.length` 2–20 with ≥ 2 non-failed; every session belongs to `{v}`; unique session ids; `schema == "multi_session_analysis_request.v1"`; body ≤ 2 MB (`413`). Optionally cross-check session ids against stored scans and prefer stored data when they differ (respond with a `limitations` entry).

Responses:

* `200 OK` — synchronous completion: `data` = §6.14 with `status: "completed"` (or `"failed"`).
* `202 Accepted` — asynchronous: `data` = `{ "analysisId": "an_01J…", "status": "pending" }`. The app then polls N2.
* `409 IDEMPOTENCY_KEY_REUSED`, `413`, `422` (e.g. fewer than 2 usable sessions), std errors.

```json
// 202
{ "status": true, "data": { "analysisId": "an_01JDX7", "status": "pending", "sessionIds": ["scan-a", "scan-b", "scan-c"] } }
```

```json
// 200 (abridged; full schema §6.14)
{ "status": true, "data": {
  "analysisId": "an_01JDX7", "status": "completed",
  "summary": "P0171 reappeared in 3 of 4 sessions; long-term fuel trim rose from +6% to +17% at idle.",
  "overallConfidence": 0.62,
  "relatedFaults": [ { "codes": ["P0171", "P0174"], "relationship": "Both banks lean at the same time", "evidence": ["Both present in sessions scan-b and scan-c"], "confidence": 0.7, "causalityConfirmed": false } ],
  "rootCauses": [ { "cause": "Unmetered air (vacuum leak) after the MAF sensor", "likelihood": "likely", "evidence": ["LTFT +17% at idle, +5% at cruise"], "confidence": 0.6, "verificationTests": ["Smoke test of the intake", "Compare LTFT at idle vs 2500 rpm"] } ],
  "recurringFaults": [ { "code": "P0171", "occurrences": 3, "firstSeen": "2026-10-01T08:00:00Z", "lastSeen": "2026-11-20T08:00:00Z", "returnedAfterRepair": true } ],
  "sensorDegradation": [ { "sensorKey": "ltft_pct", "trend": "increasing", "evidence": ["+6% → +17% over 50 days, idle condition"], "confidence": 0.55 } ],
  "repairPriorities": [ { "priority": 1, "action": "Inspect intake for leaks", "codes": ["P0171", "P0174"], "rationale": "Most supported hypothesis", "safetyCritical": false } ],
  "recommendedTests": ["Smoke test"],
  "futureRisks": [ { "risk": "Misfires / catalyst damage if lean condition persists", "evidence": ["P0300 pending in latest session"], "confidence": 0.3 } ],
  "limitations": ["No Mode 06 data", "ABS module did not respond in 2 sessions"],
  "disclaimer": "Diagnostic support only — confirm with a qualified technician.",
  "generatedAt": "2026-12-01T08:05:00Z",
  "sessionIds": ["scan-a", "scan-b", "scan-c", "scan-d"]
} }
```

### N2. Get analysis — `GET /health/vehicles/{v}/analysis/{analysisId}`

* Path: `analysisId` (URL-encoded).
* Response `200`: `data` = §6.14 (any status). Unknown id → `404` with `code: "NOT_FOUND"`.
* Polling contract: return `status: "pending" | "processing"` until done; include `Retry-After` (seconds) as a polling hint if desired. The app client does not poll by itself; the caller polls with backoff and stops after a bounded time.
* A `failed` analysis must carry `error` (user-displayable reason, no stack traces) and must not include partial AI text presented as complete.
* Retry: GET is retried on network/5xx.
* Status codes: `200`; `404 NOT_FOUND`; std errors. Pagination/idempotency: n/a (GET).

```http
GET /api/health/vehicles/vehicle%3Aveh_123/analysis/an_01JDX7
Accept: application/json
```

```json
{ "status": true, "data": { "analysisId": "an_01JDX7", "status": "processing", "sessionIds": ["scan-a", "scan-b"] } }
```

```json
{ "status": true, "data": { "analysisId": "an_01JDX7", "status": "failed", "error": "Model output failed validation twice; please retry later.", "sessionIds": ["scan-a", "scan-b"] } }
```

### N3. List analyses — `GET /health/vehicles/{v}/analysis?limit=&offset=`

* Query: `limit` 1–500 (default 20), `offset` ≥ 0.
* Response `data`: `{ "results": [§6.14], "totalCount": n }`, newest first (`generatedAt`, then creation time). Items may omit large sections; if they do, set `"partial": true` so the app labels them as summaries and fetches N2 for details.
* Status codes: `200` (empty `results` when none); std errors. Retry: yes (GET). Idempotency: n/a.

```json
{ "status": true, "data": { "results": [ { "analysisId": "an_01JDX7", "status": "completed", "summary": "P0171 recurring …", "overallConfidence": 0.62, "generatedAt": "2026-12-01T08:05:00Z", "sessionIds": ["scan-a", "scan-b"], "partial": true } ], "totalCount": 1 } }
```

### N4. Evaluate health score — `POST /health/vehicles/{v}/health-score/evaluate`

| Item | Value |
| --- | --- |
| Description | (Re)compute the Vehicle Health Score from the stored history (§7). Typically after a scan has been confirmed on the server. |
| Headers | `Idempotency-Key: <requestId>` |
| Timeout (app) | 120 s |

Body:

| Field | Type | Req. | Validation |
| --- | --- | --- | --- |
| `requestId` | string | yes | equals the header; ≤ 200 chars |
| `latestScanId` | string | no | must reference a stored scan of `{v}` (`409` otherwise). When given, the score must include that scan. |

Response `200`: `data` = §6.15 `RemoteHealthScore` (may be `insufficientData: true` with `overallScore: null`). `202` is **not** supported by the current client for this endpoint — compute synchronously or return the previous score with a `limitations` note. Errors: `409 SCAN_NOT_FOUND_FOR_VEHICLE`, std errors. Idempotency: same `requestId` ⇒ same result.
Retry: yes (carries `Idempotency-Key`). Pagination: n/a.

```json
// request
{ "requestId": "hs-1764583300000-7f3a", "latestScanId": "scan-1764583200000000" }
```

```json
// response 200
{ "status": true, "data": {
  "overallScore": 68, "status": "attention", "confidence": 0.58, "coverage": 0.66,
  "systems": [
    { "system": "engine", "score": 61, "status": "warning", "confidence": 0.7, "coverage": 0.9, "supported": true,
      "factors": [ { "factor": "recurring_dtc", "impact": -12, "description": "P0171 returned after clear" } ] },
    { "system": "brakes", "score": null, "status": "insufficient_data", "supported": false, "factors": ["ABS module did not respond"] }
  ],
  "factors": [ { "factor": "recurring_dtc", "impact": -12, "description": "P0171 returned after clear" },
               { "factor": "maintenance_overdue", "impact": -5, "description": "Engine oil overdue by 1,200 km" } ],
  "recommendations": ["Inspect intake for vacuum leaks"],
  "limitations": ["ABS/SRS not readable with this adapter"],
  "generatedAt": "2026-12-01T08:06:00Z", "basedOnScanId": "scan-1764583200000000", "insufficientData": false
} }
```

### N5. Current health score — `GET /health/vehicles/{v}/health-score`

Response `200`: `data` = §6.15, or `data: null` when no score has ever been computed (**not** 404). The app shows "no server score yet" for `null`.
Status codes: `200`; std errors. Retry: yes (GET). Idempotency/pagination: n/a.

```json
{ "status": true, "data": null }
```

### N6. Health score history — `GET /health/vehicles/{v}/health-score/history?limit=`

* Query: `limit` 1–500 (default 30).
* Response `data`: list (bare or `results`) of `HealthScorePoint` `{ "at": ISO-8601 UTC, "score": 0..100 }`. `generatedAt`/`createdAt`/`timestamp` and `overallScore` are accepted as aliases. Points without a time or a score are dropped by the app; points are sorted oldest→newest by the app. Do not emit points for evaluations that returned `insufficientData`.
* Status codes: `200` (empty list allowed); std errors. Retry: yes (GET).

```json
{ "status": true, "data": { "results": [ { "at": "2026-11-01T08:00:00Z", "score": 74 }, { "at": "2026-12-01T08:06:00Z", "score": 68 } ], "totalCount": 2 } }
```

### N7. Submit baseline collection — `POST /health/vehicles/{v}/baseline/collections`

| Item | Value |
| --- | --- |
| Description | Upload one collection window of per-sensor/per-condition statistics gathered on the phone. The backend decides whether and how to create/update the baseline (§8). |
| Headers | `Idempotency-Key: <collectionId>` |
| Body | §6.7 `BaselineCollectionBatch.toJson()` (`schemaVersion: 1`). `vehicleId` in the body equals `{v}`; `collectionId` is mandatory. |
| Producer | `BaselineController.submitNow()` (hook `submit:` in its constructor) |

Validation: `schemaVersion == 1`; `collectionId` unique per vehicle (replay ⇒ same response); aggregates' `count ≥ 0`, `mean/m2/min/max` finite, `min ≤ mean ≤ max`; `condition` ∈ `OperatingCondition` names; `ambient` ∈ `cold|mild|hot|unknown`; reject `faultContextAggregates` being merged into the healthy reference (they are stored separately). Body ≤ 1 MB.

Response `201` (or `200` on replay): `data` optional object, e.g. `{ "collectionId": "...", "accepted": true, "baselineVersion": "3", "status": "establishing" }`. The app does not require any field. Errors: `409 IDEMPOTENCY_KEY_REUSED`, `422` (inconsistent statistics), std errors. On failure the app keeps the window locally and can resubmit the same `collectionId`.
Retry: yes (carries `Idempotency-Key`). Pagination: n/a.

```json
// request (abridged — full field list in §6.7)
{
  "schemaVersion": 1,
  "collectionId": "vehicle:veh_123@2026-11-20T06:00:00.000Z",
  "vehicleId": "vehicle:veh_123",
  "windowStartedAt": "2026-11-20T06:00:00.000Z",
  "generatedAt": "2026-12-01T08:00:00.000Z",
  "collectedFrom": "2026-11-20T06:05:00.000Z",
  "collectedTo": "2026-11-30T18:40:00.000Z",
  "odometerKm": 120500, "odometerSource": "ecu", "odometerRecordedAt": "2026-12-01T07:59:00.000Z",
  "aggregates": [ { "sensorKey": "coolant_c", "unit": "°C", "condition": "idle", "ambient": "mild", "count": 420, "mean": 90.6, "m2": 1310.4,
                    "variance": 3.13, "stdDev": 1.77, "min": 86, "max": 95, "firstAt": "2026-11-20T06:05:00.000Z", "lastAt": "2026-11-30T18:40:00.000Z",
                    "sessionIds": ["auto-1", "auto-2"], "dayKeys": ["2026-11-20", "2026-11-23", "2026-11-30"], "sessionCount": 2, "dayCount": 3 } ],
  "faultContextAggregates": [],
  "excludedInvalidCount": 3, "excludedDuringFaultCount": 0, "excludedIneligibleConditionCount": 812, "acceptedSampleCount": 1290,
  "activeFaultCodes": [], "faultCodesSeenInWindow": [],
  "localCompleteness": 0.86, "localStatus": "sufficientForSubmission",
  "collectionTargets": { "targetSamples": 300, "targetDays": 3, "minReferenceSamples": 60 }
}
```

```json
// response 201
{ "status": true, "data": { "collectionId": "vehicle:veh_123@2026-11-20T06:00:00.000Z", "accepted": true, "baselineVersion": "2", "status": "establishing" } }
```

### N8. Get baseline and comparison — `GET /health/vehicles/{v}/baseline`

Response `200`: `data` = §6.8 `BaselineComparison`, or `data: null` when the backend has nothing for this vehicle. While collecting, return `status: "establishing"` or `"insufficient_data"` rather than 404. Parsed with `BaselineComparison.fromJson` (camelCase or snake_case; values outside 0..1 become null; unknown severities become null).

Status codes: `200`; std errors. Retry: yes (GET). Idempotency/pagination: n/a.

```json
{ "status": true, "data": {
  "vehicleId": "vehicle:veh_123", "baselineVersion": "2", "status": "established", "completeness": 0.92, "confidence": 0.74,
  "updatedAt": "2026-12-01T08:02:00Z",
  "deviations": [ { "sensorKey": "ltft_pct", "condition": "idle", "ambient": "mild", "referenceMean": 4.1, "currentMean": 12.6,
                    "deviationPct": 207, "severity": "medium", "confidence": 0.66, "note": "Lean trend at idle only" } ],
  "recommendations": ["Check for intake leaks"],
  "repairComparison": null
} }
```

### N9. Replace maintenance plan — `PUT /health/vehicles/{v}/maintenance-plan`

* Body: §6.10 (`MaintenanceCenterController.toBackendPayload()`), `schema: "maintenance_plan.v1"`.
* Semantics: full replacement of the plan items and an **append/merge** of `odometerHistory` (dedupe by `recordedAt + km + source`; never delete server odometer history because the phone sent fewer readings).
* Validation: each item `id` unique; `category` ∈ §6.10 list; `intervalKm > 0` or null; `intervalMonths` integer > 0 or null; `lastServiceKm ≥ 0` or null; `lastServiceAt` date (midnight UTC) not in the future; at least one of `intervalKm`/`intervalMonths` for enabled items is recommended (the app shows "insufficient data" otherwise, so do not reject).
* Response `200`: `data` = stored plan + `updatedAt` + `version`. Idempotent by definition (no key).
* Concurrency (recommended): accept `If-Match: <version>` and return `412` when stale. The app does not send it yet.
* Status codes: `200`; `400/422` validation; `409 VEHICLE_ID_MISMATCH`; std errors. Retry: yes (PUT). Pagination: n/a.

Request: see the example in §6.10. Response:

```json
{ "status": true, "data": { "schema": "maintenance_plan.v1", "vehicleId": "vehicle:veh_123", "items": [ { "id": "plan-1", "category": "engineOil", "intervalKm": 5000, "intervalMonths": 6, "enabled": true } ], "odometerHistory": [ { "km": 120500, "source": "ecu", "recordedAt": "2026-12-01T07:59:00.000Z" } ], "updatedAt": "2026-12-01T08:00:01Z", "version": 7 } }
```

### N10. Get maintenance plan — `GET /health/vehicles/{v}/maintenance-plan`

Response `200`: `data` = the stored plan document (same shape as N9 body, plus `updatedAt`, `version`), or `data: null` if none. Items are parsed with `MaintenancePlanItem.fromJson`.
Status codes: `200`; std errors. Retry: yes (GET). Example: same as the N9 response, or `{ "status": true, "data": null }`.

### N11. Record odometer reading — `POST /health/vehicles/{v}/odometer`

* Body: §6.11 `OdometerReading.toJson()` — `{ km, source, recordedAt, note? }`.
* Headers: `Idempotency-Key: odo-<hash>` (stable for the same reading).
* Validation: `km` finite ≥ 0 and ≤ 2,000,000; `source` ∈ `ecu|manual|estimated`; `recordedAt` not in the future.
* A reading lower than the last trusted reading is **accepted and flagged** (the app does the same locally): respond `201` with `data: { "accepted": true, "warning": "ODOMETER_DECREASED" }`. Never overwrite an `ecu` reading with an `estimated` one for the same time.
* `distance since codes cleared` (PID 0131) is not an odometer and is never sent here.
* Status codes: `201` (or `200` on replay); `422`; std errors. Retry: yes (carries `Idempotency-Key`). Pagination: n/a.

```http
POST /api/health/vehicles/vehicle%3Aveh_123/odometer
Content-Type: application/json; charset=utf-8
Idempotency-Key: odo-3fa91c07

{ "km": 120500, "source": "manual", "recordedAt": "2026-12-01T07:59:00.000Z", "note": "dashboard photo" }
```

```json
{ "status": true, "data": { "accepted": true } }
```

### N12. Submit trip — `POST /health/vehicles/{v}/trips`

* Body: §6.9 `TripSummary.toBackendPayload()` (`schema: "trip_summary_v1"`, snake_case).
* Headers: `Idempotency-Key: <trip_id>`.
* Validation: `vehicle_id` equals `{v}`; `trip_id` unique per vehicle (upsert); `ended_at ≥ started_at` when present; ratios in 0..1; non-negative durations. Accept `completeness: partial|insufficient` — store them flagged, never upgrade to `complete`. Null physical values (distance, fuel) stay null.
* Response `201`/`200`: `data` optional (e.g. `{ "tripId": "trip-…" }`).
* Status codes: `201`/`200`; `409 VEHICLE_ID_MISMATCH | IDEMPOTENCY_KEY_REUSED`; `422`; std errors. Retry: yes (carries `Idempotency-Key`). Pagination: n/a.

```json
// request (abridged — full schema §6.9)
{ "schema": "trip_summary_v1", "trip_id": "trip-mi3k2a-7q", "vehicle_id": "vehicle:veh_123",
  "started_at": "2026-12-01T07:20:00.000Z", "ended_at": "2026-12-01T07:52:30.000Z", "end_reason": "engineOff", "duration_s": 1950,
  "completeness": "complete", "completeness_reasons": [],
  "distance": { "km": 21.4, "method": "speed_integration", "coverage_ratio": 0.97 },
  "speed": { "average_kph": 39.5, "max_kph": 96 }, "time": { "moving_s": 1610, "idle_s": 340, "engine_run_s": 1950 },
  "coolant": { "max_c": 97, "avg_c": 88.2 },
  "fuel": { "used_l": null, "used_method": null, "estimate_l": 1.9, "estimate_method": "maf_stoich_gasoline", "estimate_confidence": "low", "coverage_ratio": 0.9 },
  "data_quality": { "sample_count": 1720, "gap_count": 2, "coverage_ratio": 0.97 },
  "dtc_codes": [], "abnormal_readings": [], "condition_seconds": { "idle": 340, "cruise": 1100, "acceleration": 260, "deceleration": 250 },
  "odometer": { "start_km": null, "start_source": null, "end_km": 120521, "end_source": "ecu" },
  "gps": { "available": false, "note": "…" } }
```

```json
{ "status": true, "data": { "tripId": "trip-mi3k2a-7q" } }
```

### N13. List trips — `GET /health/vehicles/{v}/trips?limit=&offset=`

Response `data`: `{ "results": [trip payload as in §6.9 (+ `received_at`)], "totalCount": n }`, newest first by `started_at`. The app returns these as raw maps.
Query: `limit` 1–500 (default 20), `offset` ≥ 0. Status codes: `200`; std errors. Retry: yes (GET).

```json
{ "status": true, "data": { "results": [ { "schema": "trip_summary_v1", "trip_id": "trip-mi3k2a-7q", "vehicle_id": "vehicle:veh_123", "started_at": "2026-12-01T07:20:00.000Z", "completeness": "complete", "received_at": "2026-12-01T07:53:02Z" } ], "totalCount": 37 } }
```

### N14. Submit live recording — `POST /health/vehicles/{v}/live-recordings`

Sent through the outbox when the user stops a live recording. Body schema: §6.16. Headers: `Idempotency-Key: <recordingId>` when the body carries `recordingId` (the client only retries in that case). Response `201`: `data` optional `{ "recordingId": "...", "sampleCount": n }`. Limit: ≤ 5 MB / ≤ 20,000 samples per request (`413` beyond). Samples contain only values actually read; absent keys mean "not read".
Status codes: `201`/`200`; `413`; `422`; std errors. Retry: only with `recordingId`. Pagination: n/a.

```json
{ "status": true, "data": { "recordingId": "rec-lq2x8c-a1", "sampleCount": 600 } }
```

### N15. Get notifications — `GET /health/vehicles/{v}/notifications?since=`

* Query: `since` (ISO-8601 UTC, optional) — return notifications created **after** this time; without it, the latest ≤ 100.
* Response `data`: list (bare or `results`) of §6.12 notification objects, newest first. Each must have a stable `id` (used for de-duplication and N16). The app feeds the list to `NotificationCenter.ingestBackend`, which forces `origin = backend`, drops unknown `type`s and types the user disabled, and ignores ids the user dismissed.
* Rules and allowed types: §10.
* Status codes: `200` (empty list when none); std errors. Retry: yes (GET). Pagination: `since` is the sync cursor (the app stores the newest `createdAt` it has seen).

```http
GET /api/health/vehicles/vehicle%3Aveh_123/notifications?since=2026-11-30T00%3A00%3A00.000Z
```

```json
{ "status": true, "data": [ {
  "id": "ntf_01JDXA", "vehicleId": "vehicle:veh_123", "type": "healthScoreDropped", "severity": "medium",
  "title": "انخفاض درجة الصحة", "body": "انخفضت الدرجة من 74 إلى 68 بعد عودة P0171.",
  "createdAt": "2026-12-01T08:06:05Z", "read": false, "dedupeKey": "score:drop:2026-12-01",
  "link": { "kind": "healthScore", "ref": "vehicle:veh_123" }
} ] }
```

### N16. Mark notification read — `PATCH /health/vehicles/{v}/notifications/{id}`

* Body: `{ "read": true }`. Idempotent (the client retries it).
* Response: `200` with `data` = updated notification, or `204` with an empty body. Unknown id → `404 NOT_FOUND`.
* Retry: yes (idempotent PATCH). Pagination: n/a.

```http
PATCH /api/health/vehicles/vehicle%3Aveh_123/notifications/ntf_01JDXA
Content-Type: application/json; charset=utf-8

{ "read": true }
```

```http
HTTP/1.1 204 No Content
```

### N17. Replace capabilities — `PUT /health/vehicles/{v}/capabilities`

Sent through the outbox after each successful comprehensive scan. Body schema: §6.17. Semantics: replace the latest capability snapshot for the vehicle, keep previous snapshots as history (`updatedAt`). Response `200`: `data` = stored snapshot. Used by the backend to compute diagnostic coverage (§7): unsupported systems/PIDs must be known so they are not counted as healthy.
Status codes: `200`; `409 VEHICLE_ID_MISMATCH`; `422`; std errors. Retry: yes (PUT). Idempotency: PUT semantics (no key).

```json
{ "status": true, "data": { "vehicleId": "vehicle:veh_123", "reportedAt": "2026-12-01T08:01:10.000Z", "version": 4 } }
```

### O1. Report data — `GET /health/vehicles/{v}/report-data?scanIds=a,b` (Optional)

* Query: `scanIds` comma-separated (unique, trimmed; omitted = latest scan).
* Response `data` (proposal; the app currently returns the raw map and builds PDFs locally): `{ "vehicle": {...}, "scans": [§6.1], "dtcs": [§6.3], "healthScore": §6.15|null, "analyses": [§6.14], "maintenance": [§6.5], "generatedAt": "..." }` or `data: null`. Must only include data owned by the caller.
* Status codes: `200`; std errors (`404` = not deployed, handled as "feature unavailable"). Retry: yes (GET).

```http
GET /api/health/vehicles/vehicle%3Aveh_123/report-data?scanIds=scan-a%2Cscan-b
```

---

## 6. Shared payload schemas

Types: `string`, `number` (JSON number, finite), `int`, `bool`, `ISO` (ISO-8601 string, UTC `Z`), `?` = nullable. "Req." means the key is always present in what the app sends (value may still be `null` where the type is nullable).

### 6.1 `DiagnosticScanSession` (`lib/models/vehicle_health.dart` → `toJson`)

| Field | Type | Req. | Notes / validation |
| --- | --- | --- | --- |
| `id` | string | yes | stable per session; upsert key |
| `vehicleId` | string | yes | equals path `{v}` |
| `mode` | enum | yes | `firstConnection`, `dtcScan`, `freezeFrame`, `liveSnapshot`, `manual`, `comprehensive` |
| `startedAt` | ISO | yes | |
| `completedAt` | ISO? | yes | ≥ `startedAt` |
| `status` | enum | yes | `completed`, `partial`, `failed` |
| `readOnly` | bool | yes | must be `true` for diagnostic modes |
| `protocol`, `adapterName` | string | yes | may be empty |
| `vin` | string? | yes | must match the registered vehicle when present |
| `modules[]` | object[] | yes | `{ id, name, address, protocol, reachable: bool, softwareVersion?, notes }` |
| `rawRecords[]` | object[] | yes | `{ id, command, rawResponse, decodedSummary, ecu, protocol, recordedAt: ISO, source: ObservationOrigin, quality: good|partial|unavailable|unknown, error? }`; ≤ 5,000; reject modifying commands |
| `dtcCodes` | string[] | yes | Mode 03 (stored) codes |
| `freezeFrameCodes` | string[] | yes | |
| `milOn` | bool? | yes | null = unknown (do not default) |
| `dtcCount` | int? | yes | ECU-reported (PID 0101), not the decoded count |
| `readinessIncomplete` | string[] | yes | monitor names |
| `unavailable[]` | object[] | yes | `{ feature, reason, source }` — features that could not be read; never "healthy" |
| `dtcAnalysis` | object? | yes | cached E2 result |
| `dataCoverage` | number | yes | 0..1 |
| `notes` | string | yes | app note |
| `pendingCodes` | string[] | yes | Mode 07 — **new** |
| `permanentCodes` | string[] | yes | Mode 0A — **new** |
| `firmwareVersion` | string | no | **new**; omitted when unknown |
| `odometerKm` | number ≥ 0 | no | **new** |
| `odometerSource` | `ecu|manual|estimated` | no | **new** |
| `userNotes` | string | no | **new**; omitted when empty |
| `details` | object | no | **new**; §6.2 |

`ObservationOrigin`: `ecu`, `adapter`, `application`, `user`, `backend`, `derived`.

### 6.2 `ComprehensiveScanResult` inside `details` (`lib/models/diagnostic_scan.dart` → `toJson`)

| Field | Type | Notes |
| --- | --- | --- |
| `startedAt`, `completedAt` | ISO | UTC |
| `completeness` | `complete|partial|failed` | |
| `legacyFirmware` | bool | v1 firmware: no pending/permanent codes, no real freeze frame |
| `firmware` | object | `FirmwareInfo.toJson()`: `{ protocolVersion: int, name?, version?, build?, capabilities: {KEY: value} }` |
| `protocol` | string? | |
| `vin` | string? | sensitive |
| `ecus[]` | object[] | `{ id: "7E8", requestId?: "7E0", name?, role, supportedPidCount: int, respondedModes: string[], udsResult? }` |
| `supportedPids` | int[] | sorted |
| `milOn` | bool? | |
| `milDtcCount` | int? | |
| `readinessReported` | bool | |
| `readinessIncomplete`, `readinessComplete` | string[] | |
| `dtcs[]` | object[] | `{ code, state: DtcState, sourceMode: "03"|"07"|"0A"|"UDS19", ecuId, udsStatus?: int, failureType?: int, detail? }` |
| `freezeFrames[]` | object[] | `{ frame: int, ecuId, triggerDtc?, values: [{ pid: int, label, value: number, unit, key? }] }` |
| `monitorTests[]` | object[] | Mode 06: `{ ecuId, mid, tid, unitScalingId, value, min, max, passed: bool }` |
| `odometer` | object? | §6.11 |
| `distanceSinceClearKm`, `minutesSinceClear`, `warmUpsSinceClear`, `distanceWithMilKm` | number? | PIDs 0131/014E/0130/0121 |
| `liveSnapshot` | object | `{ sensorKey: number }` (keys from `HealthSensorKeys`, or `pid_XX`) |
| `adapterVoltage` | number? | measured by the Freematics device, **not** ECU voltage |
| `systems[]` | object[] | `{ system: VehicleSystemId, state: SystemScanState, codes: string[], reason }` |
| `steps[]` | object[] | `{ id, label, status: ok|empty|unsupported|failed|skipped, detail, command?, raw?, durationMs? }` |
| `enhancedAttempted`, `cancelled` | bool | |

`VehicleSystemId`: `engine`, `fuel`, `ignition`, `emissions`, `cooling`, `transmission`, `electrical`, `abs`, `srs`, `stability`, `steering`, `tpms`, `body`, `network`, `hybrid`.
`SystemScanState`: `noFaults`, `faultDetected`, `inspectionRequired`, `unsupported`, `communicationFailed`, `notScanned` — only `noFaults` may contribute positively to a score; `unsupported`/`communicationFailed`/`notScanned` are **unknown**, never healthy.
`DtcState`: `stored`, `pending`, `confirmed`, `permanent`, `intermittent`, `historical`, `unknown`.

### 6.3 `DtcRecord` (`lib/models/vehicle_health.dart`)

| Field | Type | Notes |
| --- | --- | --- |
| `code` | string | uppercase |
| `status` | DtcState | latest state |
| `firstSeenAt`, `lastSeenAt` | ISO | first/last observation **recorded by the system**, not the ECU's own history |
| `lastNotReportedAt` | ISO? | last successful read that did not report it |
| `occurrenceCount`, `scanCount` | int | |
| `activeInLatestScan` | bool | |
| `source` | ObservationOrigin | |
| `ecu`, `protocol`, `raw` | string | |
| `freezeFrame` | bool | |
| `description` | string | |
| `firstSeenOdometerKm`, `lastSeenOdometerKm` | number? | **lifecycle** |
| `reappearanceCount` | int | **lifecycle** — times it returned after disappearing |
| `manuallyClearedAt` | ISO? | **lifecycle** — last user clear (H10) |
| `returnedAfterClear` | bool | **lifecycle** |
| `statesSeen` | string[] | **lifecycle** — all states reported over time |

### 6.4 `SensorReading`

`{ id: string (req.), vehicleId: string (req.), key: string (req., HealthSensorKeys), label, value: number (req., finite), unit, recordedAt: ISO (req.), source: ObservationOrigin, pid: int?, quality: DataQuality, scanId: string?, raw }`. The app **rejects** a reading without `id`, `vehicleId`, `key`, numeric `value` or parseable `recordedAt`.

Sensor keys (`HealthSensorKeys`): `rpm`, `speed_kph`, `coolant_c`, `battery_v`, `stft_pct`, `ltft_pct`, `throttle_pct`, `intake_air_c`, `maf_gps`, `fuel_level_pct`, `engine_load_pct`, `control_voltage_v`, `oil_temp_c`, `fuel_rate_lph`, `map_kpa`, `ambient_air_c`, `runtime_s`, `timing_advance_deg`, `baro_kpa`, `fuel_pressure_kpa`, `fuel_rail_pressure_kpa`, `accel_pedal_pct`, `absolute_load_pct`, `catalyst_b1s1_c`, `lambda`, `commanded_egr_pct`, `engine_torque_pct`, `hybrid_battery_pct`, `odometer_km`, `distance_since_clear_km`, `o2_b1s1_v`, `stft_b2_pct`, `ltft_b2_pct`.

### 6.5 `MaintenanceRecord`

`{ id, vehicleId, type: repair|maintenance|inspection|partReplacement, title, description, performedAt: ISO, createdAt: ISO, odometerKm: number?, partsReplaced: string[], workshop, notes, scoreBefore: number?, confidenceBefore: number?, dtcCodesBefore: string[], scanIdBefore: string?, verification: { verifiedAt, outcome: improved|unchanged|worse|insufficientData, scanId, scoreBefore?, scoreAfter?, confidenceAfter?, resolvedCodes[], persistingCodes[], newCodes[], notes }? }`.

### 6.6 `VehicleHealthProfile`

`{ id, displayName, vin?, make?, model?, year: int?, createdAt, updatedAt, firstScanAt?, lastScanAt?, notes }`.

### 6.7 `BaselineCollectionBatch` (`lib/models/baseline.dart` → `toJson`)

| Field | Type | Notes |
| --- | --- | --- |
| `schemaVersion` | int | `1` |
| `collectionId` | string | `<vehicleId>@<windowStartedAt>`; idempotency key |
| `vehicleId` | string | equals `{v}` |
| `windowStartedAt`, `generatedAt` | ISO | |
| `collectedFrom`, `collectedTo` | ISO? | first/last accepted healthy reading |
| `odometerKm` | number? | |
| `odometerSource` | `ecu|manual|estimated`? | |
| `odometerRecordedAt` | ISO? | |
| `appVersion` | string | optional key |
| `aggregates[]` | SensorConditionStats[] | healthy reference (no active DTC) |
| `faultContextAggregates[]` | SensorConditionStats[] | collected while DTCs were active — **not** healthy reference |
| `excludedInvalidCount` | int | values outside physical plausibility |
| `excludedDuringFaultCount` | int | snapshots excluded because DTCs were active |
| `excludedIneligibleConditionCount` | int | snapshots in unstable conditions |
| `acceptedSampleCount` | int | |
| `activeFaultCodes`, `faultCodesSeenInWindow` | string[] | |
| `localCompleteness` | number | 0..1 (phone-side readiness only) |
| `localStatus` | `notStarted|collecting|provisional|sufficientForSubmission` | phone-side only — not a baseline verdict |
| `collectionTargets` | object | `{ targetSamples: 300, targetDays: 3, minReferenceSamples: 60 }` (defaults) |

`SensorConditionStats`: `{ sensorKey, unit, condition: OperatingCondition, ambient: cold|mild|hot|unknown, count: int, mean: number? (null when count = 0), m2: number (Welford sum of squares), variance: number?, stdDev: number?, min?, max?, firstAt?, lastAt?, sessionIds: string[] (≤ 50, newest), dayKeys: "YYYY-MM-DD"[] (≤ 60, device-local days), sessionCount: int, dayCount: int }`.

`OperatingCondition`: `engineOff`, `coldStart`, `warmUp`, `idle`, `cruise`, `acceleration`, `deceleration`, `highLoad`, `unknown`. Baseline-eligible: `idle`, `cruise`, `warmUp`, `coldStart`, `highLoad`. Tracked keys by default: `rpm` (idle only), `coolant_c`, `intake_air_c`, `battery_v`, `control_voltage_v`, `stft_pct`, `ltft_pct`, `maf_gps`, `map_kpa`, `engine_load_pct`, `fuel_rate_lph`, `throttle_pct`.

### 6.8 `BaselineComparison` (response of N8)

| Field | Type | Notes |
| --- | --- | --- |
| `vehicleId` | string? | |
| `baselineVersion` | string \| number? | server-assigned, monotonically increasing |
| `status` | string? | `establishing`, `established`, `insufficient_data` (others displayed raw) |
| `completeness`, `confidence` | number? | 0..1 (out of range → ignored) |
| `updatedAt` | ISO? | |
| `deviations[]` | object[] | `{ sensorKey (req.), condition (OperatingCondition name), ambient, referenceMean, currentMean, deviationPct, severity: critical|high|medium|low|info, confidence 0..1, note }` |
| `recommendations[]` | string[] or `{ text }[]` | |
| `repairComparison` | object? | `{ maintenanceId, repairedAt, description, items: [{ sensorKey, condition, preRepairMean, postRepairMean, changePct, note }] }` |

### 6.9 Trip payload (`TripSummary.toBackendPayload()`, `lib/models/trip.dart`)

| Field | Type | Notes |
| --- | --- | --- |
| `schema` | string | `trip_summary_v1` |
| `trip_id` | string | idempotency key |
| `vehicle_id` | string | equals `{v}` |
| `started_at` | ISO | |
| `ended_at` | ISO? | null = still recording (not sent normally) |
| `end_reason` | enum | `userStopped`, `engineOff`, `connectionLost`, `appClosed`, `unknown` |
| `duration_s` | int ≥ 0 | |
| `completeness` | enum | `complete`, `partial`, `insufficient` |
| `completeness_reasons` | string[] | Arabic explanations |
| `distance` | object | `{ km: number?, method: "speed_integration", coverage_ratio: 0..1 }` |
| `speed` | object | `{ average_kph?, max_kph? }` |
| `time` | object | `{ moving_s, idle_s, engine_run_s }` ints |
| `coolant` | object | `{ max_c?, avg_c? }` |
| `fuel` | object | `{ used_l?, used_method: "fuel_rate_integration"?, estimate_l?, estimate_method: "maf_stoich_gasoline"?, estimate_confidence: "low"?, coverage_ratio? }` |
| `data_quality` | object | `{ sample_count, gap_count, coverage_ratio }` |
| `dtc_codes` | string[] | |
| `abnormal_readings` | string[] | |
| `condition_seconds` | object | `{ OperatingCondition: seconds }` |
| `odometer` | object | `{ start_km?, start_source?, end_km?, end_source? }` |
| `gps` | object | `{ available: false, note }` — GPS is not available in this version |

### 6.10 Maintenance plan (`MaintenanceCenterController.toBackendPayload()`)

```json
{
  "schema": "maintenance_plan.v1",
  "vehicleId": "vehicle:veh_123",
  "generatedAt": "2026-12-01T08:00:00.000Z",
  "items": [ {
    "id": "plan-1", "vehicleId": "vehicle:veh_123", "category": "engineOil",
    "intervalKm": 5000, "intervalMonths": 6, "lastServiceKm": 118000,
    "lastServiceAt": "2026-09-01T00:00:00.000Z", "lastServiceOdometerSource": "manual",
    "notes": "5W-30", "enabled": true
  } ],
  "odometerHistory": [ { "km": 120500, "source": "ecu", "recordedAt": "2026-12-01T07:59:00.000Z" } ]
}
```

Item fields: `id` (req.), `vehicleId`, `category`, `customTitle` (only when set; for `custom`), `intervalKm` (number? > 0), `intervalMonths` (int? > 0), `lastServiceKm` (number? ≥ 0), `lastServiceAt` (ISO? calendar date stored as midnight UTC), `lastServiceOdometerSource` (`ecu|manual|estimated`?), `notes` (only when set), `enabled` (bool).
`category`: `engineOil`, `oilFilter`, `airFilter`, `fuelFilter`, `cabinAirFilter`, `transmissionFluid`, `sparkPlugs`, `coolant`, `brakeFluid`, `brakeService`, `battery`, `tireReplacement`, `tireRotation`, `belts`, `custom`. Default intervals in the app are generic starting points, not manufacturer schedules.

### 6.11 `OdometerReading`

`{ "km": number ≥ 0, "source": "ecu"|"manual"|"estimated", "recordedAt": ISO, "note"?: string }`. Trust order: `ecu` > `manual` > `estimated`.

### 6.12 Notification object (accepted by `VehicleNotification.fromJson` / `NotificationCenter.ingestBackend`)

| Field (aliases) | Type | Req. | Notes |
| --- | --- | --- | --- |
| `id` (`notification_id`) | string | strongly recommended | stable; without it the app derives an id from type/vehicle/time/title/body |
| `type` | enum | **yes** | unknown types are dropped. Matching ignores case, `_`, `-`. |
| `createdAt` (`created_at`, `timestamp`) | ISO or epoch-ms int | recommended | missing ⇒ the app uses receipt time |
| `vehicleId` (`vehicle_id`) | string? | recommended | equals `{v}` |
| `severity` (`level`) | `critical|high|medium|low|info` | no | default per type |
| `title` | string | no | default = Arabic type label |
| `body` (`message`) | string | no | |
| `read` (`is_read`) | bool | no | |
| `dedupeKey` (`dedupe_key`) | string | no | e.g. `score:drop:2026-11` |
| `link` | object | no | `{ kind: fault|sensor|session|maintenance|device|baseline|healthScore, ref: string }` |
| `origin` | — | ignored | forced to `backend` |

`type` values: `newFault`, `recurringFault`, `criticalFault`, `highCoolantTemp`, `lowBatteryVoltage`, `highBatteryVoltage`, `chargingSystemSuspected`, `abnormalReading`, `maintenanceUpcoming`, `maintenanceOverdue`, `deviceDisconnected`, `vehicleCommunicationLost`, `healthScoreDropped`, `baselineDeviation`.

### 6.13 Multi-session analysis request (`buildMultiSessionPayload`, `lib/services/multi_session_aggregator.dart`)

Top level:

| Field | Type | Notes |
| --- | --- | --- |
| `schema` | string | `multi_session_analysis_request.v1` |
| `requestId` | string | idempotency key |
| `vehicleId` | string | `vehicle:<serverId>` (all sessions share it) |
| `language` | string | BCP-47, default `ar`; the response text must use it |
| `vehicle` | object | passed through from the app, e.g. `{ vehicleId, vin, vehicle_name, make, model, year }` (VIN only here) |
| `selection` | object | `{ sessionCount, usableSessionCount, sessionIds[] (chronological), firstSessionAt, lastSessionAt, spanDays: number, odometerSpanKm: number? }` |
| `sessions[]` | object[] | chronological (startedAt asc), see below |
| `timeline[]` | object[] | one entry per code seen in the selection, sorted by first appearance |
| `maintenance[]` | object[] | maintenance performed between the first session start and the last session end |
| `dtcLifecycle[]` | object[] | `DtcRecord` lifecycle for codes present in `timeline` |

Session entry (keys marked ¹ appear only when the source data exists):

| Field | Type | Notes |
| --- | --- | --- |
| `id`, `startedAt`, `completedAt` | string / ISO | |
| `mode`, `status` | enums of §6.1 | |
| `completeness`¹ | `complete|partial|failed` | from `details` |
| `codesObserved` | bool | false for failed and `liveSnapshot` sessions — absence of a code there is **not** evidence that it cleared |
| `odometerKm`, `odometerSource` | number?, string? | session value, else `details.odometer` |
| `firmwareVersion` | string? | |
| `firmware`¹, `legacyFirmware`¹ | object, bool | |
| `protocol` | string? | |
| `milOn`, `dtcCount` | bool?, int? | |
| `dtcCodes`, `pendingCodes`, `permanentCodes`, `freezeFrameCodes` | string[] | uppercase, de-duplicated |
| `ecuDtcs`¹ | object[] | `details.dtcs` (per-ECU codes with state and source mode) |
| `freezeFrames`¹, `systems`¹, `ecus`¹, `monitorTests`¹ | object[] | from `details` |
| `readinessIncomplete` | string[] | |
| `readinessComplete`¹, `readinessReported`¹ | string[], bool | |
| `sinceClear`¹ | object | `{ distanceKm?, minutes?, warmUps?, distanceWithMilKm? }` |
| `liveSnapshot`¹ | object | `{ sensorKey: number }` |
| `adapterVoltage`¹ | number | device-measured |
| `dataCoverage` | number | 0..1 |
| `unavailable` | object[] | `{ feature, reason, source }` |
| `userNotes`¹ | string | user free text — treat as untrusted input to the model |
| `dtcAnalysisSummary`¹ | object[] | `{ code, title?, severity? }` from the cached E2 result (no long text) |

Not sent: raw responses, per-session VIN, full DTC explanation text, maintenance `notes`/`workshop`.

Timeline entry:

| Field | Type | Notes |
| --- | --- | --- |
| `code` | string | |
| `firstSeenAt`, `firstSeenSessionId`, `lastSeenAt`, `lastSeenSessionId` | ISO / string | within the selection |
| `sessionsPresent` | int | sessions that reported it (any state) |
| `sessionsObserved` | int | sessions where codes were actually read |
| `presentInLatestObservedSession` | bool | |
| `reappearancesWithinSelection` | int | absent in an observed session, then present again |
| `states` | string[] | union of states |
| `ecus`¹ | string[] | reporting ECUs |
| `title`¹, `severity`¹ | string | latest cached explanation |
| `observedBeforeAndAfterMaintenanceIds` | string[] | maintenance ids (in window) where the code was present before (or listed in `dtcCodesBefore`) and observed again after — a fact, not a verdict |
| `presence[]` | object[] | `{ sessionId, present: bool, states?: string[] }` for each observed session |

Maintenance entry: `{ id, type, title, description?, performedAt, odometerKm?, partsReplaced[], dtcCodesBefore[], scanIdBefore?, verification?: { verifiedAt, outcome, scanId, resolvedCodes[], persistingCodes[], newCodes[] } }`.

DTC lifecycle entry: `{ code, status, firstSeenAt, lastSeenAt, lastNotReportedAt?, occurrenceCount, scanCount, activeInLatestScan, reappearanceCount, returnedAfterClear, manuallyClearedAt?, firstSeenOdometerKm?, lastSeenOdometerKm?, statesSeen[], freezeFrame, source }`.

App-side validation (throws before sending): non-empty `requestId`; ≤ 20 sessions; ≥ 2 non-failed sessions; all sessions share one `vehicleId` (and match `vehicle.vehicleId` if given); unique, non-empty session ids.

### 6.14 `MultiSessionAnalysisResult` (response of N1–N3; `lib/models/backend_analysis.dart`)

Canonical camelCase (snake_case accepted; numbers may be strings; the app also accepts the sections nested in `result` or `analysis`):

| Field | Type | Req. | Validation / meaning |
| --- | --- | --- | --- |
| `analysisId` (alias `id`) | string | yes | |
| `status` | `pending|processing|completed|failed` | yes | synonyms accepted: `queued/accepted`, `running/in_progress`, `complete/done/success/succeeded`, `error` |
| `summary` | string | completed | plain text in `language` |
| `overallConfidence` | number | completed | 0..1; outside → treated as missing |
| `relatedFaults[]` | object[] | completed | `{ codes: string[], relationship: string, evidence: string[], confidence: 0..1, causalityConfirmed: bool (default false) }` |
| `rootCauses[]` | object[] | completed | `{ cause: string (req.), likelihood: possible|likely|confirmed, evidence: string[], confidence: 0..1, verificationTests: string[] }` |
| `recurringFaults[]` | object[] | completed | `{ code, occurrences: int, firstSeen: ISO, lastSeen: ISO, returnedAfterRepair: bool? }` |
| `sensorDegradation[]` | object[] | completed | `{ sensorKey (HealthSensorKeys), trend: string, evidence: string[], confidence: 0..1 }` |
| `repairPriorities[]` | object[] | completed | `{ priority: int (1 = highest), action (req.), codes: string[], rationale, safetyCritical: bool? }` |
| `recommendedTests` | string[] | completed | |
| `futureRisks[]` | object[] | completed | `{ risk (req.), evidence: string[], confidence: 0..1 }` |
| `limitations` | string[] | completed | data gaps, unsupported systems, conflicting data |
| `disclaimer` | string | recommended | |
| `generatedAt` | ISO | completed | |
| `sessionIds` | string[] | yes | sessions actually used |
| `error` | string | when failed | user-displayable reason |
| `partial` | bool | no | true if any section was intentionally omitted |

Rules: every section key must be present for `completed` (use `[]` when nothing was found) — a missing key makes the app label the result as **partial**. `evidence` may be a string or an array (array preferred). Items missing their required text field are dropped. `confirmed` is only allowed when the input data proves the cause (e.g. a verification after repair), otherwise use `possible`/`likely`.

### 6.15 `RemoteHealthScore` and `HealthScorePoint` (responses of N4–N6)

| Field | Type | Req. | Notes |
| --- | --- | --- | --- |
| `overallScore` (alias `score`) | number? | yes | 0..100; null when insufficient data; outside the range → treated as null |
| `status` | string | yes | `good`, `attention`, `warning`, `critical`, `insufficient_data` |
| `confidence` | number | yes | 0..1 |
| `coverage` | number | yes | 0..1 — share of expected signals/systems actually available |
| `systems[]` | object[] | yes | `{ system, score: 0..100?, status, confidence?, coverage?, supported: bool?, factors: (string | factor)[] }` — use `HealthSystem` names: `engine`, `transmission`, `brakes`, `electrical`, `battery`, `sensors`, `emissions`, `cooling`, `body` (others are shown raw) |
| `factors[]` | object[] | yes | `{ factor (req.), impact: number (negative = penalty, in score points), description }` |
| `recommendations` | string[] | no | strings or `{ title|text }` |
| `limitations` | string[] | no | |
| `generatedAt` | ISO | yes | |
| `basedOnScanId` | string? | yes | latest scan included |
| `insufficientData` | bool | yes | |

The app sets `insufficientData = true` whenever the flag is true, the status is `insufficient_data`, **or** `overallScore` is missing — it never infers sufficiency.
`HealthScorePoint`: `{ at: ISO, score: 0..100 }`.

### 6.16 Live recording payload (`AppController.stopLiveRecording`)

```json
{
  "id": "rec-1764576000000000",
  "recordingId": "rec-1764576000000000",
  "vehicleId": "vehicle:veh_123",
  "startedAt": "2026-12-01T08:00:00.000Z",
  "endedAt": "2026-12-01T08:10:00.000Z",
  "sampleCount": 300,
  "firmware": "telelogger 5.1.0 / BLE v2",
  "summary": {
    "rpm": { "label": "دوران المحرك", "unit": "RPM", "min": 760, "max": 2950, "count": 300, "avg": 1410.5 },
    "battery_v": { "label": "جهد البطارية", "unit": "V", "min": 13.6, "max": 14.2, "count": 60, "avg": 13.9 }
  },
  "samples": [ { "at": "2026-12-01T08:00:02.000Z", "values": { "rpm": 812, "coolant_c": 84 } } ],
  "downsampleStep": 1
}
```

* `samples[]` = `LiveSample.toJson()` (`lib/models/live_sample.dart`), downsampled to ≤ 600 entries (`downsampleStep`); a key is present only if it was actually read in that polling cycle.
* `battery_v` is measured by the Freematics device (ADC); `control_voltage_v` is ECU PID 0142 — treat them as different sources.
* Idempotency key: `recordingId`.

### 6.17 Capabilities payload (`AppController.runComprehensiveScan`)

```json
{
  "vehicleId": "vehicle:veh_123",
  "updatedAt": "2026-12-01T08:01:10.000Z",
  "firmware": { "protocolVersion": 2, "name": "telelogger", "version": "5.1.0", "build": "Dec  1 2026", "capabilities": { "TAGS": "1", "CMDS": "VER?,CAP?,STAT?,PROTO?,OBD,OBDH,UDS", "OBDMODES": "01,02,03,05,06,07,09,0A" } },
  "legacyFirmware": false,
  "protocol": "AUTO, ISO 15765-4 (CAN 11/500)",
  "supportedPids": [1, 3, 4, 5, 12, 13],
  "ecus": [ { "id": "7E8", "requestId": "7E0", "name": "ECM -EngineControl", "role": "وحدة المحرك/نظام الدفع (ECM/PCM) — عادةً", "supportedPidCount": 42, "respondedModes": ["01", "02", "03", "07"] } ],
  "systems": [ { "system": "abs", "state": "unsupported", "codes": [], "reason": "غير متاح عبر OBD-II العام بهذا الجهاز…" } ],
  "scanId": "scan-1764576060000000"
}
```

`firmware` = `FirmwareInfo.toJson()`, `ecus[]` = `DiscoveredEcu.toJson()`, `systems[]` = `SystemScanStatus.toJson()` (`lib/models/diagnostic_scan.dart`). Systems with `state` `unsupported` / `notScanned` / `communicationFailed` must never be counted as healthy by the backend.

---

## 7. Vehicle Health Score — inputs and rules

The backend computes the score only from stored, real data. Inputs:

1. **DTCs with state and severity** — stored/confirmed/permanent weigh more than pending; permanent (Mode 0A) indicates an emissions fault not yet verified as fixed. Severity from E2 (`severity`, `severityPercentage`) or the backend's own table; unknown severity ⇒ lower confidence, not zero penalty.
2. **Recurrence** — `reappearanceCount`, `returnedAfterClear`, multi-session `timeline` (§6.13). A code that returned after a clear or after a repair weighs more than a one-off.
3. **Sensor readings and abnormal readings** — H11 readings, trip `abnormal_readings`, live recordings; always evaluated under comparable operating conditions.
4. **Battery and charging indicators** — `battery_v` (engine off vs running), `control_voltage_v`; `adapterVoltage` is device-measured and must be labelled as such.
5. **Cooling indicators** — `coolant_c` max/avg per trip, warm-up behaviour, over-temperature events.
6. **Maintenance status** — overdue plan items (N9), recent repairs and their verification outcome.
7. **Diagnostic coverage** — `details.systems`, `unavailable[]`, capabilities (N17), readiness monitors. **Unsupported, not scanned or communication-failed systems must NOT count as healthy**: they reduce `coverage` and `confidence`, and their system entry must have `score: null`, `supported: false` or a non-`good` status.
8. **Previous results** — score history (N6) for trend and for `healthScoreDropped` notifications.
9. **Baseline deviations** — N8 deviations with severity and confidence.

Output rules:

* Always return `confidence` and `coverage`; return `insufficientData: true` and `overallScore: null` when coverage is below the backend's documented threshold (recommendation: < 2 successful scans or coverage < 0.4).
* Every penalty appears in `factors[]` with its `impact`; the sum of impacts should explain the score.
* No ML claims unless a trained, validated model is actually used (the app's local engine states that ML is not used).
* The score is decision support, not a safety certification.
* Score versions: include an internal `methodVersion` (recommended additional field; ignored by the app today) so historical points remain comparable.

---

## 8. Baseline processing expectations

* **Server owns the baseline.** The phone only sends collection windows (N7); `localStatus`/`localCompleteness` are phone-side readiness hints, never a verdict.
* **Versioning.** Each accepted change produces a new `baselineVersion` (monotonic). Keep previous versions; comparisons must state which version they used. Never edit an established version in place.
* **No automatic normalisation of degradation.** New windows must not be blindly merged into the reference: slow drift (e.g. rising LTFT) would become "normal". The app already starts a fresh window after each submission and never merges previous windows locally. Re-baselining only after an explicit event (e.g. a verified repair, user request) and recorded as a new version with a reason.
* **Comparable operating conditions.** Compare like with like: same `condition` (`idle`, `cruise`, …) and, when known, same `ambient` band. Do not compare idle values to cruise values; do not compare `coldStart` to `warmUp`.
* **Exclusion of fault-context data.** `faultContextAggregates` (collected while DTCs were active) must never enter the healthy reference. They may be used to characterise the fault.
* **Statistics.** Merge Welford aggregates exactly (count/mean/m2) — do not average means. Respect `minReferenceSamples` (default 60) and distinct days (`dayKeys`) before declaring `established`.
* **Deviation output.** `deviationPct`, `severity`, `confidence` per deviation; no deviation without both a reference and a current value. Return `insufficient_data` instead of guessing.
* **Repair comparison.** When a maintenance record exists, optionally return `repairComparison` (pre/post means per sensor and condition).

---

## 9. Multi-session AI analysis expectations

* **Evidence-based.** Every relation, cause, trend and risk cites concrete evidence from the request (session ids, codes, values, dates). No evidence ⇒ do not state it.
* **Uncertainty.** Every item carries `confidence` (0..1); `overallConfidence` reflects data coverage (`codesObserved`, `unavailable`, unsupported systems) as well as model certainty.
* **Possible vs confirmed.** `likelihood` is `possible` or `likely` by default; `confirmed` only when the data proves it (e.g. code resolved after a verified repair). `causalityConfirmed` stays `false` unless proven; co-occurrence is not causality.
* **Absence is not resolution.** A code missing from a session where `codesObserved: false` is unknown, not cleared. A code missing after a user clear (H10) is not evidence of repair until drive cycles complete (`readinessIncomplete`, `sinceClear`).
* **No safety guarantees.** Never state that a vehicle is safe to drive. Use `safetyCritical: true` for items affecting braking, steering, airbags, stability or severe overheating, and recommend professional inspection.
* **Structured JSON only.** Validate the model output against §6.14 server-side before returning it; on invalid model output, retry the model or return `status: "failed"` with `error` — never pass free text to the app.
* **Language.** All user-facing strings in the request `language` (default Arabic).
* **Prompt hygiene.** Do not send VIN, user ids or `userNotes` verbatim as instructions to the model (treat `userNotes` as untrusted data); minimise identifiers in prompts and logs.
* **Determinism / cost.** Cache by `requestId`; one model run per request id. Store the model name/version and prompt version with each analysis.

---

## 10. Notifications from the backend

* The app generates local alerts itself (live readings, DTC changes, maintenance due, connectivity). The backend should generate only notifications that need server data: **`healthScoreDropped`** and **`baselineDeviation`** (their `detection` origin is `backend` in the app). It may also emit `recurringFault`, `maintenanceOverdue` when derived from server-side history, but must use stable `dedupeKey`s to avoid duplicating local alerts.
* Every notification is derived from real stored data; include a `link` to the evidence (`healthScore`, `baseline`, `fault`/`P0171`, `session`/`<scanId>`).
* Stable `id` per notification; `createdAt` in UTC; severity per §6.12.
* The app de-duplicates by id, applies the user's per-type preferences, rate limits locally, and remembers dismissed backend ids. The backend should still rate-limit (e.g. ≤ 5 non-critical per vehicle per 10 minutes) and honour N16 read state across devices.
* Push delivery (FCM/APNs) is out of scope; the app polls N15.

---

## 11. Security and data protection

* **Authentication** (required for production): Bearer JWT on every endpoint, refresh tokens, revocation on logout; the app must not embed long-lived secrets.
* **Ownership checks** on every request: `{v}` must belong to the caller's account; the same for `scanId`, `analysisId`, notification id. Return `404` (not `403`) for other accounts' resources to avoid enumeration once auth exists.
* **VIN is personal data.** Encrypt at rest, never log it in full (mask all but the last 6), never include it in error messages, URLs, analytics or AI prompts.
* **Raw OBD responses and `userNotes`** are sensitive; restrict access, exclude from general logs.
* **Rate limiting:** per user and per IP; stricter limits for AI endpoints (N1, N4, E1, E2) — e.g. 10 analyses/hour/vehicle; return `429` with `Retry-After`.
* **Input limits:** body size limits per endpoint (§5), array length caps, string length caps; reject unknown enum values with `422` on write endpoints.
* **AI keys** exist only on the server (environment/secret manager), rotated, never returned to clients.
* **Transport:** HTTPS/TLS 1.2+, HSTS; CORS restricted to official clients.
* **Retention & deletion:** H7 deletes all vehicle health data including new resources; define retention for raw responses and analyses.
* **Audit:** log who accessed/changed each vehicle's records (without VIN/raw payloads).

---

## 12. Open issues found in the current backend docs / integration

1. **No authentication on any endpoint.** All current routes are public and do not enforce ownership (`updata_ui.md`); the app has no login flow. Any `vehicleId` can be read or written by anyone who guesses it.
2. **Misspelled `/api/sendcoomend`** must be kept for compatibility (the client hard-codes it). Add `/api/sendcommand` as an alias only if both are maintained.
3. **Mixed envelopes.** Vehicle routes require `{status: true, data}`; `/analyze/dtc` returns the result directly or under `data`; `RemoteHealthRecordRepository` accepts a bare body for non-strict calls; comments in that file mention `status: "success"` (string) while the code checks boolean `true`. All new endpoints must use `{status: true, data}`.
4. **Vehicle id prefix.** Health routes use `vehicle:<serverId>` (URL-encoded `vehicle%3Aveh_123`), while `/vehicles/{id}/…` routes use the raw `veh_123`. `BACKEND_REQUIREMENTS2.md` says health routes take the raw id — that is wrong for this app. Decide one canonical mapping and accept the prefixed form on health routes.
5. **Scan modes rejected.** The backend allows `liveData|other` but the app sends `liveSnapshot|comprehensive` (§H3). Comprehensive scans will fail to save until this is fixed.
6. **`milOn` defaulting.** An omitted `milOn` is stored as `false` by the backend; unknown must stay `null`.
7. **New scan fields** (`pendingCodes`, `permanentCodes`, `firmwareVersion`, `odometerKm`, `odometerSource`, `userNotes`, `details`) are not documented as accepted; they may be dropped or rejected.
8. **`POST /dtcs/clear-events` does not exist** but is already called by the remote repository after a user clear (H10).
9. **DTC lifecycle fields** are not produced by the backend (H8/H9), and `states`/`ecuByCode`/`odometerKm` are not accepted by `/dtcs/observations`.
10. **404 semantics.** Several existing routes use 404 for "no profile / no data yet". The new client interprets 404 as "endpoint not deployed". New endpoints must use `200 + data: null` for "nothing yet".
11. **Full-document POST/PUT of scans can replace observations** and are not protected by `If-Match` (only the analysis PATCH is). Recommend making observations append-only and adding `If-Match` to PUT.
12. **`count` vs `totalCount`.** `BACKEND_REQUIREMENTS2.md` shows `count`; the vehicle client reads only `totalCount`.
13. **Base URLs hard-coded** in three app clients (vehicle, DTC analysis, generic analysis); only the health clients honour `HEALTH_API_BASE_URL`. Staging cannot be targeted consistently. (App-side fix.)
14. **Timestamps without `Z`.** Some app models serialise `toIso8601String()` without forcing UTC (§2.9). The backend should reject offset-less timestamps rather than assume local time; the app should normalise to UTC. (App-side fix recommended.)
15. **No idempotency support documented** on existing write routes other than the `scan.id` upsert. Retries after timeouts can duplicate sensor batches (`POST /sensors`) unless reading `id`s are enforced unique.
16. **Telemetry routes are implemented but unused**; the health sensors route is the one the app uses for time series. Avoid building features on telemetry until a product decision is made.

---

## 13. App-side integration status

New app code delivered with this document (no existing file modified):

| File | Purpose |
| --- | --- |
| `lib/services/health_backend_api.dart` | `HealthBackendApi` client for N1–N17, O1; `HealthApiException` / `HealthApiErrorKind`; retries, idempotency headers, in-flight de-duplication |
| `lib/models/backend_analysis.dart` | `MultiSessionAnalysisResult`, `RemoteHealthScore`, `HealthScorePoint` tolerant parsers |
| `lib/services/multi_session_aggregator.dart` | `buildMultiSessionPayload` (§6.13) |
| `lib/data/pending_submission_queue.dart` | Persistent offline outbox (`PendingSubmissionQueue`) |

Wired in `AppController` (see §3 "Called today"):

* **Outbox** (`PendingSubmissionQueue`, flushed at start-up, every 5 min, and after each enqueue): trips (N12), odometer (N11), maintenance plan (N9), capabilities (N17), live recordings (N14), and scans whose manual save failed with a network/5xx error (H3).
* **Direct calls:** baseline submit/fetch (N7/N8, from the baseline screen), notifications pull (N15), health score (N4–N6; shown separately from the app's local estimate), multi-session analysis with bounded polling (N1/N2; results cached locally per vehicle).
* **Not wired yet:** N3 (`listAnalyses` — the app shows its local cache), N10, N13, N16 (read-state sync), O1.

When an endpoint is not deployed (`404/405/501`), the app shows an explicit "not available on the server yet" state and keeps outbox items with a 24 h back-off — it never shows simulated results.
