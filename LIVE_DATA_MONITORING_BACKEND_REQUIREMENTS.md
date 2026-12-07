# Automatic Live Data and Sensor Anomaly Detection — Backend Requirements

**Scope:** backend changes needed by `AUTOMATIC_LIVE_DATA_AND_ANOMALY_DETECTION.md` §14.
**Client:**
- `lib/services/health_backend_api.dart`: new methods `upsertSensorAnomaly`, `getSensorAnomalies`, `suggestSensorReference`.
- `lib/controllers/app_controller_monitoring.dart`: the callers.
- `lib/services/sensor_anomaly_tracker.dart`: the anomaly records.
**Date:** 2026-12-07.
**Extends:** `VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md` (endpoint ids VM1–VM12) and `BACKEND_API_REQUIREMENTS.md` (H*/N*). Conventions, envelopes, authentication, error mapping and the outbox retry behaviour are **identical** to `VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md` §1, §2, §8 and §9, so they are only summarised here.

**None of these endpoints was called against a real server.** The client contract is covered by mocked-HTTP and fake-port tests only (`test/sensor_anomaly_test.dart`, `test/automatic_live_data_test.dart`, `test/live_data_screen_test.dart`). Until the new endpoints exist, the app keeps working locally:
- Anomaly records stay in local history (100 per vehicle).
- The outbox defers on `404`/`405`/`501` for 24 h and never drops a record.
- Reference ranges fall back to the generic values.

**What is deliberately *not* sent:**
- **No individual live readings.** A sensor anomaly is sent as an *episode* (one record from detection to recovery) with min/max/average aggregates. It is updated on events, and at most once per minute while it stays open.
- **No new channel for raw readings.** Baseline aggregates keep using the existing N7, and recordings the user explicitly saves keep using the existing N14.

Gemini is **never** called by the app. LM3 below is a server endpoint; the server calls Gemini, validates the result and returns numbers. The app clamps them again before use.

## Table of contents

