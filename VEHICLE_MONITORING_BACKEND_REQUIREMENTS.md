# Vehicle Monitoring, Smart Alerts and Vehicle Images — Backend Requirements

**Scope:** backend changes needed by `AUTOMATIC_VEHICLE_MONITORING_AND_SMART_ALERTS.md` §7.
**Client:** `lib/services/health_backend_api.dart` (new methods marked below), `lib/controllers/app_controller_monitoring.dart` (callers), `lib/services/vehicle_image_repository.dart`.
**Date:** 2026-12-06.

**None of these endpoints was called against a real server.** The client contract is covered by mocked-HTTP tests only (`test/vehicle_image_customization_test.dart`, `test/app_controller_monitoring_test.dart`). Every endpoint marked **New** is unknown to the deployed backend. Until it exists, the app keeps working locally:
- Requests go through the existing outbox (`PendingSubmissionQueue`).
- `404`/`405`/`501` defers the item for 24 h and never drops it.
- A custom vehicle image is marked "saved on this device only".

This document does **not** redesign the server database. It adds the minimum endpoints and fields on top of the existing `health/vehicles/{vehicleId}/…` family.

## Table of contents

1. [Conventions (shared with the existing API)](#1-conventions-shared-with-the-existing-api)
2. [Authentication, authorisation and isolation](#2-authentication-authorisation-and-isolation)
3. [Endpoint summary](#3-endpoint-summary)
4. [Data objects](#4-data-objects)
5. [Endpoint specifications](#5-endpoint-specifications)
6. [Image upload requirements](#6-image-upload-requirements)
7. [Rate limiting and idempotency](#7-rate-limiting-and-idempotency)
8. [Error codes](#8-error-codes)
9. [Client retry behaviour (for server sizing)](#9-client-retry-behaviour-for-server-sizing)
10. [Rollout order](#10-rollout-order)
11. [Implementation status (Backend, 2026-12-07)](#11-implementation-status-backend-2026-12-07)

---

## 1. Conventions (shared with the existing API)

| Item | Value |
|---|---|
| Base URL | `--dart-define=HEALTH_API_BASE_URL`, default `https://backend-obd.onrender.com/api`. Paths below are relative to `/api`. |
| Vehicle id in paths | `vehicle:<serverVehicleId>`, URL-encoded (`vehicle%3Aveh_123`). The client refuses any other form (`_vehiclePath`). |
| Success envelope | `{"status": true, "data": <object\|array\|null>}`. The `data` key must exist. `204` with an empty body is also accepted. |
| Error envelope | `{"status": false, "messages": [{"code": "...", "message": "...", "field": "..."}], "requestId": "..."}`. `messages[0].message` is shown to the user (Arabic preferred). |
| Status mapping (client) | `404` (no `NOT_FOUND` code) / `405` / `501` → *endpoint unavailable*. `404` + `code: NOT_FOUND` → *resource missing*. `401`/`403` → unauthorised. `400`/`409`/`413`/`422` → validation (not retried). `408`/`429`/`5xx` → retried. |
| Timestamps | ISO-8601 UTC (`2026-12-06T10:15:00.000Z`). |
| JSON | UTF-8; camelCase is canonical. The client also reads snake_case for the fields listed. |
| Headers sent | `Accept: application/json`; `Content-Type: application/json; charset=utf-8` (or `multipart/form-data` for VM10); `Authorization: Bearer <token>` when configured; `Idempotency-Key` where noted. |

## 2. Authentication, authorisation and isolation

- **Reuse the existing scheme.** `Authorization: Bearer <token>` is sent when `HealthApiConfig.bearerToken` is set. There is no login flow in the app yet (`BACKEND_API_REQUIREMENTS.md` §2.5).
- **R-AUTH-1 (ownership):** every endpoint below must check that the authenticated user owns `{vehicleId}`. Otherwise return `403 FORBIDDEN`, or `404 NOT_FOUND` to avoid revealing that the vehicle exists.
- **R-AUTH-2 (isolation):** a body field `vehicleId` (when present) must equal the path vehicle (`409 VEHICLE_ID_MISMATCH`). The client already refuses to send a mismatched body (`_requirePayloadVehicle`).
- **R-AUTH-3 (images):**
  - Custom vehicle images are **private**: never public-bucket URLs, never listable.
  - Downloads use either the authenticated API host, or **signed URLs valid ≤ 15 minutes** that are scoped to one object.
  - The client sends the bearer token only to the API host itself, never to a CDN/storage host (`downloadVehicleImage`).
- **R-AUTH-4 (notifications):**
  - Notification bodies can describe a vehicle's faults and locations of use, so treat them like scan data.
  - Encrypt at rest, and do not send them to third-party analytics.
- **Audit:** log `vehicleId`, endpoint and result for every write. Do not log image bytes, tokens or notification bodies.

## 3. Endpoint summary

| ID | Method | Path (under `/api`) | Purpose (spec §7 item) | Status | Client method | Called by the app today |
|---|---|---|---|---|---|---|
| VM1 | POST | `/health/vehicles/{v}/scans` | Automatic diagnostic session submission; newly detected fault recording | **Existing — Requires Modification** (H3) | `RemoteHealthRecordRepository.saveScanConfirmed` (via outbox kind `scan`) | Yes: automatically, only when the 60-second scan finds a change |
| VM2 | GET | `/health/vehicles/{v}/notifications?since=` | Vehicle notification history (read) | **Existing in client, New on server** (N15), schema extended | `getNotifications` | Yes: on vehicle selection and after scans |
| VM3 | POST | `/health/vehicles/{v}/notifications` | Vehicle notification history (store locally detected alerts) | **New** | `submitNotification` | Yes: via outbox for every local alert that was accepted |
| VM4 | PATCH | `/health/vehicles/{v}/notifications/{id}` | Notification read status (single) | **Existing in client, New on server** (N16), body extended | `markNotificationRead`, `updateNotificationState` | No (VM5 is used) |
| VM5 | PATCH | `/health/vehicles/{v}/notifications` | Notification read / acknowledged / resolved status (bulk) | **New** | `updateNotificationStates` | Yes: via outbox on read, acknowledge or resolve |
| VM6 | GET | `/health/vehicles/{v}/notification-preferences` | Notification preferences (read) | **New** | `getNotificationPreferences` | No (reserved for multi-device) |
| VM7 | PUT | `/health/vehicles/{v}/notification-preferences` | Notification preferences (save) | **New** | `putNotificationPreferences` | Yes: via outbox, 3 s after a change |
| VM8 | GET | `/health/vehicles/{v}/alert-thresholds` | Vehicle-specific alert thresholds (manufacturer specs plus the user's saved values) | **New** | `getAlertThresholds` | Yes: once per vehicle per app session |
| VM9 | PUT | `/health/vehicles/{v}/alert-thresholds` | Save the user's thresholds | **New** | `putAlertThresholds` | Yes: via outbox when the user saves or resets |
| VM10 | PUT | `/health/vehicles/{v}/image` | Vehicle image upload **and** update (replace) | **New** | `uploadVehicleImage` | Yes: via outbox after the user picks an image |
| VM11 | GET | `/health/vehicles/{v}/image` | Custom vehicle image retrieval (metadata + short-lived URL) | **New** | `getVehicleImage` (+ `downloadVehicleImage`) | Yes: on vehicle selection, at most every 6 h |
| VM12 | DELETE | `/health/vehicles/{v}/image` | Restore the default API image | **New** | `deleteVehicleImage` | Yes: via outbox after "Restore default image" |

**Reused without change:**
- `GET /health/vehicles/{v}/scans` (H1) for history, and H4 for attaching the AI analysis to a session.
- `POST /api/analyze/dtc` for the detailed fault analysis, which runs **after** local alerts and never before.

The default vehicle photo still comes from Wikimedia Commons in the client (`VehicleImageService`). The backend does **not** need to store default images.

## 4. Data objects

### 4.1 `VehicleNotification`

The same object is used by VM2 (response items) and VM3 (request body). Fields marked † are **new** compared with `BACKEND_API_REQUIREMENTS.md` §10.

| Field | Type | Req. | Validation / meaning |
|---|---|---|---|
| `id` | string | yes | ≤ 200 chars. Client-generated for local alerts. Unique per `(vehicleId, id)`. |
| `vehicleId` | string | yes | Must equal the path vehicle. |
| `type` | enum | yes | `newFault, recurringFault, criticalFault, faultStatusChanged†, highCoolantTemp, highOilTemp†, lowBatteryVoltage, highBatteryVoltage, chargingSystemSuspected, lowFuel†, abnormalReading, maintenanceUpcoming, maintenanceOverdue, deviceDisconnected, vehicleCommunicationLost, healthScoreDropped, baselineDeviation`. Unknown types are ignored by the client. |
| `severity` | enum | yes | `critical, high, medium, low, info`. |
| `title` | string | yes | ≤ 200 chars. |
| `body` | string | yes | ≤ 2000 chars. |
| `createdAt` | ISO-8601 | yes | Detection time; must not be more than 5 minutes in the future (`422`). |
| `dedupeKey` | string | yes | Stable condition key, e.g. `fault:critical:P0217`, `sensor:coolant_high`. |
| `origin` | enum | yes | `local` for VM3; the server emits `backend`. |
| `read` | bool | no | Default `false`. |
| `link` | object | no | `{kind: fault\|sensor\|session\|maintenance\|device\|baseline\|healthScore, ref: string}`. |
| `conditionKey` † | string | no | Groups the escalation and recovery of one condition (`coolant`, `dtc:P0217`). |
| `dtcCode` † | string | no | `^[PCBU][0-9A-F]{4}$`. |
| `system` † | string | no | Affected vehicle system (display text, ≤ 100). |
| `recommendation` † | string | no | ≤ 500. |
| `sensorValue` † | number | no | Finite. |
| `sensorUnit` † | string | no | ≤ 16. |
| `odometerKm` † | number | no | ≥ 0. |
| `acknowledgedAt` † | ISO-8601 | no | User acknowledged a critical alert. |
| `resolvedAt` † | ISO-8601 | no | The condition was confirmed to have cleared. |
| `resolutionNote` † | string | no | ≤ 300. |

### 4.2 `NotificationPreferences`

Request body of VM7, response of VM6.

| Field | Type | Req. | Validation |
|---|---|---|---|
| `vehicleId` | string | yes | = path vehicle |
| `enabledTypes` | object `{type: bool}` | yes | Keys from the §4.1 enum. Unknown keys are ignored and stored as-is. |
| `autoDtcScan` | bool | yes | 60-second automatic fault scan |
| `sensorMonitoring` | bool | yes | Critical-sensor monitoring |
| `backgroundMonitoring` | bool | yes | Android foreground-service monitoring |
| `delivery.systemNotifications` | bool | yes | |
| `delivery.sound` | bool | yes | |
| `delivery.vibration` | bool | yes | |
| `delivery.minSystemSeverity` | enum | yes | severity enum |
| `delivery.reminderMinutes` | int \| null | yes | `null` or one of 5, 10, 15, 30 |
| `updatedAt` | ISO-8601 | yes | Last-writer-wins: ignore older than stored (return `200` with the stored copy). |

### 4.3 `AlertThresholds`

Bounds are enforced identically by the client (`AlertThresholds.ranges`).

| Field | Unit | Allowed range | Default (generic) |
|---|---|---|---|
| `coolantWarnC` | °C | 90–125 | 105 |
| `coolantHighC` | °C | 95–130 | 112 |
| `coolantCriticalC` | °C | 100–140 | 120 |
| `lowBatteryRestingV` | V | 10.5–12.6 | 11.8 |
| `criticalBatteryRestingV` | V | 9.5–12.2 | 11.0 |
| `chargingLowRunningV` | V | 12.0–13.8 | 13.0 |
| `highVoltageV` | V | 14.4–16.5 | 15.2 |
| `lowFuelPct` | % | 3–40 | 15 |
| `criticalFuelPct` | % | 1–25 | 7 |
| `oilTempHighC` | °C | 100–160 | 135 |
| `oilTempCriticalC` | °C | 110–180 | 150 |
| `overRevRpm` | rpm | 3000–10000 | 6500 |

**Ordering rules** (`422 THRESHOLD_ORDER` when violated):
- `coolantWarnC < coolantHighC < coolantCriticalC`
- `criticalFuelPct < lowFuelPct`
- `oilTempHighC < oilTempCriticalC`
- `criticalBatteryRestingV < lowBatteryRestingV`
- `chargingLowRunningV < highVoltageV`

All fields are optional in a threshold object. Missing means "use the next source", in this order: user, then manufacturer, then generic.

### 4.4 `VehicleImage` (VM10/VM11 response `data`)

| Field | Type | Req. | Meaning |
|---|---|---|---|
| `vehicleId` | string | yes | = path vehicle. The client rejects a mismatch. |
| `source` | `custom` \| `default` | yes | `default` = no custom image stored. |
| `customImageUrl` | https URL \| null | when `custom` | Signed or authenticated URL. **`http:` is rejected by the client.** |
| `urlExpiresAt` | ISO-8601 | recommended | Expiry of a signed URL. |
| `version` | string | yes for `custom` | Monotonic, e.g. an incrementing number or ETag. |
| `sha256` | hex string | yes for `custom` | SHA-256 of the **stored bytes**. The client verifies downloads and upload confirmations against it. |
| `contentType` | string | yes for `custom` | `image/jpeg` |
| `sizeBytes` | int | yes for `custom` | |
| `width`, `height` | int | yes for `custom` | |
| `updatedAt` | ISO-8601 | yes | |

## 5. Endpoint specifications

### VM1. Automatic diagnostic session — `POST /health/vehicles/{v}/scans` — **Existing, Requires Modification**

- **Purpose:** automatic diagnostic session submission and newly detected fault recording. It reuses the existing scan endpoint; there is **no new fault endpoint**.
- **When it is sent:**
  - The app scans every 60 s while connected and the vehicle responds.
  - It submits a session **only when the fault set or a fault's state changed** compared with the last saved snapshot for that vehicle. A new code, a cleared code, or pending → confirmed → permanent all count.
  - Unchanged scans create nothing.
  - Delivery is through the outbox (kind `scan`, item id `scan:<scanId>`), with automatic retries.
- **Authentication / authorisation:** §2 (R-AUTH-1, R-AUTH-2). The VIN in `vehicleSnapshot` must match the registered vehicle (`409 VIN_MISMATCH`).
- **Request body:**
  - `BACKEND_API_REQUIREMENTS.md` H3 (`DiagnosticScanSession` + `vehicleSnapshot` + `sensorReadings`) **plus the following, which the server must accept and store**:

| Field | Type | Req. | Validation |
|---|---|---|---|
| `mode` | enum | yes | Automatic sessions use the existing value **`dtcScan`**. No new enum value is needed. |
| `rawRecords[].command` | string | yes | Automatic sessions send `AUTO 03/07/0A` (firmware v2) or `AUTO 03` (legacy). Accept the `AUTO ` prefix as read-only; it is never a write command. |
| `details.trigger` | `"automatic"` | yes (auto) | Distinguishes automatic from user-started scans. |
| `details.intervalSeconds` | int | yes (auto) | 60 |
| `details.modes` | string[] | yes (auto) | Subset of `03`, `07`, `0A` actually read. |
| `details.changes.appeared` | string[] | yes (auto) | DTCs new versus the previous automatic snapshot. |
| `details.changes.resolved` | string[] | yes (auto) | DTCs no longer reported. |
| `details.changes.statusChanges` | `{code, from, to}[]` | yes (auto) | `from`/`to` ∈ `stored, pending, confirmed, permanent, intermittent, historical, unknown`. |
| `details.dtcs` | object[] | yes (auto) | `{code, state, sourceMode, ecuId}` per code and ECU. |
| `notes` | string | yes | ≤ 2000. Automatic sessions state that they are read-only and why they were saved. |
| `odometerKm` | number \| null | no | Latest known odometer (ECU PID A6 or manual). `null` when unknown; never estimated. |

- **Server-side requirements:**
  - **(a) Idempotency:** `id` is the upsert key (unique per `(vehicleId, id)`). A repeated POST with the same `id` updates the session and never duplicates it.
  - **(b) Fault recording:** update the vehicle's DTC lifecycle (first seen / last seen / active / resolved / recurrence count, H8/H9) from `dtcCodes`, `pendingCodes`, `permanentCodes` and `details.changes` **in the same transaction**. The app does not call H9 remotely.
  - **(c) Read-only:** keep enforcing it; reject any command that clears codes (`04`, `14`, `DTCCLR`) with `422 NOT_READ_ONLY`.
- **Response:** `201` (new) / `200` (update), `data` = the stored session. `id`, `vehicleId` and `vin` must be echoed exactly; the client verifies them.
- **Errors:** `400 VALIDATION`, `409 VIN_MISMATCH | VEHICLE_ID_MISMATCH`, `413 PAYLOAD_TOO_LARGE` (≤ 512 KB), `422 NOT_READ_ONLY | FUTURE_TIMESTAMP`, `429`, `5xx`.
- **Rate limit:** at most 1 session per vehicle per 30 s (the client sends at most 1 per 60 s, and only on change). Respond `429` with `Retry-After`.

**Example request** (abridged; common fields as in H3):

```json
{
  "id": "scan-1765016100000000",
  "vehicleId": "vehicle:veh_123",
  "mode": "dtcScan",
  "status": "completed",
  "readOnly": true,
  "startedAt": "2026-12-06T10:15:00.000Z",
  "completedAt": "2026-12-06T10:15:00.000Z",
  "vin": "1HGCM82633A004352",
  "dtcCodes": ["P0217"],
  "pendingCodes": [],
  "permanentCodes": [],
  "odometerKm": 120500,
  "odometerSource": "ecu",
  "rawRecords": [{ "id": "raw-1765016100000000-dtc", "command": "AUTO 03/07/0A", "rawResponse": "OBDH 03: 7E8 04 43 01 02 17", "decodedSummary": "P0217", "recordedAt": "2026-12-06T10:15:00.000Z", "source": "ecu", "quality": "good" }],
  "details": {
    "trigger": "automatic",
    "intervalSeconds": 60,
    "modes": ["03", "07", "0A"],
    "changes": { "appeared": ["P0217"], "resolved": [], "statusChanges": [] },
    "dtcs": [{ "code": "P0217", "state": "stored", "sourceMode": "03", "ecuId": "7E8" }]
  },
  "notes": "فحص تلقائي دوري (قراءة فقط) — حُفظ لأن الأعطال تغيّرت عن الفحص السابق. لم يُنفَّذ أي مسح أو برمجة.",
  "vehicleSnapshot": { "vin": "1HGCM82633A004352", "vehicle_name": "Family car" },
  "sensorReadings": []
}
```

**Example response** (`201`): `{"status": true, "data": { "id": "scan-1765016100000000", "vehicleId": "vehicle:veh_123", "vin": "1HGCM82633A004352", "updatedAt": "2026-12-06T10:15:01.204Z", "...": "..." }}`

### VM2. Notification history — `GET /health/vehicles/{v}/notifications?since=` — **New on server** (N15), schema extended

- **Auth:** §2.
- **Query:**
  - `since` (ISO-8601, optional): items with `createdAt > since` **or** whose state changed after `since`.
  - `limit` (1–200, default 100).
- **Response:** `data` = array of §4.1 objects, or `{items: [...]}`.
  - Include items stored through VM3, so a second device sees the same history.
  - Include their latest `read`, `acknowledgedAt` and `resolvedAt`.
  - Server-generated items use `origin: "backend"`.
- **Server-generated types:** only those needing server data, i.e. `healthScoreDropped` and `baselineDeviation` (see `BACKEND_API_REQUIREMENTS.md` §10). **Do not** re-generate the local alert types, because the app already detects them on the device.
- **Errors:** `400 INVALID_SINCE`, `403`, `404 NOT_FOUND`, `429`.

### VM3. Store a locally detected alert — `POST /health/vehicles/{v}/notifications` — **New**

- **Purpose:** save the alert in the vehicle notification history (spec §2, "Save the alert in the vehicle notification history").
  - The app shows and sounds the alert **before** calling this endpoint; critical alerts never wait for the network.
- **Auth:** §2. **Headers:** `Idempotency-Key: notification:<id>` (required).
- **Body:** §4.1 with `origin: "local"`. Required fields: `id, vehicleId, type, severity, title, body, createdAt, dedupeKey, origin`.
- **Validation:**
  - enums as listed;
  - lengths as in §4.1;
  - `vehicleId` = path;
  - reject `origin: "backend"` (`422`).
- **Response:** `201` with `data` = the stored object. If the same `(vehicleId, id)` already exists, return `200` with the existing object and no change.
- **Errors:** `400 VALIDATION`, `409 VEHICLE_ID_MISMATCH`, `413` (> 16 KB), `422 INVALID_ORIGIN | FUTURE_TIMESTAMP`, `429`.

Example:

```json
POST /api/health/vehicles/vehicle%3Aveh_123/notifications
Idempotency-Key: notification:fault-critical:vehicle:veh_123:scan-1765016100000000:P0217

{
  "id": "fault-critical:vehicle:veh_123:scan-1765016100000000:P0217",
  "vehicleId": "vehicle:veh_123",
  "type": "criticalFault",
  "severity": "critical",
  "title": "عطل حرج: P0217",
  "body": "صُنّف الكود P0217 (حالة ارتفاع حرارة المحرك) عطلاً حرجاً وظهر لأول مرة في هذا الفحص. راجع تفاصيله في أقرب وقت.",
  "createdAt": "2026-12-06T10:15:00.000Z",
  "read": false,
  "dedupeKey": "fault:critical:P0217",
  "origin": "local",
  "link": { "kind": "fault", "ref": "P0217" },
  "conditionKey": "dtc:P0217",
  "dtcCode": "P0217",
  "system": "نظام تبريد المحرك",
  "recommendation": "أوقف المركبة في مكان آمن وأطفئ المحرك في أقرب فرصة، ولا تواصل القيادة قبل الفحص.",
  "odometerKm": 120500
}
```

Response: `{"status": true, "data": { "id": "fault-critical:vehicle:veh_123:scan-1765016100000000:P0217", "...": "..." }}`

### VM4. Single notification state — `PATCH /health/vehicles/{v}/notifications/{id}` — **New on server** (N16), body extended

- **Auth:** §2. Idempotent (the client may retry).
- **Body** (all optional; at least one required):
  - `read` (bool);
  - `acknowledgedAt` (ISO-8601);
  - `resolvedAt` (ISO-8601).
- **Rules:**
  - Fields only move forward: `read` false → true; timestamps set once, and the earliest value wins.
  - Never clear a field because it is absent.
- **Response:** `200` with the updated §4.1 object, or `204`.
- **Errors:** `400`, `404 NOT_FOUND` (unknown id for this vehicle), `422`.

### VM5. Bulk notification state — `PATCH /health/vehicles/{v}/notifications` — **New**

- **Purpose:** one request for "mark all as read", plus acknowledgement and recovery events. The client groups changes per vehicle.
- **Auth:** §2. Idempotent.
- **Body:** `{"updates": [{"id": string, "read"?: bool, "acknowledgedAt"?: ISO, "resolvedAt"?: ISO}, ...]}`.
  - 1–200 items; the client splits larger batches.
- **Rules:**
  - As VM4, per item.
  - Unknown ids are **skipped**, not an error. A locally generated alert may not have reached VM3 yet; the client sends VM3 first in FIFO order, but tolerate the race.
- **Response:** `200`, `data = {"updated": int, "skipped": [ids]}`.
- **Errors:** `400 VALIDATION` (empty or > 200, bad timestamps), `413`, `429`.

```json
PATCH /api/health/vehicles/vehicle%3Aveh_123/notifications
{ "updates": [
  { "id": "live-coolant-critical:vehicle:veh_123:1765016400000000:12", "read": true, "acknowledgedAt": "2026-12-06T10:21:05.000Z" },
  { "id": "fault-critical:vehicle:veh_123:scan-1765016100000000:P0217", "read": true, "resolvedAt": "2026-12-06T11:02:00.000Z" }
] }
```

### VM6 / VM7. Notification preferences — `GET` / `PUT /health/vehicles/{v}/notification-preferences` — **New**

- **Auth:** §2.
- **VM7 body:** §4.2. Validate the enums; `reminderMinutes` ∈ {null, 5, 10, 15, 30}.
- **Behaviour:** upsert per vehicle; last-writer-wins by `updatedAt`. The client sends a debounced PUT (3 s) through the outbox (item id `notification-preferences:<v>`, the latest wins).
- **VM6 response:** §4.2, or `data: null` when nothing is stored.
- **Errors:** `400 VALIDATION`, `409 VEHICLE_ID_MISMATCH`, `429`.

### VM8 / VM9. Vehicle-specific alert thresholds — `GET` / `PUT /health/vehicles/{v}/alert-thresholds` — **New**

- **Purpose:** "use vehicle-specific thresholds and manufacturer specifications whenever available" (spec §2), and sync the user's own thresholds.
- **VM8 response** (`data`, or `null` when nothing is known):

```json
{
  "vehicleId": "vehicle:veh_123",
  "manufacturerThresholds": { "coolantHighC": 116, "coolantCriticalC": 124, "oilTempHighC": 140 },
  "manufacturerSource": "Honda service manual 2020 Accord 2.0T",
  "userThresholds": { "lowFuelPct": 20 },
  "updatedAt": "2026-12-06T09:00:00.000Z"
}
```

- `manufacturerThresholds`: §4.3. Only values backed by a documented source; never guessed. Omit unknown fields.
- `userThresholds`: §4.3, or `null`.
- **Client precedence:** user, then manufacturer, then generic. Out-of-range values and inconsistent orderings are ignored by the client per group, so send only validated data.
- **VM9 body:** `{"vehicleId": "...", "userThresholds": {…} | null, "updatedAt": ISO}`. `null` resets to manufacturer or generic values.
- **Validation:** §4.3 ranges and ordering (`422 THRESHOLD_ORDER | THRESHOLD_RANGE`).
- **Errors:** `400`, `409 VEHICLE_ID_MISMATCH`, `422`, `429`.

### VM10. Upload or update vehicle image — `PUT /health/vehicles/{v}/image` — **New**

- **Purpose:** vehicle image upload **and** vehicle image update. PUT replaces the current custom image.
- **Auth:** §2 (R-AUTH-1, R-AUTH-3).
- **Headers:**
  - `Content-Type: multipart/form-data; boundary=…`;
  - `Idempotency-Key: vehicle-image:<vehicleId>:<sha256>` (required).
- **Multipart fields:**

| Field | Type | Req. | Validation |
|---|---|---|---|
| `image` | file | yes | `filename="vehicle.jpg"`, part content type `image/jpeg`. See §6. |
| `sha256` | text | yes | 64 lowercase hex chars; must equal SHA-256 of the received bytes (`422 HASH_MISMATCH`). |

- **Response:** `200`, `data` = §4.4 with `source: "custom"` and **`sha256` equal to the uploaded hash**. The client rejects a confirmation whose hash differs and retries later.
- **Errors:**
  - `400 VALIDATION` (missing part);
  - `409 VEHICLE_ID_MISMATCH`;
  - `413 IMAGE_TOO_LARGE` (> 2 MB);
  - `415 UNSUPPORTED_MEDIA_TYPE`;
  - `422 HASH_MISMATCH | IMAGE_DIMENSIONS | IMAGE_DECODE_FAILED`;
  - `429`;
  - `5xx`.
- **Idempotency:** same key and same bytes → `200` with the stored object, no new version.

Example response:

```json
{ "status": true, "data": {
  "vehicleId": "vehicle:veh_123",
  "source": "custom",
  "customImageUrl": "https://storage.example.com/vehicle-images/7f3a….jpg?X-Expires=900&X-Signature=…",
  "urlExpiresAt": "2026-12-06T10:30:00.000Z",
  "version": "4",
  "sha256": "9b2f6c0e8d1a…",
  "contentType": "image/jpeg",
  "sizeBytes": 184233,
  "width": 1280,
  "height": 720,
  "updatedAt": "2026-12-06T10:15:02.000Z"
} }
```

### VM11. Get vehicle image — `GET /health/vehicles/{v}/image` — **New**

- **Purpose:** custom vehicle image retrieval (multi-device sync). The client calls it at most once per vehicle every 6 h.
- **Auth:** §2.
- **Response:**
  - `200` with §4.4;
  - `source: "default"` with `customImageUrl: null` when there is no custom image;
  - or `404` with `code: NOT_FOUND`, which the client treats as "no custom image".
- **Download of `customImageUrl`:**
  - HTTPS only;
  - `Content-Type: image/jpeg`;
  - `Cache-Control: private, max-age=900`;
  - the bytes must hash to `sha256` (the client verifies, and discards on mismatch).
  - If the URL is on the API host, it must accept the same bearer token. A signed URL on another host must work without it.
- **Errors:** `403`, `429`, `5xx`.

### VM12. Restore default image — `DELETE /health/vehicles/{v}/image` — **New**

- **Purpose:** restoration of the default API image.
- **Auth:** §2. Idempotent.
- **Behaviour:** delete the custom image (soft-delete is fine) and invalidate signed URLs.
- **Response:** `204` or `200` (`data: null`). The client also treats `404 NOT_FOUND` as success.
- **Errors:** `403`, `429`, `5xx`.

## 6. Image upload requirements

What the client already guarantees (`lib/services/vehicle_image_processing.dart`):
- It decodes and **re-encodes** every image as baseline JPEG (quality 85, reduced stepwise to ≥ 55 if needed).
- Output is ≤ **600 KB** and ≤ **1280 × 720**, cropped to 16:9 by the user.
- **All EXIF/ICC metadata is stripped**: no GPS, no device model.
- It rejects HEIC/HEIF, GIF, unknown formats, inputs > 20 MB, inputs > 40 megapixels and images below 320 × 180.

What the server must enforce anyway (never trust the client):

| Rule | Value | Error |
|---|---|---|
| Max upload size | 2 MB | `413 IMAGE_TOO_LARGE` |
| Accepted type | JPEG only, by **magic bytes** (`FF D8 FF`), not by the declared content type or filename | `415` |
| Decode check | Must fully decode. Reject decompression bombs: decoded pixels ≤ 16 MP | `422 IMAGE_DECODE_FAILED` |
| Dimensions | 320–4096 px per side | `422 IMAGE_DIMENSIONS` |
| Integrity | SHA-256 of bytes = `sha256` field | `422 HASH_MISMATCH` |
| Metadata | Strip all EXIF/XMP/ICC again before storing (defence in depth) | — |
| Storage | Private bucket; object key not derived from user input (use a random id); one current object per vehicle; delete previous versions after 24 h | — |
| Malware | Optional: scan with ClamAV or equivalent before publishing a URL | `422 IMAGE_REJECTED` |
| Content | No user-visible moderation is required. Images are private to the owner. | — |

## 7. Rate limiting and idempotency

| Endpoint | Server limit (per user + vehicle) | Client behaviour | Idempotency |
|---|---|---|---|
| VM1 scans | 2 / min | ≤ 1 / 60 s, only on change | `id` upsert |
| VM2 GET notifications | 30 / min | on vehicle change and after scans | — |
| VM3 POST notification | 60 / min | once per accepted local alert; the alert engine already applies 30 min to 6 h cooldowns per condition, a 5 / 10 min non-critical cap, hysteresis and escalation-only repeats | `Idempotency-Key: notification:<id>` + unique `(vehicleId, id)` |
| VM4/VM5 PATCH state | 60 / min | grouped per change event, ≤ 200 items/request | naturally idempotent (forward-only fields) |
| VM6/VM7 preferences | 10 / min | debounced 3 s, the latest wins | PUT |
| VM8/VM9 thresholds | 10 / min | GET once per session per vehicle; PUT on save | PUT |
| VM10 image upload | 10 / hour | one per user save; the latest replaces queued ones | `Idempotency-Key: vehicle-image:<v>:<sha256>` |
| VM11 image GET | 30 / hour | ≤ 1 per 6 h per vehicle | — |
| VM12 image DELETE | 10 / hour | one per restore | DELETE |

When limited, return **`429` with `Retry-After` in seconds**. The client honours it (capped at 30 s per attempt), then backs off exponentially through the outbox, up to 6 h.

## 8. Error codes

`VALIDATION`, `NOT_FOUND`, `FORBIDDEN`, `VEHICLE_ID_MISMATCH`, `VIN_MISMATCH`, `NOT_READ_ONLY`, `FUTURE_TIMESTAMP`, `INVALID_ORIGIN`, `INVALID_SINCE`, `THRESHOLD_RANGE`, `THRESHOLD_ORDER`, `PAYLOAD_TOO_LARGE`, `IMAGE_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `IMAGE_DECODE_FAILED`, `IMAGE_DIMENSIONS`, `HASH_MISMATCH`, `IMAGE_REJECTED`, `RATE_LIMITED`.

Use the error envelope from §1. `messages[0].message` should be Arabic, because it is shown to the user.

## 9. Client retry behaviour (for server sizing)

All writes in this document go through `PendingSubmissionQueue`, which persists across restarts:

| Server response | Client action |
|---|---|
| `2xx` | Item removed |
| `404`/`405`/`501` (endpoint missing) | Item kept, retried after **24 h**. The image is shown as "saved on this device only". |
| `400`/`409`/`413`/`422` | Item moved to "failed" (visible in the Sync status screen with the server message), not retried automatically |
| `401`/`403`, `5xx`, invalid envelope | Exponential backoff up to 6 h |
| Network error / timeout | Backoff; the current flush stops (the rest would fail too) |

Items with the same id replace each other while pending, so the latest preferences, thresholds or image win.

## 10. Rollout order

1. **VM1 modification** (accept `details.trigger/changes/modes`, the `AUTO ` raw command, DTC lifecycle update). This makes automatic sessions land in health history.
2. **VM3 + VM2 + VM5.** Notification history across devices.
3. **VM8.** Manufacturer thresholds, when a data source exists. Until then, return `data: null`.
4. **VM10–VM12.** Vehicle images.
5. **VM6/VM7, VM9, VM4.** Preference and threshold sync.

Push notifications (FCM/APNs) are **out of scope**. All alerts are generated on the phone, and server-side alerts are polled with VM2.

## 11. Implementation status (Backend, 2026-12-07)

All endpoints VM1–VM12 are implemented: `controllers/health-monitoring.ts`, plus VM1 in `controllers/health.ts`. Tests: `tests/vehicle-monitoring-unit.test.ts` and `tests/vehicle-monitoring-integration.test.ts` (real HTTP + MongoDB). See `TEST_REPORT.md` §M.

Where the Backend differs from, or adds to, the text above:

| Item | Behaviour |
|---|---|
| Image download URL | `customImageUrl` is `…/api/health/vehicles/{v}/image/content?id=&expires=&signature=` on the API host. It works with or without the bearer token, expires after 15 min, and returns `404` as soon as the image is replaced or deleted. Set `PUBLIC_BASE_URL` to the HTTPS API base in production. |
| Minimum image size | **320 × 180**, not 320 per side: §6 conflicts with the app's 16:9 output down to 320 × 180. Maximum 4096 per side and 16 MP. |
| Metadata stripping | EXIF, XMP, ICC and comment segments are removed without re-encoding. For the app's already-clean JPEGs the stored bytes, and so `sha256`, equal the upload. If metadata was present, `sha256` is that of the stored bytes and differs from the upload. |
| Decode check | Structural: every marker segment, the frame header, the tables and the entropy-coded scans up to EOI are walked. No pixel decoder is bundled yet. |
| `manufacturerThresholds` | Always `null`: no documented data source is loaded yet. |
| VM4/VM5 `read: false` | Accepted and ignored (forward-only). The old N16 used to mark the notification unread. |
| VM1 error code | Clearing or modifying commands now return `422 NOT_READ_ONLY` (was `READ_ONLY_VIOLATION`). |
| Ownership | N15/N16 now use the same check as the other VM routes: a vehicle owned by an account returns `403` for anonymous callers and other users. Unowned vehicles stay reachable while the app has no login. |
| Rate limits | As in §7, per user (or anonymous) and vehicle. With `STORE_TYPE=map` they are per server process; use Redis for several instances. |