1. [Endpoint summary](#1-endpoint-summary)
2. [Existing endpoint reuse (no change)](#2-existing-endpoint-reuse-no-change)
3. [Required modifications to existing endpoints](#3-required-modifications-to-existing-endpoints)
4. [Data objects](#4-data-objects)
5. [New endpoints](#5-new-endpoints)
6. [Notification integration requirements](#6-notification-integration-requirements)
7. [Vehicle health baseline integration](#7-vehicle-health-baseline-integration)
8. [Historical data access and the AI assistant](#8-historical-data-access-and-the-ai-assistant)
9. [Authentication, authorisation and validation](#9-authentication-authorisation-and-validation)
10. [Rate limiting and idempotency](#10-rate-limiting-and-idempotency)
11. [Error handling](#11-error-handling)
12. [Rollout order](#12-rollout-order)
13. [Implementation status (Backend, 2026-12-07)](#13-implementation-status-backend-2026-12-07)

---

## 1. Endpoint summary

| Id | Method | Path (relative to `/api`) | Spec capability | Status | Client method | Called automatically? |
|---|---|---|---|---|---|---|
| LM1 | PUT | `/health/vehicles/{v}/sensor-anomalies/{anomalyId}` | Sensor anomaly recording; anomaly notification synchronisation | **New** | `upsertSensorAnomaly` (outbox kind `sensorAnomaly`) | Yes: on detection, escalation, persistence and recovery, plus at most one update per minute while an anomaly stays open |
| LM2 | GET | `/health/vehicles/{v}/sensor-anomalies?since=&status=&limit=` | Historical anomaly retrieval; historical sensor behaviour | **New** | `getSensorAnomalies` | Yes: once per vehicle per app session |
| LM3 | POST | `/health/vehicles/{v}/sensor-reference/suggest` | Vehicle-specific sensor thresholds (AI-suggested, server-side Gemini) | **New** | `suggestSensorReference` | Yes: at most once per 30 days per vehicle, and only when VM8 has no manufacturer thresholds and no stored suggestion |
| VM8 | GET | `/health/vehicles/{v}/alert-thresholds` | Vehicle-specific thresholds | **Existing in client (New on server)**, **Requires Modification** (`aiSuggested`) | `getAlertThresholds` | Yes: once per vehicle per app session |
| VM2/VM3 | GET/POST | `/health/vehicles/{v}/notifications` | Anomaly notification synchronisation | **Existing in client (New on server)**, **Requires Modification** (`anomaly`, `relatedConditionKeys`) | `getNotifications`, `submitNotification` | Unchanged cadence |

`{v}` is `vehicle:<serverVehicleId>`, URL-encoded. The client refuses any other form.

## 2. Existing endpoint reuse (no change)

| Existing endpoint | Reused for | Notes |
|---|---|---|
| VM5 `PATCH /health/vehicles/{v}/notifications` | Read / acknowledged / resolved state of anomaly notifications | Recovery of a sensor anomaly calls the existing `resolveCondition`, which already queues a VM5 update. No new state endpoint. |
| VM6/VM7 `.../notification-preferences` | Sensor monitoring preferences | `sensorMonitoring` (bool) now also means **"collect live data automatically"**. The field and its schema are unchanged. Per-type toggles (`enabledTypes.abnormalReading`, `baselineDeviation`, …) apply to anomaly alerts too. |
| VM9 `PUT .../alert-thresholds` | User-adjusted thresholds | Unchanged. User values always win over AI and manufacturer values. |
| VM1 `POST .../scans` (H3) | DTC correlation | Anomaly records carry `relatedScanId` (the `id` of the latest VM1 session) and `relatedDtcs` (codes active at detection time). No change to VM1. |
| N7 `POST .../baseline/collections`, N8 `GET .../baseline` | Baseline comparisons | Unchanged. Drift detection runs on the phone against the reference submitted through N7 (see §7). |
| H11 `GET .../sensors`, N14 `POST .../live-recordings` | Historical sensor behaviour | Unchanged. Recordings are still only sent when the user saves one. |

## 3. Required modifications to existing endpoints

### 3.1 VM8 `GET /health/vehicles/{v}/alert-thresholds`: add `aiSuggested`

When LM3 has produced a suggestion for this vehicle, the server stores it and returns it here, so other devices reuse it without a second Gemini call.

```json
{
  "vehicleId": "vehicle:veh_123",
  "manufacturerThresholds": null,
  "manufacturerSource": null,
  "userThresholds": null,
  "aiSuggested": {
    "vehicleId": "vehicle:veh_123",
    "thresholds": { "coolantWarnC": 108, "coolantHighC": 114, "coolantCriticalC": 122 },
    "ranges": [
      { "sensorKey": "coolant_c", "normalMin": 85, "normalMax": 105, "unit": "°C", "condition": "warm", "confidence": 0.7 }
    ],
    "model": "gemini-x",
    "generatedAt": "2026-12-07T08:00:00.000Z"
  },
  "updatedAt": "2026-12-07T08:00:00.000Z"
}
```

- `aiSuggested` has the same shape as the LM3 response (§5.3). It is optional; snake_case `ai_suggested` is also read.
- **The client never treats `aiSuggested` as manufacturer data.** It is labelled "مقترح بالذكاء الاصطناعي" in the UI. It ranks below `userThresholds` and `manufacturerThresholds` and above the generic defaults.

### 3.2 VM2/VM3 `VehicleNotification`: two optional fields

| Field | Type | Req. | Validation / meaning |
|---|---|---|---|
| `anomaly` | object \| absent | no | `SensorAnomalyDetails` (§4.2). Present on sensor-anomaly alerts. Store as-is and return as-is from VM2. |
| `relatedConditionKeys` | string[] | no | ≤ 20 items, each ≤ 100 chars. Conditions this alert overlaps with (e.g. a P0217 fault alert lists `coolant`, `coolant_rise`; a coolant alert lists `dtc:P0217`). The client uses it to avoid two alerts for one problem. The server only stores it. |

No other change. `type` values are unchanged: sensor anomalies use the existing `abnormalReading`, `highCoolantTemp`, `highOilTemp`, `lowBatteryVoltage`, `highBatteryVoltage`, `chargingSystemSuspected`, `lowFuel` and `baselineDeviation`.

## 4. Data objects

### 4.1 `SensorAnomalyRecord` (LM1 body, LM2 items)

One record is one **episode**: from the moment a condition was confirmed until it recovered.

| Field | Type | Req. | Validation / meaning |
|---|---|---|---|
| `id` | string | yes | ≤ 200 chars. Client-generated: `anomaly:<vehicleId>:<conditionKey>:<microseconds>:<seq>`. Must equal the path `{anomalyId}` (`409 ID_MISMATCH`). |
| `vehicleId` | string | yes | Must equal the path vehicle (`409 VEHICLE_ID_MISMATCH`). |
| `sensorKey` | string | yes | ≤ 64. Live-data key from `HealthSensorKeys` (`coolant_c`, `rpm`, `ltft_pct`, `maf_gps`, `battery_v`, the calculated `boost_kpa`, …). |
| `pid` | int | no | 0–255 (Mode 01 PID), when the anomaly comes from one PID. |
| `conditionKey` | string | yes | ≤ 100. Groups escalation and recovery (`coolant`, `fuel_trim_lean`, `frozen:maf_gps`, `drift:coolant_c|idle|mild`). |
| `anomalyType` | enum | yes | `aboveRange, belowRange, fluctuation, rapidIncrease, rapidDecrease, relationship, frozen, invalid, baselineDeviation, gradualChange`. Unknown values: return `422`, because the client also drops them. |
| `severity` | enum | yes | `critical, high, medium, low, info`: the **current** severity. |
| `maxSeverity` | enum | yes | The highest severity reached in this episode. |
| `status` | enum | yes | `potential, confirmed, persistent, escalated, recovered` (`normal` is never sent). Status only moves forward, except that `escalated` may follow `persistent`. Reject `recovered` → open (`409 STATUS_REGRESSION`). |
| `firstDetectedAt` | ISO-8601 | yes | Confirmation time. Not more than 5 minutes in the future. |
| `lastDetectedAt` | ISO-8601 | yes | ≥ `firstDetectedAt`. |
| `recoveredAt` | ISO-8601 | no | Present when `status = recovered`; ≥ `firstDetectedAt`. |
| `durationSeconds` | int | yes | ≥ 0. Derived; the server may recompute it. |
| `unit` | string | no | ≤ 16. |
| `minValue`, `maxValue`, `averageValue` | number | no | Finite. Aggregates of the readings **after** confirmation. Readings during the "potential" phase are not part of the episode. |
| `valueCount` | int | yes | ≥ 0. Number of readings aggregated (not sent individually). |
| `maxDeviation` | number | no | Largest distance outside the expected range, in `unit`, or in standard deviations for drift. |
| `operatingCondition` | string | no | Arabic label of the operating state at detection (idle, cruise, warm-up, …). |
| `relatedDtcs` | string[] | yes | ≤ 20, each `^[PCBU][0-9A-F]{4}$`. Codes that were active **and** are mapped to this condition. Empty when none. |
| `relatedScanId` | string | no | VM1 session id of the latest scan when the episode started. |
| `notificationIds` | string[] | yes | ≤ 50. Ids of the VM3 notifications this episode produced, in order. |
| `occurrences` | int | yes | ≥ 1. Times the condition was confirmed again in this episode (escalations). |
| `title` | string | no | ≤ 200. Arabic summary of the latest alert. |
| `dedupeKey` | string | no | ≤ 200. Dedupe key of the latest alert (`sensor:coolant_high`). |

### 4.2 `SensorAnomalyDetails` (inside `VehicleNotification.anomaly`)

| Field | Type | Req. | Meaning |
|---|---|---|---|
| `sensorKey` | string | yes | as §4.1 |
| `type` | enum | yes | the `anomalyType` enum from §4.1 |
| `pid` | int | no | |
| `expectedMin`, `expectedMax` | number | no | The range the value was compared with (after applying the threshold source) |
| `previousValue` | number | no | Last accepted reading before this one |
| `baselineValue` | number | no | Baseline mean for this operating condition |
| `deviation` | number | no | Distance outside the range, or σ for baseline items |
| `operatingCondition` | string | no | |
| `relatedDtcs` | string[] | no | |
| `anomalyId` | string | no | `SensorAnomalyRecord.id` this alert belongs to |
| `rangeSource` | enum | no | `user, manufacturer, ai, baseline, generic` |

### 4.3 `SensorReferenceRange` (LM3 response `ranges[]`)

| Field | Type | Req. | Validation |
|---|---|---|---|
| `sensorKey` | string | yes | Live-data key from `HealthSensorKeys` (§4.1). Unknown keys are kept but unused. |
| `normalMin`, `normalMax` | number | at least one | Finite; `normalMin ≤ normalMax`. Ranges that are inverted or have both values missing are **dropped by the client**. |
| `unit` | string | no | Must match the app's unit for that key (°C, kPa, V, %, rpm, g/s, km/h). Convert on the server. |
| `condition` | string | no | `warm`, `idle`, `cruise`, `cold`, … (display only) |
| `confidence` | number | no | 0–1. The client clamps it. |
| `note` | string | no | ≤ 200, Arabic |

`source` is always forced to `ai` by the client, whatever the server sends.

## 5. New endpoints

### LM1. Record or update an anomaly episode — `PUT /health/vehicles/{v}/sensor-anomalies/{anomalyId}` — **New**

- **Semantics:** upsert by `(vehicleId, id)`. The body is the full §4.1 record, and the latest write replaces the stored one. Apply the `status` monotonic rule; when it fails, return `409` and keep the stored copy.
- **When the client sends it** (event-based; `SensorAnomalyTracker._flush`):
  1. A condition is confirmed and a new episode starts.
  2. Severity escalates, or the status changes to `persistent` (still abnormal after 5 minutes).
  3. The condition recovers (`status = recovered`, `recoveredAt` set).
  4. Otherwise, the aggregates of an open episode are sent **at most once per 60 seconds** per episode.

  The outbox item id is `sensor-anomaly:<recordId>`, so a newer payload replaces a pending older one; only the latest is sent.
- **Request:**

```http
PUT /api/health/vehicles/vehicle%3Aveh_123/sensor-anomalies/anomaly%3Avehicle%3Aveh_123%3Acoolant%3A1765098000000000%3A0
Content-Type: application/json; charset=utf-8
Authorization: Bearer <token>
```

```json
{
  "id": "anomaly:vehicle:veh_123:coolant:1765098000000000:0",
  "vehicleId": "vehicle:veh_123",
  "sensorKey": "coolant_c",
  "pid": 5,
  "conditionKey": "coolant",
  "anomalyType": "aboveRange",
  "severity": "critical",
  "maxSeverity": "critical",
  "status": "escalated",
  "firstDetectedAt": "2026-12-07T09:00:00.000Z",
  "lastDetectedAt": "2026-12-07T09:06:10.000Z",
  "durationSeconds": 370,
  "unit": "°C",
  "minValue": 113,
  "maxValue": 124,
  "averageValue": 118.6,
  "valueCount": 74,
  "maxDeviation": 19,
  "operatingCondition": "قيادة ثابتة",
  "relatedDtcs": ["P0217"],
  "relatedScanId": "scan_auto_1765097940000",
  "notificationIds": ["n_1765098000000_coolant_high", "n_1765098240000_coolant_critical"],
  "occurrences": 2,
  "title": "حرارة المحرك حرجة",
  "dedupeKey": "sensor:coolant_critical"
}
```

- **Response:** `200` with `data` = the stored record, or `204`. The client ignores the body.
- **Errors:** `400 VALIDATION`, `403`, `404 NOT_FOUND` (vehicle), `409 VEHICLE_ID_MISMATCH | ID_MISMATCH | STATUS_REGRESSION`, `413 PAYLOAD_TOO_LARGE` (> 16 KB), `422 VALIDATION | FUTURE_TIMESTAMP`, `429`.

### LM2. Anomaly history — `GET /health/vehicles/{v}/sensor-anomalies?since=&status=&limit=` — **New**

- **Query:**

| Param | Type | Default | Validation |
|---|---|---|---|
| `since` | ISO-8601 | none | Records with `lastDetectedAt ≥ since` (`400 INVALID_SINCE`) |
| `status` | enum | all | `open` (potential / confirmed / persistent / escalated) or one §4.1 status |
| `limit` | int | 100 | 1–500 |

- **Order:** `firstDetectedAt` descending.
- **Response:** `{"status": true, "data": [SensorAnomalyRecord, …]}`. An empty array means no history.
- **Client merge rule:** records are added to local history by `id` and never replace a local record. A record that is still *open* on the server is shown as **recovered** on this phone, because this phone has no live readings proving it is still abnormal. The client drops records for another vehicle and malformed records.
- **Errors:** `400 INVALID_SINCE | VALIDATION`, `403`, `404`, `429`.

### LM3. AI-suggested reference ranges — `POST /health/vehicles/{v}/sensor-reference/suggest` — **New**

- **Purpose:** the spec allows Gemini to *suggest* the normal, abnormal and critical values for a vehicle, which are then saved and compared. This endpoint is where that happens: **on the server**.
- **When the client calls it:**
  - only after VM8 returned no `manufacturerThresholds` and no `aiSuggested`;
  - at most once per 30 days per vehicle (stored `fetchedAt` on the phone);
  - with a 120 s timeout (the existing `analysisTimeout`).
- **Request:**

```http
POST /api/health/vehicles/vehicle%3Aveh_123/sensor-reference/suggest
Idempotency-Key: sensor-reference:vehicle:veh_123
```

```json
{
  "vehicleId": "vehicle:veh_123",
  "supportedSensors": ["coolant_c", "engine_load_pct", "intake_air_c", "ltft_pct", "maf_gps", "map_kpa", "rpm", "speed_kph", "stft_pct", "throttle_pct"],
  "protocol": "can"
}
```

- **Server responsibilities:**
  1. Load the vehicle profile it already stores (make, model, year, engine, fuel type). **The app does not send VIN or identity data in this body.**
  2. Ask Gemini (server-side key) for warm-engine normal ranges and alert thresholds, for `supportedSensors` only.
  3. **Validate before returning:**
     - `thresholds` keys must be from `AlertThresholds` (`VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md` §4.3) and respect its allowed ranges and ordering rules;
     - drop `lowFuelPct` and `criticalFuelPct` (the client drops them anyway);
     - ranges must follow §4.3.
  4. Never present the result as manufacturer data. Do not fill `manufacturerThresholds` from it.
  5. Store the validated result and return it from VM8 as `aiSuggested` (§3.1).
- **Response `data`** (or `data: null` when nothing reliable can be suggested):

```json
{
  "vehicleId": "vehicle:veh_123",
  "thresholds": {
    "coolantWarnC": 108, "coolantHighC": 114, "coolantCriticalC": 122,
    "oilTempHighC": 138, "oilTempCriticalC": 150,
    "chargingLowRunningV": 13.2, "highVoltageV": 15.0
  },
  "ranges": [
    { "sensorKey": "coolant_c", "normalMin": 85, "normalMax": 105, "unit": "°C", "condition": "warm", "confidence": 0.7 },
    { "sensorKey": "rpm", "normalMin": 650, "normalMax": 850, "unit": "rpm", "condition": "idle", "confidence": 0.6 },
    { "sensorKey": "ltft_pct", "normalMin": -8, "normalMax": 8, "unit": "%", "condition": "warm", "confidence": 0.6 }
  ],
  "model": "gemini-x",
  "generatedAt": "2026-12-07T08:00:00.000Z"
}
```

- **Client safety clamps** (`AlertThresholds.fromAiSuggestion`, applied even after server validation): an AI value can make an alert **earlier** within the allowed range, but can only make it **later** by a small margin:

| Threshold | Max loosening vs generic |
|---|---|
| `coolantWarnC` / `coolantHighC` / `coolantCriticalC` | +5 / +6 / +5 °C |
| `oilTempHighC` / `oilTempCriticalC` | +5 / +5 °C |
| `highVoltageV` | +0.3 V |
| `chargingLowRunningV` | −0.4 V |
| `lowBatteryRestingV` / `criticalBatteryRestingV` | −0.3 / −0.5 V |
| `lowFuelPct` / `criticalFuelPct` | ignored |

- **Errors:** `400`, `403`, `404`, `409 VEHICLE_ID_MISMATCH`, `422 VALIDATION`, `429`, `503 AI_UNAVAILABLE` (retry later). A response whose `vehicleId` differs from the path is rejected by the client.

## 6. Notification integration requirements

- **Single source of truth:** every anomaly alert is a normal `VehicleNotification`. It is created by the existing `NotificationCenter`, posted through the existing VM3 outbox, and its state goes through VM5. There is no separate anomaly notification channel, and the server must not create one.
- **Linking:** `VehicleNotification.anomaly.anomalyId` → `SensorAnomalyRecord.id`, and `SensorAnomalyRecord.notificationIds` → notification ids. Store both as given; neither side is authoritative for the other.
- **Recovery:**
  - When an episode recovers, the client resolves the notification condition, which sends VM5 with `resolvedAt`.
  - It then sends LM1 with `status = recovered`.
  - The two requests can arrive in either order.
- **Duplicates:** the client already suppresses a sensor alert when an active DTC alert covers the same condition, and the reverse (`relatedConditionKeys`). The server must not "fix" this by generating its own sensor alerts from LM1 records.
- **Severity mapping:** unchanged (`critical, high, medium, low, info`). Critical anomalies are audible on the phone; the server does not push them (FCM/APNs remain out of scope).

## 7. Vehicle health baseline integration

- **Gradual degradation:** the phone compares its current per-sensor, per-operating-condition aggregates with the **reference it last submitted through N7** (`lastSubmittedReference`, frozen at submission).
  - It needs ≥ 2 reference days and ≥ 100 samples per group on both sides (reference and current).
  - It flags groups whose mean moved ≥ 2.5 σ.
  - The result is an LM1 record with `anomalyType = gradualChange`, `conditionKey = drift:<sensorKey>|<operatingCondition>|<ambientBand>`, and a `low` severity `baselineDeviation` notification.
- **No new baseline endpoint is needed.** N8 keeps serving the server comparison; the client drift check is complementary and runs at most every 5 minutes.
- **Server side (optional, recommended):** when computing N8 deviations, the server may include LM1 `gradualChange` records in the comparison context. It must not double-count them as new notifications.

## 8. Historical data access and the AI assistant

The AI assistant (`AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md` §9.1) should add one retrieval source:

| # | Source | Retrieve | Data behind it |
|---|---|---|---|
| 14 | Sensor anomaly history | per episode: sensor, type, severity / maxSeverity, status, first / last / recovered dates, duration, min / max / average, operating condition, related DTCs and scan id | LM1 store (`GET` LM2 semantics) |

Retrieval rules:
- Only records of `{vehicleId}`.
- Prefer open records and the last 90 days.
- Label values as **aggregates of an episode, not continuous logs**.
- Never present an AI-suggested range as a manufacturer specification. When an answer depends on one, say so.

Notifications that the user attaches in the assistant already carry `anomaly` (§3.2), so no assistant endpoint changes.

## 9. Authentication, authorisation and validation

- **R-AUTH-1..2** from `VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md` §2 apply unchanged:
  - the authenticated user must own `{vehicleId}`;
  - any body `vehicleId` must equal the path vehicle (the client refuses to send a mismatched body).
- **R-AUTH-5 (anomaly privacy):**
  - Anomaly episodes reveal when and how a vehicle was driven. Treat them like scan data: encrypt at rest, keep them out of third-party analytics, and use a retention policy aligned with scans.
  - Do not log record bodies. Log only `vehicleId`, `id`, `status` and the result.
- **R-AUTH-6 (Gemini):**
  - The Gemini key lives only on the server.
  - Send Gemini the vehicle profile and sensor keys only: no user identity, no VIN beyond what the existing assistant policy allows (WMI and last 4), no location.
- **Validation summary:**
  - §4.1 and §4.3 field rules;
  - body ≤ 16 KB;
  - `relatedDtcs` and `notificationIds` lengths;
  - timestamps no more than 5 minutes in the future;
  - `lastDetectedAt ≥ firstDetectedAt`;
  - `recoveredAt` only with `status = recovered`.

## 10. Rate limiting and idempotency

| Endpoint | Server limit (per user + vehicle) | Client behaviour | Idempotency |
|---|---|---|---|
| LM1 PUT anomaly | 60 / min | Events plus ≤ 1 update / 60 s per open episode; the outbox keeps only the latest payload per id | PUT upsert by `(vehicleId, id)`, naturally idempotent (no `Idempotency-Key` header is sent) |
| LM2 GET anomalies | 30 / min | Once per vehicle per app session | none (read only) |
| LM3 POST suggest | 5 / day | ≤ 1 per 30 days per vehicle, only without manufacturer thresholds or a stored suggestion | `Idempotency-Key: sensor-reference:<v>`: return the stored result for repeats within 24 h |
| VM8 GET thresholds | unchanged (10 / min) | once per vehicle per app session | none (read only) |

When limited, return **`429` with `Retry-After`**. The client honours it (capped at 30 s per attempt), then backs off exponentially through the outbox, up to 6 h.

**Expected volume:** a healthy vehicle produces **zero** LM1 calls. A vehicle with one persistent anomaly produces about 1 call per minute for as long as the condition lasts, then one final `recovered` call.

## 11. Error handling

Use the error envelope from `VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md` §1. `messages[0].message` is shown to the user, so Arabic is preferred.

New codes: `ID_MISMATCH`, `STATUS_REGRESSION`, `AI_UNAVAILABLE`. Reused codes: `VALIDATION`, `NOT_FOUND`, `FORBIDDEN`, `VEHICLE_ID_MISMATCH`, `FUTURE_TIMESTAMP`, `INVALID_SINCE`, `PAYLOAD_TOO_LARGE`, `RATE_LIMITED`.

Client behaviour (identical to the existing outbox):

| Server response | LM1 (outbox) | LM2 / LM3 (direct) |
|---|---|---|
| `2xx` | removed | merged / stored |
| `404`/`405`/`501` (endpoint missing) | kept, retried after 24 h | silently skipped; not retried in this session |
| `400`/`409`/`413`/`422` | moved to "failed" (visible in Sync status) | logged; retried next session |
| `401`/`403`, `5xx`, invalid envelope | backoff up to 6 h | logged; retried next session |
| Network error / timeout | backoff; the flush stops | retried next session |

## 12. Rollout order

1. **VM2/VM3 field additions (§3.2):** store `anomaly` and `relatedConditionKeys` as opaque data. Without this, anomaly details are lost from other devices' history.
2. **LM1 + LM2:** anomaly history across devices, and for the AI assistant (§8).
3. **VM8 `aiSuggested` + LM3:** AI reference ranges. Until then, return `data: null` from LM3 or leave it unimplemented; the app keeps its generic values.
4. **Assistant retrieval source #14.**

## 13. Implementation status (Backend, 2026-12-07)

LM1–LM3, the VM2/VM3 field additions (§3.2), VM8 `aiSuggested` (§3.1) and assistant retrieval source #14 (§8) are implemented: `controllers/health-monitoring.ts`, `jobs/sensor-reference.service.ts` and `helpers/assistant-retrieval.ts`. Tests: `tests/vehicle-monitoring-*.test.ts`. No real Gemini call was made.

Where the Backend differs from, or adds to, the text above:

| Item | Behaviour |
|---|---|
| LM1 status order | `potential` < `confirmed` < `persistent` = `escalated` < `recovered`. `persistent` and `escalated` may follow each other; anything lower is rejected with `409 STATUS_REGRESSION`. `maxSeverity` lower than `severity` returns `422`. |
| LM1 unknown fields | Fields not listed in §4.1 are not stored. |
| LM3 reuse | A stored suggestion is returned without a new model call for **30 days**, not only for 24 h repeats. |
| LM3 without a key | `200` with `data: null`. A provider failure returns `503 AI_UNAVAILABLE` with `Retry-After: 600`. A second concurrent request for the same vehicle returns `429 REQUEST_IN_PROGRESS`. |
| LM3 validation | Threshold values outside §4.3 are dropped; a threshold group with a broken ordering is dropped as a whole. A range is dropped when its sensor was not in `supportedSensors`, its unit differs from the app's unit for that key, or it is inverted. `unit` is set to the app's unit, `confidence` is clamped and notes are reduced to plain text. |
| LM3 prompt | Make, model, year, `supportedSensors` and `protocol` only. Engine and fuel type are not stored by the Backend yet, so they are not sent. |
| Assistant source #14 | Source type `sensor_anomaly`. The app shows unknown source types without opening them. |
