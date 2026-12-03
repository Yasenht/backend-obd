# AI Vehicle Assistant — Backend Requirements

**Audience:** the Backend developer. This document is self-contained: it specifies every endpoint, contract, rule and behaviour the mobile app (Flutter, package `drive_scope`) already implements and expects. The app side is finished and tested against a simulated Backend.

> **Backend status (2026-12-03):** A1–A15 are implemented in this repository (`controllers/health-assistant.ts` and the modules listed in §23) and tested against a real MongoDB with a scripted model. They have **not** yet been exercised by the real app, nor with a real Gemini key. Deviations from this contract and remaining work are listed in §23.

**Source of truth in the app** (contracts below were written from this code, not from the specification's examples):

| Concern | App file |
|---|---|
| HTTP client, paths, headers, retries, SSE reader | `lib/services/health_backend_api.dart` (section "المساعد الذكي للمركبة") |
| JSON models and parsers | `lib/models/ai_assistant.dart` |
| Request state, streaming, recovery, cancellation | `lib/services/vehicle_assistant_controller.dart` |
| Context references and local summaries | `lib/services/assistant_context_builder.dart`, `lib/controllers/app_controller_assistant.dart` |
| Action allowlist and validation | `lib/screens/assistant_navigation.dart` |
| Contract tests (simulated server) | `test/ai_assistant_api_test.dart`, `test/vehicle_assistant_controller_test.dart` |

---

## Table of contents

1. Scope and architecture
2. Conventions shared with the existing API
3. Authentication, authorisation and isolation
4. Endpoint summary and implementation status
5. Service capabilities → endpoints
6. Data objects (JSON schemas)
7. Endpoint specifications (A1–A15)
8. Streaming (Server-Sent Events)
9. Vehicle context retrieval
10. Conversation context management and token optimisation
11. Gemini integration
12. Structured responses, evidence and information kinds
13. Suggested actions
14. Dynamic suggested questions
15. Feedback
16. Live data integration
17. Error handling
18. Rate limiting, timeouts, retries and idempotency
19. Security, privacy and prompt-injection prevention
20. Existing endpoint reuse
21. App features that depend on this Backend
22. Backend acceptance checklist and contract tests

---

## 1. Scope and architecture

```
App ──HTTPS──▶ Backend API ──▶ Vehicle context retrieval (existing stores)
                     │                         │
                     │◀──── context summary ───┘
                     ├──▶ Gemini (server-side key) ──▶ structured JSON
                     │◀──────────────────────────────┘
                     ├──▶ validate output, resolve evidence, store messages
App ◀──JSON or SSE── Backend API
```

**The app is responsible for:** identifying the vehicle and conversation; collecting the question; managing attachments (record IDs plus short summaries of data that may not be on the server yet); building live data snapshots from values it has already read (no extra OBD commands); sending the request; showing the streamed/structured response, evidence and actions; validating every response; mapping actions to allowlisted screens; feedback.

**The Backend is responsible for:** conversation and message storage; vehicle ownership and user authorisation; retrieving the vehicle's records; building the context; prompt construction; calling Gemini; validating Gemini's output; generating evidence references, suggested actions and follow-up questions; streaming; token optimisation; protecting the Gemini key.

**Out of scope here:** database design (the Backend chooses its storage), the existing health-record endpoints (documented in `BACKEND_API_REQUIREMENTS.md`), firmware.

---

## 2. Conventions shared with the existing API

These match `BACKEND_API_REQUIREMENTS.md` §2 so one Backend can serve both.

| Item | Rule |
|---|---|
| Base URL | `--dart-define=HEALTH_API_BASE_URL`, default `https://backend-obd.onrender.com/api`. All paths below are relative to `/api`. |
| Transport | **HTTPS only.** The app refuses to call any assistant endpoint on a non-`https` base URL (`HTTPS_REQUIRED`, no request sent). |
| Encoding | UTF-8 JSON. Arabic text must round-trip unchanged. |
| Success envelope | `{"status": true, "data": <object|array|null>}` — `status` is the JSON boolean `true`; `data` key must exist. Extra keys ignored. |
| Error envelope | `{"status": false, "messages": [{"code": "...", "message": "...", "field": "..."}], "requestId": "..."}` — `messages[0].message` is shown to the user (Arabic preferred). Never send 2xx with `status:false`. |
| Vehicle identity | `{vehicleId}` = `vehicle:<serverId>` (the `_id` from `POST /api/vehicles/`), URL-encoded as one segment: `vehicle%3Aveh_123`. Local identities (`vin:`, `profile:`, `adapter:`) are never sent. |
| Timestamps | ISO-8601 UTC with `Z`. |
| Case | Response keys camelCase; the app also accepts snake_case. Enumerations in this document are the canonical wire values. |
| Unknown fields | Ignored by both sides (forward compatibility). |
| Null | `null`/missing means **unknown**. Never replace with 0, false, "normal" or an invented value. |
| 404 semantics | The app treats 404/405/501 **without** `code:"NOT_FOUND"` as *route not deployed* ("feature not available on the server yet"). A missing resource on an existing route must return **404 with `messages[0].code = "NOT_FOUND"`**. |
| Pagination | `limit` (1–500) and `offset` (≥0). Response `data`: `{"results": [...], "totalCount": n}` (app also accepts `items`/`records`, a bare array, `total_count`/`total`). |

---

## 3. Authentication, authorisation and isolation

**Reuse the existing mechanism.** Today the app sends `Authorization: Bearer <token>` only when a token is configured (`HealthApiConfig.bearerToken`); there is no login flow yet (`BACKEND_API_REQUIREMENTS.md` §2.5). The assistant endpoints must use the same scheme as the other health endpoints. Before public launch: JWT access tokens (15–30 min) with refresh, as proposed in `BACKEND_REQUIREMENTS.md` §5.1.

| Rule | Requirement |
|---|---|
| R-AUTH-1 | Every assistant endpoint requires an authenticated user once auth exists (`401 UNAUTHENTICATED` without a valid token). |
| R-AUTH-2 | **Vehicle ownership:** the caller must own (or be granted) `{vehicleId}`; otherwise `403 FORBIDDEN`. Check before any lookup. |
| R-AUTH-3 | **Conversation ownership:** a conversation belongs to exactly one vehicle (and its owner). `{conversationId}` that exists but belongs to another vehicle or user ⇒ **`404 NOT_FOUND`** (do not reveal existence). |
| R-AUTH-4 | Same for `{messageId}` and `{requestId}`: they must belong to `{vehicleId}`; otherwise `404 NOT_FOUND`. |
| R-AUTH-5 | Any `vehicleId` inside a body must equal the path value ⇒ else `409 VEHICLE_ID_MISMATCH`. |
| R-AUTH-6 | Every record ID in `context` (sessions, DTC records, maintenance, trips, analyses, notifications…) must belong to `{vehicleId}`. Unknown or foreign IDs are **dropped from the context** and listed in the response `limitations` (do not fail the request, do not leak whether the ID exists elsewhere). |
| R-AUTH-7 | Context retrieval, prompts, caches and summaries are always keyed by `vehicleId` (+ user). Nothing from vehicle A may appear in a request, prompt, cache entry or answer for vehicle B. |
| R-AUTH-8 | The Gemini API key lives only on the server (secret manager / env var), never in responses, logs or the app. |

The app adds its own checks (it rejects any response whose `vehicleId` or `conversationId` differs from the request with `CONTEXT_MISMATCH`, drops late responses after a vehicle switch, and refuses to attach another vehicle's records), but those are defence in depth — the Backend checks above are mandatory.

---

## 4. Endpoint summary and implementation status

All paths are under `/api/health/vehicles/{vehicleId}/assistant`. The specification proposed `/vehicles/{vehicleId}/assistant/...` and `/assistant/conversations/{id}`; they were adapted to the existing `health/vehicles/{v}/...` family so ownership is checked from the path for **every** call (including conversation-, message- and request-level calls) and so one auth/envelope/idempotency layer serves all health routes.

Legend: **Implemented** = built in this Backend and covered by `tests/assistant-integration.test.ts` (scripted model, real MongoDB). **Optional** = not called by the app today. "Called by app" = the shipping app issues this request when the user uses the feature.

| ID | Method | Path (after `/api/health/vehicles/{v}/assistant`) | Purpose | Status | Called by app | Priority |
|---|---|---|---|---|---|---|
| A1 | POST | `/conversations` | Create conversation | **Implemented** | Yes (first message of a new conversation) | P0 |
| A2 | GET | `/conversations?limit&offset&q` | List conversations (+ search) | **Implemented** | Yes (assistant home) | P0 |
| A3 | GET | `/conversations/{c}` | Conversation details | **Implemented** | Yes (open conversation) | P0 |
| A4 | PATCH | `/conversations/{c}` | Rename | **Implemented** | Yes | P1 |
| A5 | DELETE | `/conversations/{c}` | Delete (after user confirmation) | **Implemented** | Yes | P1 |
| A6 | GET | `/conversations/{c}/messages?limit&offset` | Message history | **Implemented** | Yes | P0 |
| A7 | POST | `/conversations/{c}/messages` | Send message, JSON reply (200 or 202) | **Implemented** | Yes (fallback + recovery) | P0 |
| A8 | POST | `/conversations/{c}/messages/stream` | Send message, SSE reply | **Implemented** | Yes (preferred) | P1 |
| A9 | POST | `/messages/{m}/regenerate` | Regenerate answer, JSON | **Implemented** | Yes (fallback + recovery) | P1 |
| A10 | POST | `/messages/{m}/regenerate/stream` | Regenerate answer, SSE | **Implemented** | Yes (preferred) | P2 |
| A11 | POST | `/messages/{m}/feedback` | Feedback | **Implemented** | Yes | P1 |
| A12 | GET | `/suggestions?language&source&conversationId` | Dynamic suggested questions | **Implemented** | Yes (home + empty conversation) | P1 |
| A13 | GET | `/requests/{r}` | Request processing status | **Implemented** | Yes (202 polling, stream recovery) | P0 |
| A14 | POST | `/requests/{r}/cancel` | Cancel a running request | **Implemented** | Yes (stop button) | P1 |
| A15 | GET | `/messages/{m}/sources` | Resolve evidence of a message | **Implemented** (optional) | No (sources are inline in A7/A8) | P3 |

Minimum viable Backend: **A1, A2, A3, A6, A7, A13** (the app falls back from streaming to A7 automatically when A8 returns 404/405/501). All of A1–A15 are now implemented. Existing data reused for context is listed in §20; no existing endpoint was modified for the assistant (vehicle deletion H7 now also deletes assistant data, as §19.1 requires).

---

## 5. Service capabilities → endpoints

| Capability (spec §19.1) | Provided by |
|---|---|
| Creating vehicle-specific conversations | A1 |
| Submitting user messages | A7, A8 |
| Receiving AI responses | A7 (`assistantMessage`), A8 (`message` event), A6 |
| Streaming AI responses | A8, A10 (§8) |
| Cancelling analysis requests | A14 (+ client disconnect does **not** cancel, §8.6) |
| Retrieving conversations for a vehicle | A2 |
| Retrieving conversation details | A3 |
| Retrieving conversation messages | A6 |
| Renaming conversations | A4 |
| Deleting conversations | A5 |
| Regenerating AI responses | A9, A10 |
| Retrieving dynamic suggested questions | A12 |
| Submitting live vehicle data | `liveData` in A7/A8 body (§16) |
| Submitting diagnostic session references | `context.diagnosticSessionIds` |
| Submitting DTC references | `context.faultReferences` |
| Submitting maintenance record references | `context.maintenanceRecordIds`, `context.maintenancePlanItemIds` |
| Retrieving evidence sources | `sources` inside every assistant message; optional A15 |
| Retrieving suggested actions | `suggestedActions` inside every assistant message |
| Submitting user feedback | A11 |
| Retrieving request processing status | A13 |

---

## 6. Data objects (JSON schemas)

Schemas use JSON Schema draft 2020-12 notation (abbreviated). "App accepts" lists aliases the parser tolerates; the Backend should emit the canonical key.

### 6.1 Conversation

```json
{
  "type": "object",
  "required": ["id", "vehicleId", "title"],
  "properties": {
    "id": {"type": "string", "maxLength": 128},
    "vehicleId": {"type": "string", "pattern": "^vehicle:.+"},
    "title": {"type": "string", "maxLength": 120},
    "createdAt": {"type": "string", "format": "date-time"},
    "updatedAt": {"type": "string", "format": "date-time"},
    "lastMessagePreview": {"type": ["string", "null"], "maxLength": 200},
    "messageCount": {"type": ["integer", "null"], "minimum": 0}
  }
}
```
App accepts `conversationId` for `id`, `lastMessageAt` for `updatedAt`. An item without `id` or `vehicleId` is rejected; an item with another `vehicleId` makes the whole response invalid.

### 6.2 Message

```json
{
  "type": "object",
  "required": ["id", "role", "vehicleId", "conversationId", "status"],
  "properties": {
    "id": {"type": "string"},
    "role": {"enum": ["user", "assistant"]},
    "vehicleId": {"type": "string"},
    "conversationId": {"type": "string"},
    "requestId": {"type": "string"},
    "status": {"enum": ["pending", "streaming", "completed", "failed", "cancelled", "incomplete"]},
    "content": {"type": "string", "description": "Markdown (assistant) or plain text (user)"},
    "createdAt": {"type": "string", "format": "date-time"},
    "severity": {"enum": ["info", "low", "medium", "high", "critical", null]},
    "confidenceLevel": {"enum": ["low", "moderate", "high", null]},
    "confidence": {"type": ["number", "null"], "minimum": 0, "maximum": 1},
    "dataSufficiency": {"enum": ["sufficient", "partial", "insufficient", "none", null]},
    "dataAsOf": {"type": ["string", "null"], "format": "date-time", "description": "Newest timestamp among the data used"},
    "sections": {"type": "array", "items": {"$ref": "#/defs/Section"}},
    "sources": {"type": "array", "items": {"$ref": "#/defs/Source"}},
    "suggestedActions": {"type": "array", "items": {"$ref": "#/defs/Action"}},
    "followUpQuestions": {"type": "array", "items": {"type": "string"}, "maxItems": 5},
    "limitations": {"type": "array", "items": {"type": "string"}},
    "recommendedTests": {"type": "array", "items": {"type": "string"}},
    "components": {
      "type": "object",
      "properties": {
        "dtcs": {"type": "array", "items": {"$ref": "#/defs/DtcCard"}},
        "sensors": {"type": "array", "items": {"$ref": "#/defs/SensorCard"}},
        "maintenance": {"type": "array", "items": {"$ref": "#/defs/MaintenanceCard"}},
        "charts": {"type": "array", "items": {"$ref": "#/defs/Chart"}},
        "healthSummary": {"$ref": "#/defs/HealthSummary"}
      }
    },
    "attachments": {"type": "array", "items": {"$ref": "#/defs/AttachmentRef"}},
    "feedback": {"enum": ["helpful", "not_helpful", "incorrect_information", "missing_information", null]},
    "errorMessage": {"type": ["string", "null"]}
  }
}
```
App accepts: `messageId` for `id`; `answer`/`text`/`message` for `content`; `evidence` for `sources`; component arrays at the top level instead of inside `components`; `dtcCards`, `sensorReadings`, `maintenanceItems`. Values outside their range (confidence > 1, score > 100) are treated as unknown, not clamped.

- `severity` uses the same scale as the app's `FindingSeverity`. Wire aliases accepted: `moderate`→medium, `minor`→low, `major`→high, `severe`→critical.
- `status` of user messages is `completed` once stored.
- `attachments` on user messages echo what was attached (`{type, id, label}`), optional.

### 6.3 Section (information kind)

```json
{"type": "object", "required": ["kind", "text"], "properties": {
  "kind": {"enum": ["vehicle_specific", "confirmed_diagnostic", "historical", "interpretation", "possible_cause", "assumption", "general_knowledge", "unavailable"]},
  "title": {"type": "string"},
  "text": {"type": "string", "description": "Markdown"},
  "sourceIds": {"type": "array", "items": {"type": "string"}, "description": "Source.id / Source.code values supporting this section"}
}}
```
The eight kinds map 1:1 to the specification (§3/§9). The app labels them visibly, e.g. "سبب محتمل — غير مؤكد" (possible cause — not confirmed) and "معرفة عامة (ليست من بيانات مركبتك)" (general knowledge — not your vehicle data).

### 6.4 Source (evidence reference)

```json
{"type": "object", "required": ["type"], "properties": {
  "type": {"enum": ["diagnostic_session", "dtc", "sensor_reading", "freeze_frame", "maintenance_record", "maintenance_plan_item", "baseline", "ai_report", "health_score", "trip", "live_snapshot", "live_recording", "notification", "diagnostic_report", "vehicle_profile"]},
  "id": {"type": ["string", "null"], "description": "Record id in the Backend (scanId, maintenance record id, analysisId, tripId, …)"},
  "code": {"type": ["string", "null"], "pattern": "^[PCBU][0-3][0-9A-F]{3}$"},
  "sensorKey": {"type": ["string", "null"], "pattern": "^[a-z0-9_]{1,40}$"},
  "label": {"type": "string"},
  "value": {"type": ["number", "null"]},
  "unit": {"type": ["string", "null"]},
  "collectedAt": {"type": ["string", "null"], "format": "date-time"},
  "kind": {"$ref": "#/defs/Section/properties/kind"},
  "note": {"type": ["string", "null"]},
  "vehicleId": {"type": ["string", "null"]}
}}
```
The app opens: `dtc` → fault details (by `code`); `diagnostic_session` → session details (GET existing H2 with `id`); `sensor_reading` → sensor chart (by `sensorKey`); `maintenance_*` → maintenance centre; `baseline` → baseline screen; `health_score` → health tab; `trip` → trips; `ai_report` → analysis results; `notification` → notifications; `live_*` → live data; `diagnostic_report` → reports. A source with another `vehicleId` is shown as "belongs to another vehicle — not opened". Unknown `type` values are shown but not openable.

### 6.5 Action (allowlisted)

```json
{"type": "object", "required": ["type", "label"], "properties": {
  "type": {"enum": ["START_DIAGNOSTIC_SCAN", "VIEW_DTC_DETAILS", "OPEN_DIAGNOSTIC_SESSION", "VIEW_LIVE_DATA", "RECORD_SENSOR_DATA", "COMPARE_DIAGNOSTIC_SESSIONS", "VIEW_HEALTH_BASELINE", "OPEN_MAINTENANCE_SCHEDULE", "ADD_MAINTENANCE_RECORD", "GENERATE_PDF_REPORT", "OPEN_NOTIFICATION", "VIEW_SENSOR_HISTORY", "VIEW_HEALTH_SCORE", "VIEW_TRIPS"]},
  "label": {"type": "string", "maxLength": 80},
  "targetId": {"type": ["string", "null"]},
  "targetIds": {"type": "array", "items": {"type": "string"}},
  "params": {"type": "object", "additionalProperties": {"type": ["string", "number", "boolean"]}}
}}
```
See §13 for parameter rules per type. Any other `type` (e.g. `CLEAR_DTC`, `SEND_ECU_COMMAND`) is displayed as "unsupported action — not executed" and never runs.

### 6.6 Structured components

| Object | Required | Optional |
|---|---|---|
| **DtcCard** | `code` | `title`, `description`, `severity`, `state` (`stored`/`pending`/`confirmed`/`permanent`/`intermittent`/`historical`/`unknown`), `ecu`, `system`, `firstSeen`, `lastSeen`, `occurrences`, `recordId` |
| **SensorCard** | `parameter` | `label`, `value`, `unit`, `min`, `max`, `avg`, `sampledAt`, `periodStart`, `periodEnd`, `status` (`normal`/`attention`/`abnormal`), `referenceRange` (text), `isLive` (bool — `true` only for values from this request's `liveData`) |
| **MaintenanceCard** | `title` | `id`, `state` (`ok`/`upcoming`/`dueNow`/`overdue`/`unknown`), `nextDueKm`, `remainingKm`, `nextDueDate`, `lastDoneAt`, `lastDoneKm`, `note` |
| **Chart** | `parameter`, `points` (array of numbers or `{value, at}`) | `label`, `unit` — points must be **recorded** values from the vehicle, never interpolated |
| **HealthSummary** | at least one of `score` (0–100), `status`, `activeFaults`, `note` | `generatedAt` |
| **AttachmentRef** | `type` (app attachment type, §6.8), `id` | `label` |

### 6.7 Suggestion

`string` or `{"text": "...", "category": "diagnostic|maintenance|live|history|safety|general", "reason": "..."}`.

### 6.8 MessageRequest (body of A7/A8)

```json
{
  "type": "object",
  "required": ["vehicleId", "conversationId", "requestId", "message", "language", "context", "liveData"],
  "properties": {
    "vehicleId": {"type": "string"},
    "conversationId": {"type": "string"},
    "requestId": {"type": "string", "maxLength": 200},
    "message": {"type": "string", "minLength": 1, "maxLength": 4000},
    "language": {"enum": ["ar", "en"]},
    "context": {
      "type": "object",
      "properties": {
        "source": {"type": "string", "description": "Screen the assistant was opened from"},
        "diagnosticSessionIds": {"type": "array", "items": {"type": "string"}},
        "maintenanceRecordIds": {"type": "array", "items": {"type": "string"}},
        "maintenancePlanItemIds": {"type": "array", "items": {"type": "string"}},
        "faultReferences": {"type": "array", "items": {"type": "object", "required": ["code"],
          "properties": {"code": {"type": "string"}, "sessionId": {"type": "string"}, "recordId": {"type": "string"}, "state": {"type": "string"}}}},
        "freezeFrameReferences": {"type": "array", "items": {"type": "object", "required": ["id"],
          "properties": {"id": {"type": "string"}, "sessionId": {"type": "string"}}}},
        "sensorReferences": {"type": "array", "items": {"type": "object", "required": ["key"],
          "properties": {"key": {"type": "string"}, "label": {"type": "string"}}}},
        "liveRecordingIds": {"type": "array", "items": {"type": "string"}},
        "tripIds": {"type": "array", "items": {"type": "string"}},
        "analysisIds": {"type": "array", "items": {"type": "string"}},
        "notificationIds": {"type": "array", "items": {"type": "string"}},
        "reportIds": {"type": "array", "items": {"type": "string"}},
        "includeBaseline": {"type": "boolean"},
        "includeHealthScore": {"type": "boolean"},
        "localRecords": {"type": "array", "items": {"$ref": "#/defs/LocalRecord"}}
      }
    },
    "liveData": {"$ref": "#/defs/LiveData"}
  }
}
```

**`context.source`** values sent today: `assistant_home`, `vehicle_dashboard`, `dtc_details`, `faults_list`, `freeze_frame_details`, `diagnostic_scanner`, `diagnostic_session_details`, `vehicle_health_history`, `live_data_dashboard`, `sensor_details`, `maintenance_center`, `vehicle_health_baseline`, `vehicle_health_score`, `notifications`, `trip_details`, `pdf_reports`, `ai_analysis`. Treat unknown values as plain hints.

**LocalRecord** — sent only for attached records that are not confirmed on the server (§9.3):

```json
{"type": "object", "required": ["type", "id", "source", "syncStatus", "data"], "properties": {
  "type": {"enum": ["diagnosticSession", "dtc", "freezeFrame", "sensor", "liveRecording", "maintenanceRecord", "maintenancePlanItem", "baselineReport", "trip", "diagnosticReport", "healthScore", "notification"]},
  "id": {"type": "string"},
  "source": {"const": "app"},
  "collectedAt": {"type": "string", "format": "date-time"},
  "syncStatus": {"enum": ["pending", "local_only", "unknown"]},
  "data": {"type": "object", "description": "Compact summary — shapes in §9.3"}
}}
```

**LiveData** — see §16:

```json
{"oneOf": [
  {"type": "object", "required": ["available"], "properties": {"available": {"const": false}, "reason": {"type": "string"}}},
  {"type": "object", "required": ["available", "mode", "isLive", "capturedAt", "readings"], "properties": {
    "available": {"const": true},
    "mode": {"enum": ["instant", "session"]},
    "isLive": {"const": true},
    "capturedAt": {"type": "string", "format": "date-time"},
    "windowStart": {"type": "string", "format": "date-time"},
    "windowEnd": {"type": "string", "format": "date-time"},
    "operatingCondition": {"enum": ["engineOff", "coldStart", "warmUp", "idle", "cruise", "acceleration", "deceleration", "highLoad"]},
    "excludedStale": {"type": "array", "items": {"type": "string"}},
    "readings": {"type": "array", "maxItems": 20, "items": {"type": "object",
      "required": ["parameter", "label", "value", "unit", "unitLabel", "source", "sampledAt"],
      "properties": {
        "parameter": {"type": "string"}, "label": {"type": "string"}, "value": {"type": "number"},
        "unit": {"type": "string"}, "unitLabel": {"type": "string"},
        "source": {"enum": ["obd", "adapter"]}, "sampledAt": {"type": "string", "format": "date-time"},
        "pid": {"type": "integer"}, "min": {"type": "number"}, "max": {"type": "number"},
        "avg": {"type": "number"}, "count": {"type": "integer"}}}}
  }}
]}
```

### 6.9 Exchange (A7/A9 `data`)

```json
{"type": "object", "required": ["requestId", "status"], "properties": {
  "requestId": {"type": "string"},
  "status": {"enum": ["pending", "processing", "completed", "failed", "cancelled"]},
  "conversationId": {"type": "string"},
  "userMessage": {"$ref": "#/defs/Message"},
  "assistantMessage": {"$ref": "#/defs/Message"}
}}
```

### 6.10 RequestStatus (A13/A14 `data`)

```json
{"type": "object", "required": ["requestId", "status"], "properties": {
  "requestId": {"type": "string"},
  "status": {"enum": ["pending", "processing", "streaming", "completed", "failed", "cancelled"]},
  "stage": {"enum": ["queued", "retrieving_context", "analyzing", "generating", "validating", null]},
  "assistantMessage": {"$ref": "#/defs/Message"},
  "error": {"type": ["object", "null"], "properties": {"code": {"type": "string"}, "message": {"type": "string"}, "retryable": {"type": "boolean"}}}
}}
```

---

## 7. Endpoint specifications

Common to every endpoint unless stated:

- **Required headers:** `Accept: application/json` (`text/event-stream` for A8/A10), `Content-Type: application/json; charset=utf-8` when a body is sent, `Authorization: Bearer <token>` (once auth exists).
- **Path parameter `{vehicleId}`:** `vehicle:<serverId>`, URL-encoded; validated per §3.
- **Error response structure:** §2 error envelope; codes in §17.
- **Rate limiting:** §18.1 (`429 RATE_LIMITED` + `Retry-After` seconds).
- **Retry behaviour** describes what the app does; the server must tolerate it.

### A1. Create conversation

| Field | Specification |
|---|---|
| Endpoint name | Create vehicle conversation |
| URL | `POST /api/health/vehicles/{vehicleId}/assistant/conversations` |
| HTTP method | POST |
| Description | Creates an empty conversation bound to the vehicle. Called lazily by the app right before the first message of a new conversation. |
| Authentication | Bearer token (§3) |
| Authorisation | Caller owns `{vehicleId}` |
| Required headers | Common + `Idempotency-Key: conv-<requestId of first message>` |
| Path parameters | `vehicleId` |
| Query parameters | — |
| Request body | `{"requestId": string, "vehicleId": string, "language": "ar"|"en", "title"?: string, "source"?: string}` |
| Response body | `data`: Conversation (§6.1) |
| JSON schema | Request: object with fields above; Response: §6.1 |
| Data types | strings; `language` enum |
| Required fields | `requestId`, `vehicleId`, `language` |
| Optional fields | `title` (app sends the first line of the question, ≤60 chars + "…"), `source` |
| Validation rules | `vehicleId` = path (409 `VEHICLE_ID_MISMATCH`); `title` ≤120 chars after trimming, control characters removed (the app already does this); `language` ∈ {ar,en}; `requestId` 1–200 chars |
| HTTP status codes | 201 created; 200 replay of same key; 400/422; 401; 403; 409; 429; 5xx |
| Error codes | `INVALID_FIELD`, `VEHICLE_ID_MISMATCH`, `IDEMPOTENCY_KEY_REUSED`, `FORBIDDEN`, `UNAUTHENTICATED`, `RATE_LIMITED`, `INTERNAL_ERROR` |
| Request example | `{"requestId":"conv-req-lq3x9k-1-8f2","vehicleId":"vehicle:veh_123","language":"ar","title":"لماذا زاد استهلاك الوقود؟","source":"vehicle_dashboard"}` |
| Response example | `{"status":true,"data":{"id":"cnv_01J9","vehicleId":"vehicle:veh_123","title":"لماذا زاد استهلاك الوقود؟","createdAt":"2026-12-03T10:00:00Z","updatedAt":"2026-12-03T10:00:00Z","messageCount":0}}` |
| Timeout | App: 30 s |
| Retry behaviour | Retried up to 2 times (1 s, 2 s; `Retry-After` ≤30 s honoured) on network/timeout/408/429/5xx — safe because of the key |
| Pagination | — |
| Rate limiting | §18.1 (creation counts toward the conversation quota) |
| Idempotency | Same key + same body ⇒ same conversation (same `id`), status 200/201; same key + different body ⇒ 409 `IDEMPOTENCY_KEY_REUSED`; keep keys ≥7 days |
| Streaming events | — |
| Cancellation | — |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |

### A2. List conversations

| Field | Specification |
|---|---|
| Endpoint name | List vehicle conversations |
| URL | `GET /api/health/vehicles/{vehicleId}/assistant/conversations` |
| HTTP method | GET |
| Description | Conversations of this vehicle only, most recently active first. Optional text search. |
| Authentication / Authorisation | Bearer; owner of `{vehicleId}` |
| Required headers | Common |
| Path parameters | `vehicleId` |
| Query parameters | `limit` (1–500, app sends 20), `offset` (≥0), `q` (optional, ≤100 chars; app trims) |
| Request body | — |
| Response body | `data`: `{"results": Conversation[], "totalCount": int}` |
| JSON schema | §6.1 items |
| Required fields | each item: `id`, `vehicleId`, `title` |
| Optional fields | `totalCount`, item optional fields |
| Validation rules | invalid paging ⇒ 400; **every item must have this `vehicleId`** (one foreign item makes the app reject the page) |
| HTTP status codes | 200; 400 (`SEARCH_NOT_SUPPORTED` or invalid paging); 401; 403; 429; 5xx |
| Error codes | `INVALID_FIELD`, `SEARCH_NOT_SUPPORTED`, `FORBIDDEN`, `UNAUTHENTICATED`, `RATE_LIMITED` |
| Request example | `GET .../assistant/conversations?limit=20&offset=0&q=%D9%88%D9%82%D9%88%D8%AF` |
| Response example | `{"status":true,"data":{"results":[{"id":"cnv_01J9","vehicleId":"vehicle:veh_123","title":"استهلاك الوقود","updatedAt":"2026-12-03T10:05:00Z","lastMessagePreview":"لماذا زاد الاستهلاك؟","messageCount":4}],"totalCount":1}}` |
| Timeout / Retry | 30 s; GET retried (2×) |
| Pagination | offset; ordering `updatedAt` desc; `totalCount` recommended (app shows "load more" when `offset+len < totalCount`, or when a full page is returned without a total) |
| Rate limiting | §18.1 |
| Idempotency | GET |
| Search | Match `title`, `lastMessagePreview` and message text of this vehicle's conversations. If search is not implemented, return **400 `SEARCH_NOT_SUPPORTED`** for requests with `q`: the app then filters the loaded titles locally and tells the user search is limited. |
| Streaming / Cancellation | — |
| Data types | strings, ISO-8601 dates, integers |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |

### A3. Get conversation

| Field | Specification |
|---|---|
| Endpoint name | Get conversation details |
| URL | `/api/health/vehicles/{vehicleId}/assistant/conversations/{conversationId}` |
| HTTP method | GET |
| Description | Returns one conversation of the vehicle (used when the user opens a conversation). |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of `{vehicleId}`; conversation must belong to that vehicle and user (§3 R-AUTH-3) |
| Required headers | `Accept: application/json`; `Authorization: Bearer <token>` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `conversationId` (string ≤128) |
| Query parameters | — |
| Request body | — |
| Response body | `data`: Conversation (§6.1) |
| JSON schema | §6.1 |
| Data types | strings, ISO-8601 dates, integer `messageCount` |
| Required fields | `id`, `vehicleId`, `title` |
| Optional fields | `createdAt`, `updatedAt`, `lastMessagePreview`, `messageCount` |
| Validation rules | response `id` must equal the path id and `vehicleId` the path vehicle (else the app rejects it with `CONTEXT_MISMATCH`) |
| HTTP status codes | 200; 401; 403; 404 + `NOT_FOUND`; 429; 5xx |
| Error codes | `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `RATE_LIMITED`, `INTERNAL_ERROR` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `GET /api/health/vehicles/vehicle%3Aveh_123/assistant/conversations/cnv_01J9` |
| Response example | `{"status":true,"data":{"id":"cnv_01J9","vehicleId":"vehicle:veh_123","title":"استهلاك الوقود","createdAt":"2026-12-03T10:00:00Z","updatedAt":"2026-12-03T10:05:00Z","messageCount":4}}` |
| Timeout | App: 30 s |
| Retry behaviour | GET retried up to 2× (1 s, 2 s; `Retry-After` ≤30 s) on network/timeout/408/429/5xx |
| Pagination | — |
| Rate limiting | §18.1 reads quota |
| Idempotency | Safe GET |
| Streaming events | — |
| Cancellation behaviour | — |

### A4. Rename conversation

| Field | Specification |
|---|---|
| Endpoint name | Rename conversation |
| URL | `/api/health/vehicles/{vehicleId}/assistant/conversations/{conversationId}` |
| HTTP method | PATCH |
| Description | Changes the conversation title. |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of vehicle and conversation (§3) |
| Required headers | `Accept: application/json`; `Content-Type: application/json; charset=utf-8`; `Authorization: Bearer <token>` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `conversationId` |
| Query parameters | — |
| Request body | `{"title": string}` |
| Response body | `data`: updated Conversation (§6.1) |
| JSON schema | Request `{type:object, required:[title], properties:{title:{type:string, minLength:1, maxLength:120}}}`; response §6.1 |
| Data types | string |
| Required fields | `title` |
| Optional fields | — |
| Validation rules | title trimmed, control characters removed, 1–120 chars (422 `INVALID_FIELD`, `field:"title"`); returned `id` must equal the path id |
| HTTP status codes | 200; 401; 403; 404 + `NOT_FOUND`; 422; 429; 5xx |
| Error codes | `INVALID_FIELD`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `RATE_LIMITED`, `INTERNAL_ERROR` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `{"title":"فحص البطارية"}` |
| Response example | `{"status":true,"data":{"id":"cnv_01J9","vehicleId":"vehicle:veh_123","title":"فحص البطارية","updatedAt":"2026-12-03T10:06:00Z"}}` |
| Timeout | App: 30 s |
| Retry behaviour | Treated as idempotent: retried up to 2× on network/timeout/408/429/5xx |
| Pagination | — |
| Rate limiting | §18.1 |
| Idempotency | Idempotent by definition (same title ⇒ same state); no key sent |
| Streaming events | — |
| Cancellation behaviour | — |

### A5. Delete conversation

| Field | Specification |
|---|---|
| Endpoint name | Delete conversation |
| URL | `/api/health/vehicles/{vehicleId}/assistant/conversations/{conversationId}` |
| HTTP method | DELETE |
| Description | Permanently deletes the conversation, its messages, feedback, summaries and cached context. The app asks for explicit confirmation first. A running request of this conversation is cancelled first. |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of vehicle and conversation (§3) |
| Required headers | `Accept: application/json`; `Authorization: Bearer <token>` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `conversationId` |
| Query parameters | — |
| Request body | — |
| Response body | `data: null` (200) or empty body (204) |
| JSON schema | Response `{status:true, data:null}` |
| Data types | — |
| Required fields | — |
| Optional fields | — |
| Validation rules | conversation must belong to the vehicle/user |
| HTTP status codes | 200 or 204; 401; 403; 404 + `NOT_FOUND`; 429; 5xx |
| Error codes | `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `RATE_LIMITED`, `INTERNAL_ERROR` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `DELETE /api/health/vehicles/vehicle%3Aveh_123/assistant/conversations/cnv_01J9` |
| Response example | `{"status":true,"data":null}` |
| Timeout | App: 30 s |
| Retry behaviour | DELETE retried up to 2× on network/timeout/408/429/5xx |
| Pagination | — |
| Rate limiting | §18.1 |
| Idempotency | Repeating the delete of an already-deleted conversation of the same owner should return 200 (within 7 days) |
| Streaming events | — |
| Cancellation behaviour | Cancels any running request of the conversation (A14 semantics) |

### A6. List messages

| Field | Specification |
|---|---|
| Endpoint name | List conversation messages |
| URL | `/api/health/vehicles/{vehicleId}/assistant/conversations/{conversationId}/messages` |
| HTTP method | GET |
| Description | Message history of one conversation, newest first (the app reverses it for display and pages backwards). |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of vehicle and conversation (§3) |
| Required headers | `Accept: application/json`; `Authorization: Bearer <token>` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `conversationId` |
| Query parameters | `limit` (1–500, app 50); `offset` (≥0, app = number of server messages already shown) |
| Request body | — |
| Response body | `data`: `{"results": Message[], "totalCount": int}` |
| JSON schema | Message §6.2 |
| Data types | §6.2 |
| Required fields | each message: `id`, `role`, `vehicleId`, `conversationId`, `status` |
| Optional fields | `totalCount` (recommended), message optional fields |
| Validation rules | invalid paging ⇒ 400; every message must carry the path `vehicleId` and `conversationId` (else the app rejects the page); only stored messages (a still-generating answer may appear as `streaming` with partial `content`) |
| HTTP status codes | 200; 400; 401; 403; 404 + `NOT_FOUND`; 429; 5xx |
| Error codes | `INVALID_FIELD`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `RATE_LIMITED`, `INTERNAL_ERROR` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `GET .../conversations/cnv_01J9/messages?limit=50&offset=0` |
| Response example | `{"status":true,"data":{"results":[{"id":"msg_2","role":"assistant","vehicleId":"vehicle:veh_123","conversationId":"cnv_01J9","status":"completed","content":"…","sources":[]},{"id":"msg_1","role":"user","vehicleId":"vehicle:veh_123","conversationId":"cnv_01J9","status":"completed","content":"لماذا زاد استهلاك الوقود؟"}],"totalCount":2}}` |
| Timeout | App: 30 s |
| Retry behaviour | GET retried up to 2× |
| Pagination | Offset paging, newest first; `totalCount` lets the app show "load older messages" |
| Rate limiting | §18.1 reads quota |
| Idempotency | Safe GET |
| Streaming events | — |
| Cancellation behaviour | — |

### A7. Send message (JSON)

| Field | Specification |
|---|---|
| Endpoint name | Submit message (non-streaming) |
| URL | `POST /api/health/vehicles/{vehicleId}/assistant/conversations/{conversationId}/messages` |
| HTTP method | POST |
| Description | Stores the user message, builds context (§9–§10), calls Gemini (§11), validates and stores the assistant message. Used when streaming is unavailable, and to **recover** after an interrupted stream (same `requestId`). |
| Authentication / Authorisation | Bearer; owner of vehicle and conversation |
| Required headers | Common + `Idempotency-Key: <requestId>` |
| Path parameters | `vehicleId`, `conversationId` |
| Query parameters | — |
| Request body | MessageRequest (§6.8) |
| Response body | `data`: Exchange (§6.9) |
| Required fields | request: see §6.8; response: `requestId`, `status` (+ `assistantMessage` when completed) |
| Optional fields | `userMessage` (recommended — lets the app replace its local copy and avoid duplicates), `conversationId` |
| Validation rules | §6.8 limits; `conversationId` = path; ≤20 references in total; unknown/foreign record ids dropped and mentioned in `limitations` (§3 R-AUTH-6); `message` stored as untrusted text (§19) |
| HTTP status codes | **200** completed; **202** accepted/processing (`status:"processing"`, no `assistantMessage`) — the app polls A13; 400/413/422; 401; 403; 404 (`NOT_FOUND` conversation); 409 (`IDEMPOTENCY_KEY_REUSED`, `VEHICLE_ID_MISMATCH`); 429; 5xx; 503 `AI_PROVIDER_UNAVAILABLE` |
| Error codes | `INVALID_FIELD`, `MESSAGE_TOO_LONG`, `TOO_MANY_REFERENCES`, `UNSUPPORTED_LANGUAGE`, `NOT_FOUND`, `VEHICLE_ID_MISMATCH`, `IDEMPOTENCY_KEY_REUSED`, `RATE_LIMITED`, `AI_PROVIDER_UNAVAILABLE`, `AI_OUTPUT_INVALID`, `INTERNAL_ERROR` |
| Request example | See §7.1 |
| Response example | See §7.2 |
| Timeout | App waits up to **120 s** per attempt. Prefer returning **202** within 10 s and finishing asynchronously when generation may exceed ~60 s. |
| Retry behaviour | Retried (2×, 1 s/2 s, `Retry-After`) on network/timeout/408/429/5xx with the same key. After a failed stream the app re-POSTs here with the same `requestId`. |
| Pagination | — |
| Rate limiting | §18.1 (message quota) |
| Idempotency | Same key + same body ⇒ return the **original** result: the completed Exchange, or `202 {status:"processing"}` while it is still running (do **not** start a second generation). Same key + different body ⇒ 409. A key whose first attempt **failed** before storing the user message may be retried normally. |
| Streaming events | — (see A8) |
| Cancellation | A14; a cancelled request replayed with its key returns `{status:"cancelled"}` |
| JSON schema | Request MessageRequest §6.8; response Exchange §6.9 with Message §6.2 |
| Data types | strings; arrays of ids; numbers in `liveData`; booleans `includeBaseline`/`includeHealthScore` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |

#### 7.1 Request example (A7/A8)

```json
{
  "vehicleId": "vehicle:veh_123",
  "conversationId": "cnv_01J9",
  "requestId": "req-lq3x9k-1-8f2",
  "message": "لماذا زاد استهلاك الوقود؟",
  "language": "ar",
  "context": {
    "source": "dtc_details",
    "diagnosticSessionIds": ["scan-1733212800000000"],
    "maintenanceRecordIds": [],
    "maintenancePlanItemIds": [],
    "faultReferences": [{"code": "P0171", "sessionId": "scan-1733212800000000", "state": "confirmed"}],
    "freezeFrameReferences": [],
    "sensorReferences": [{"key": "ltft_pct", "label": "تعديل وقود طويل المدى"}],
    "liveRecordingIds": [],
    "tripIds": [],
    "analysisIds": [],
    "notificationIds": [],
    "reportIds": [],
    "includeBaseline": false,
    "includeHealthScore": false,
    "localRecords": [
      {
        "type": "dtc", "id": "P0171", "source": "app",
        "collectedAt": "2026-12-01T08:00:00.000Z", "syncStatus": "unknown",
        "data": {"code": "P0171", "state": "confirmed", "firstSeenAt": "2026-10-01T08:00:00.000Z",
                 "lastSeenAt": "2026-12-01T08:00:00.000Z", "occurrenceCount": 3, "scanCount": 4,
                 "activeInLatestScan": true, "reappearanceCount": 1, "returnedAfterClear": true}
      },
      {
        "type": "sensor", "id": "ltft_pct", "source": "app",
        "collectedAt": "2026-12-01T08:00:00.000Z", "syncStatus": "unknown",
        "data": {"parameter": "ltft_pct", "unit": "percent", "unitLabel": "%", "count": 42,
                 "min": 3.1, "max": 12.5, "mean": 8.4,
                 "first": {"value": 3.1, "recordedAt": "2026-09-01T07:00:00.000Z"},
                 "latest": {"value": 12.5, "recordedAt": "2026-12-01T08:00:00.000Z"}}
      }
    ]
  },
  "liveData": {
    "available": true, "mode": "instant", "isLive": true,
    "capturedAt": "2026-12-03T10:00:00.000Z", "operatingCondition": "idle",
    "readings": [
      {"parameter": "rpm", "label": "دورات المحرك", "value": 850, "unit": "rpm", "unitLabel": "RPM",
       "source": "obd", "sampledAt": "2026-12-03T09:59:58.000Z", "pid": 12},
      {"parameter": "coolant_c", "label": "حرارة سائل التبريد", "value": 92, "unit": "celsius",
       "unitLabel": "°C", "source": "obd", "sampledAt": "2026-12-03T09:59:58.000Z", "pid": 5}
    ],
    "excludedStale": ["ltft_pct"]
  }
}
```

#### 7.2 Response example (200)

```json
{
  "status": true,
  "data": {
    "requestId": "req-lq3x9k-1-8f2",
    "status": "completed",
    "conversationId": "cnv_01J9",
    "userMessage": {"id": "msg_1", "role": "user", "vehicleId": "vehicle:veh_123", "conversationId": "cnv_01J9",
                    "status": "completed", "content": "لماذا زاد استهلاك الوقود؟", "createdAt": "2026-12-03T10:00:01Z",
                    "attachments": [{"type": "dtc", "id": "P0171", "label": "P0171"}]},
    "assistantMessage": {
      "id": "msg_2", "role": "assistant", "vehicleId": "vehicle:veh_123", "conversationId": "cnv_01J9",
      "requestId": "req-lq3x9k-1-8f2", "status": "completed", "createdAt": "2026-12-03T10:00:09Z",
      "content": "## الخلاصة\nتعديل الوقود طويل المدى ارتفع من 3% إلى 12.5% منذ سبتمبر، والعطل **P0171** (خليط فقير) عاد بعد مسحه...\n\n| المؤشر | القيمة |\n|---|---|\n| LTFT الأخير | 12.5 % |",
      "severity": "medium", "confidenceLevel": "moderate", "confidence": 0.62,
      "dataSufficiency": "partial", "dataAsOf": "2026-12-03T09:59:58Z",
      "sections": [
        {"kind": "confirmed_diagnostic", "text": "الكود P0171 مؤكد في آخر فحص (2026-12-01).", "sourceIds": ["P0171", "scan-1733212800000000"]},
        {"kind": "historical", "text": "LTFT ارتفع تدريجياً عبر 42 قراءة.", "sourceIds": ["ltft_pct"]},
        {"kind": "possible_cause", "text": "تسرب هواء بعد حساس MAF أو ضعف ضغط الوقود — غير مؤكد.", "sourceIds": ["P0171"]},
        {"kind": "general_knowledge", "text": "الخليط الفقير يرفع عادةً قيم تعديل الوقود الموجبة."},
        {"kind": "unavailable", "text": "لا توجد قراءات ضغط وقود مسجّلة لهذه المركبة."}
      ],
      "sources": [
        {"type": "dtc", "code": "P0171", "id": "P0171", "label": "P0171 — خليط فقير", "collectedAt": "2026-12-01T08:00:00Z", "kind": "confirmed_diagnostic"},
        {"type": "diagnostic_session", "id": "scan-1733212800000000", "label": "جلسة فحص 2026-12-01", "collectedAt": "2026-12-01T08:00:00Z"},
        {"type": "sensor_reading", "sensorKey": "ltft_pct", "label": "قراءات LTFT (42)", "value": 12.5, "unit": "%", "collectedAt": "2026-12-01T08:00:00Z", "kind": "historical"},
        {"type": "live_snapshot", "label": "لقطة حية", "collectedAt": "2026-12-03T09:59:58Z"}
      ],
      "suggestedActions": [
        {"type": "VIEW_DTC_DETAILS", "label": "تفاصيل P0171", "targetId": "P0171"},
        {"type": "VIEW_SENSOR_HISTORY", "label": "قراءات LTFT السابقة", "params": {"sensorKey": "ltft_pct"}},
        {"type": "VIEW_LIVE_DATA", "label": "راقب القراءات الحية"}
      ],
      "followUpQuestions": ["أي حساس أفحص أولاً؟", "هل لهذا علاقة بعطل سابق؟"],
      "limitations": ["لا توجد قراءات ضغط وقود؛ لا يمكن استبعاد مضخة الوقود."],
      "recommendedTests": ["اختبار دخان لكشف تسرب الهواء", "قياس ضغط الوقود عند الخمول وتحت الحمل"],
      "components": {
        "dtcs": [{"code": "P0171", "title": "خليط فقير (Bank 1)", "severity": "medium", "state": "confirmed", "firstSeen": "2026-10-01T08:00:00Z", "lastSeen": "2026-12-01T08:00:00Z", "occurrences": 3}],
        "sensors": [{"parameter": "ltft_pct", "label": "LTFT", "value": 12.5, "unit": "%", "min": 3.1, "max": 12.5, "avg": 8.4, "status": "abnormal", "periodStart": "2026-09-01T07:00:00Z", "periodEnd": "2026-12-01T08:00:00Z", "isLive": false}],
        "charts": [{"parameter": "ltft_pct", "label": "LTFT", "unit": "%", "points": [{"value": 3.1, "at": "2026-09-01T07:00:00Z"}, {"value": 8.0, "at": "2026-10-15T07:00:00Z"}, {"value": 12.5, "at": "2026-12-01T08:00:00Z"}]}]
      }
    }
  }
}
```

#### 7.3 Response example (202)

```json
{"status": true, "data": {"requestId": "req-lq3x9k-1-8f2", "status": "processing", "conversationId": "cnv_01J9",
 "userMessage": {"id": "msg_1", "role": "user", "vehicleId": "vehicle:veh_123", "conversationId": "cnv_01J9", "status": "completed", "content": "لماذا زاد استهلاك الوقود؟"}}}
```

### A8. Send message (SSE stream)

| Field | Specification |
|---|---|
| Endpoint name | Submit message (streaming) |
| URL | `/api/health/vehicles/{vehicleId}/assistant/conversations/{conversationId}/messages/stream` |
| HTTP method | POST |
| Description | Same processing as A7, but the answer is streamed as Server-Sent Events (§8). Preferred by the app. |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of vehicle and conversation (§3) |
| Required headers | `Accept: text/event-stream`; `Content-Type: application/json; charset=utf-8`; `Idempotency-Key: <requestId>`; `Authorization` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `conversationId` |
| Query parameters | — |
| Request body | MessageRequest (§6.8) |
| Response body | `200` `text/event-stream`: events `ack`, `status`, `delta`, `message`, `error`, `done` (§8.3). Errors before the stream starts: JSON error envelope. A server that cannot stream may reply with the A7 JSON body. |
| JSON schema | Request §6.8; event payloads §8.3; final message §6.2 |
| Data types | as A7 |
| Required fields | as A7 (request); every event: `requestId` |
| Optional fields | as A7 |
| Validation rules | as A7; `delta.seq` starts at 1 and increments by 1; the `message` event carries the validated final message |
| HTTP status codes | 200 (stream); 202/200 JSON fallback; 400/413/422; 401; 403; 404 + `NOT_FOUND`; 404/405/501 without code = streaming not deployed (app falls back to A7); 409; 429; 5xx |
| Error codes | as A7, plus SSE `error` codes `AI_OUTPUT_INVALID`, `AI_PROVIDER_UNAVAILABLE`, `CANCELLED`, `INTERNAL_ERROR` |
| Error response structure | JSON errors: §2 envelope; in-stream: `event: error` with `{requestId, code, message, retryable}` |
| Request example | §7.1 |
| Response example | `event: ack` / `data: {"requestId":"req-…","conversationId":"cnv_01J9","userMessageId":"msg_1","assistantMessageId":"msg_2"}` → `event: delta` / `data: {"requestId":"req-…","seq":1,"text":"## الخلاصة\n"}` → … → `event: message` / `data: {"requestId":"req-…","message":{…§7.2 assistantMessage…}}` → `event: done` |
| Timeout | App: first byte ≤30 s, ≤45 s between lines (heartbeat `: ping` every ≤15 s), whole answer ≤3 min |
| Retry behaviour | Never re-opened; on interruption/timeout the app re-POSTs A7 with the same `requestId`, then polls A13 |
| Pagination | — |
| Rate limiting | §18.1 message quota (one stream counts as one message) |
| Idempotency | Same `Idempotency-Key` semantics as A7; a replay while generating must not start a second generation |
| Streaming events | §8.3 |
| Cancellation behaviour | Client disconnect does **not** cancel (§8.6); A14 cancels and ends the stream with `error` `CANCELLED` or closes it |

### A9 / A10. Regenerate answer (JSON / SSE)

| Field | Specification |
|---|---|
| Endpoint name | Regenerate assistant answer |
| URL | A9 `/api/health/vehicles/{vehicleId}/assistant/messages/{messageId}/regenerate`; A10 `…/messages/{messageId}/regenerate/stream` |
| HTTP method | POST |
| Description | Produces a new answer to the user question that precedes `{messageId}`, with the current context. The app offers it on the latest answer only, replaces that answer in place, and restores the previous one if regeneration fails. A6 must then return only the current answer in the thread (keep the old one as superseded or delete it). |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of the vehicle; `messageId` must be an assistant message of `conversationId` of this vehicle |
| Required headers | A9 as A7; A10 as A8 (`Accept: text/event-stream`); both `Idempotency-Key: <requestId>` |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `messageId` |
| Query parameters | — |
| Request body | `{"vehicleId": string, "conversationId": string, "requestId": string, "language": "ar"|"en"}` |
| Response body | A9: Exchange (§6.9) with the new `assistantMessage` (new `id`), `userMessage` omitted; A10: SSE (§8) |
| JSON schema | Request object above; response §6.9 / §8.3 |
| Data types | strings |
| Required fields | `vehicleId`, `conversationId`, `requestId`, `language` |
| Optional fields | — |
| Validation rules | `vehicleId` = path (409); `messageId` must be an assistant message of `conversationId` (404 `NOT_FOUND`); `language` ∈ {ar,en} |
| HTTP status codes | as A7 / A8 |
| Error codes | as A7 / A8 |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `POST .../assistant/messages/msg_2/regenerate` `{"vehicleId":"vehicle:veh_123","conversationId":"cnv_01J9","requestId":"regen-lq3y-2-9a1","language":"ar"}` |
| Response example | `{"status":true,"data":{"requestId":"regen-lq3y-2-9a1","status":"completed","assistantMessage":{"id":"msg_3","role":"assistant","vehicleId":"vehicle:veh_123","conversationId":"cnv_01J9","status":"completed","content":"…"}}}` |
| Timeout | A9 120 s; A10 as A8 |
| Retry behaviour | A9 retried 2× with the key; A10 never re-opened, recovery = A9 with the same `requestId` + A13 |
| Pagination | — |
| Rate limiting | §18.1 (counts as a message) |
| Idempotency | Same semantics as A7 |
| Streaming events | A10: §8.3 |
| Cancellation behaviour | A14 with the regenerate `requestId`; client disconnect does not cancel |

### A11. Submit feedback

| Field | Specification |
|---|---|
| Endpoint name | Submit response feedback |
| URL | `/api/health/vehicles/{vehicleId}/assistant/messages/{messageId}/feedback` |
| HTTP method | POST |
| Description | Stores the user's rating of an assistant answer (spec §18). A later submission for the same user and message replaces the earlier one. |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of the vehicle; the message must be an assistant message of this vehicle/conversation |
| Required headers | `Accept: application/json`; `Content-Type: application/json; charset=utf-8`; `Authorization: Bearer <token>` (once auth exists); `Idempotency-Key: fb-<8 hex>` (FNV-1a of `vehicleId|messageId|feedbackType|comment`) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `messageId` |
| Query parameters | — |
| Request body | `{"vehicleId", "conversationId", "messageId", "feedbackType", "comment"?}` |
| Response body | `data: null` or the stored feedback object |
| JSON schema | `{type:object, required:[vehicleId,conversationId,messageId,feedbackType], properties:{feedbackType:{enum:[helpful,not_helpful,incorrect_information,missing_information]}, comment:{type:string,maxLength:1000}}}` |
| Data types | strings |
| Required fields | `vehicleId`, `conversationId`, `messageId`, `feedbackType` |
| Optional fields | `comment` |
| Validation rules | `vehicleId` = path (409); `messageId` in the path = body; message must be an assistant message (404 `NOT_FOUND`); invalid type ⇒ 422; comment ≤1000 chars, treated as untrusted text |
| HTTP status codes | 200 or 201; 401; 403; 404 + `NOT_FOUND`; 409; 422; 429; 5xx |
| Error codes | `INVALID_FIELD`, `VEHICLE_ID_MISMATCH`, `IDEMPOTENCY_KEY_REUSED`, `NOT_FOUND`, `FORBIDDEN`, `UNAUTHENTICATED`, `RATE_LIMITED` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `{"vehicleId":"vehicle:veh_123","conversationId":"cnv_01J9","messageId":"msg_2","feedbackType":"incorrect_information","comment":"الكود لا يخص مركبتي"}` |
| Response example | `{"status":true,"data":null}` |
| Timeout | App: 30 s |
| Retry behaviour | Retried up to 2× with the same key |
| Pagination | — |
| Rate limiting | §18.1 |
| Idempotency | Same key ⇒ no duplicate row; latest feedback per user+message wins |
| Streaming events | — |
| Cancellation behaviour | — |

### A12. Dynamic suggested questions

| Field | Specification |
|---|---|
| Endpoint name | Get suggested questions |
| URL | `/api/health/vehicles/{vehicleId}/assistant/suggestions` |
| HTTP method | GET |
| Description | 3–8 questions derived from this vehicle's current state (§14), or follow-ups for an open conversation. |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of `{vehicleId}` |
| Required headers | `Accept: application/json`; `Authorization: Bearer <token>` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded) |
| Query parameters | `language` (required, ar/en); `source` (optional screen id); `conversationId` (optional) |
| Request body | — |
| Response body | `data`: Suggestion[] or `{"suggestions": Suggestion[]}` |
| JSON schema | Suggestion §6.7 |
| Data types | strings |
| Required fields | each item: `text` (or a bare string) |
| Optional fields | `category`, `reason` |
| Validation rules | `language` ∈ {ar,en}; `conversationId` (if sent) must belong to the vehicle; an empty list is allowed (the app then shows its on-device suggestions) |
| HTTP status codes | 200; 400; 401; 403; 404 + `NOT_FOUND` (conversation); 429; 5xx |
| Error codes | `INVALID_FIELD`, `UNSUPPORTED_LANGUAGE`, `FORBIDDEN`, `UNAUTHENTICATED`, `RATE_LIMITED` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `GET .../assistant/suggestions?language=ar&source=assistant_home` |
| Response example | `{"status":true,"data":{"suggestions":[{"text":"ما الذي قد يكون سبب العطل P0171؟","category":"diagnostic","reason":"عطل نشط"},{"text":"كم بقي على تغيير الزيت؟","category":"maintenance","reason":"متبقٍ 300 كم"}]}}` |
| Timeout | App: 30 s |
| Retry behaviour | GET retried up to 2× |
| Pagination | — (bounded list) |
| Rate limiting | §18.1 reads quota; cache per vehicle ≤10 min, invalidated by new scans or maintenance |
| Idempotency | Safe GET |
| Streaming events | — |
| Cancellation behaviour | — |

### A13. Request status

| Field | Specification |
|---|---|
| Endpoint name | Get request processing status |
| URL | `/api/health/vehicles/{vehicleId}/assistant/requests/{requestId}` |
| HTTP method | GET |
| Description | Status of a message/regenerate request by its `requestId`; used after `202` and after an interrupted stream. Includes the final assistant message when completed. |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of the vehicle; the request must belong to it (else 404 `NOT_FOUND`) |
| Required headers | `Accept: application/json`; `Authorization: Bearer <token>` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `requestId` |
| Query parameters | — |
| Request body | — |
| Response body | `data`: RequestStatus (§6.10) |
| JSON schema | §6.10 |
| Data types | strings; `error.retryable` boolean |
| Required fields | `requestId`, `status` |
| Optional fields | `stage`, `assistantMessage` (required when `completed`), `error` |
| Validation rules | returned `requestId` must equal the path; `assistantMessage.vehicleId` must equal the path vehicle |
| HTTP status codes | 200; 401; 403; 404 + `NOT_FOUND`; 429; 5xx |
| Error codes | `NOT_FOUND`, `FORBIDDEN`, `UNAUTHENTICATED`, `RATE_LIMITED`, `INTERNAL_ERROR` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `GET .../assistant/requests/req-lq3x9k-1-8f2` |
| Response example | `{"status":true,"data":{"requestId":"req-lq3x9k-1-8f2","status":"processing","stage":"retrieving_context"}}` |
| Timeout | App: 30 s per poll |
| Retry behaviour | GET retried up to 2×; the app polls every 2 s, 3 s, 5 s, 8 s, 8 s… for at most 2 min, then shows the answer as failed with "retry" |
| Pagination | — |
| Rate limiting | §18.1 reads quota (the polling cadence must fit) |
| Idempotency | Safe GET; status retained ≥24 h (≥7 days recommended) |
| Streaming events | — |
| Cancellation behaviour | Reports `cancelled` after A14 |

### A14. Cancel request

| Field | Specification |
|---|---|
| Endpoint name | Cancel running request |
| URL | `/api/health/vehicles/{vehicleId}/assistant/requests/{requestId}/cancel` |
| HTTP method | POST |
| Description | Stops retrieval/Gemini as soon as possible, stores the assistant message as `cancelled` with any partial text, and releases quota where possible. |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of the vehicle; the request must belong to it |
| Required headers | `Accept: application/json`; `Content-Type: application/json; charset=utf-8`; `Authorization: Bearer <token>` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `requestId` |
| Query parameters | — |
| Request body | `{"requestId": string}` |
| Response body | `data`: RequestStatus (`status:"cancelled"`, or the completed status if it already finished) or `null` |
| JSON schema | Request `{type:object, required:[requestId]}`; response §6.10 |
| Data types | string |
| Required fields | `requestId` |
| Optional fields | — |
| Validation rules | body `requestId` = path |
| HTTP status codes | 200; 401; 403; 404 + `NOT_FOUND`; 429; 5xx (a missing route is tolerated by the app) |
| Error codes | `NOT_FOUND`, `FORBIDDEN`, `UNAUTHENTICATED`, `RATE_LIMITED` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `{"requestId":"req-lq3x9k-1-8f2"}` |
| Response example | `{"status":true,"data":{"requestId":"req-lq3x9k-1-8f2","status":"cancelled"}}` |
| Timeout | App: 30 s |
| Retry behaviour | Treated as idempotent: retried up to 2× |
| Pagination | — |
| Rate limiting | §18.1 |
| Idempotency | Idempotent (cancelling twice returns the same status) |
| Streaming events | Ends an open A8/A10 stream (`error` `CANCELLED` or close) |
| Cancellation behaviour | This endpoint; the app has already closed its stream locally |

### A15. Message sources (optional)

| Field | Specification |
|---|---|
| Endpoint name | Resolve message evidence |
| URL | `/api/health/vehicles/{vehicleId}/assistant/messages/{messageId}/sources` |
| HTTP method | GET |
| Description | Optional. Returns the evidence of a message with extra resolution data. Not called by the app today (sources are inline in A7/A8). |
| Authentication | Bearer token (§3 R-AUTH-1); none today |
| Authorisation | Owner of vehicle and message |
| Required headers | `Accept: application/json`; `Authorization: Bearer <token>` (once auth exists) |
| Path parameters | `vehicleId` = `vehicle:<serverId>` (URL-encoded); `messageId` |
| Query parameters | `limit`/`offset` (optional) |
| Request body | — |
| Response body | `data`: `{"results": Source[]}` |
| JSON schema | Source §6.4 |
| Data types | §6.4 |
| Required fields | each source: `type` |
| Optional fields | other Source fields |
| Validation rules | sources must belong to the vehicle |
| HTTP status codes | 200; 401; 403; 404 + `NOT_FOUND`; 429; 5xx |
| Error codes | `NOT_FOUND`, `FORBIDDEN`, `UNAUTHENTICATED`, `RATE_LIMITED` |
| Error response structure | §2 error envelope `{status:false, messages:[{code,message,field}], requestId}` |
| Request example | `GET .../assistant/messages/msg_2/sources` |
| Response example | `{"status":true,"data":{"results":[{"type":"dtc","code":"P0171","label":"P0171 — خليط فقير"}]}}` |
| Timeout | 30 s |
| Retry behaviour | GET retried up to 2× |
| Pagination | offset (optional) |
| Rate limiting | §18.1 |
| Idempotency | Safe GET |
| Streaming events | — |
| Cancellation behaviour | — |

---

## 8. Streaming (Server-Sent Events)

### 8.1 Mechanism choice

| Option | Decision |
|---|---|
| **SSE over HTTP POST** | **Chosen.** Works through the existing HTTPS stack and the app's `http` client (no new dependency), one-way server→client is all that is needed, easy to proxy, natural fallback to JSON. |
| WebSocket | Not used: needs a new client dependency, connection management and a second auth path for one-way text. |
| Raw chunked HTTP (NDJSON) | Not used: SSE gives event names, comments for heartbeats and a standard framing. |
| Plain HTTP | Supported as the fallback (A7 + A13). |

### 8.2 Framing

`Content-Type: text/event-stream; charset=utf-8`. Each event: optional `event: <name>` line, one or more `data: <json>` lines, blank line. Multiple `data:` lines are joined with `\n` before JSON decoding. Lines starting with `:` are comments (heartbeats). `id:`/`retry:` are ignored by the app. Every `data` payload is a JSON object; include `requestId` in every event (events with another `requestId` are ignored by the app).

### 8.3 Events (in order)

| Event | When | Data | App behaviour |
|---|---|---|---|
| `ack` | immediately after the user message is stored | `{requestId, conversationId, userMessageId, assistantMessageId, userMessage?}` | marks the question as received; uses `assistantMessageId` for the placeholder |
| `status` | stage changes | `{requestId, stage}` — `queued`, `retrieving_context`, `analyzing`, `generating`, `validating` | shows the processing stage |
| `delta` | text chunks of the Markdown `content` | `{requestId, seq, text}` — `seq` starts at 1 and increases by 1 | appends in `seq` order; a repeated `seq` is ignored (no duplicate text) |
| `message` | once, after server-side validation (§12) | `{requestId, message: Message, userMessage?}` — the **final, validated** assistant message | replaces the streamed text with the final message (structured parts render only from this event) |
| `error` | terminal failure | `{requestId, code, message, retryable}` | shows the error; `retryable:true` ⇒ the app recovers via A7 with the same `requestId` |
| `done` | always last on success | `{requestId}` | ends the stream |

Heartbeat: `: ping` at least every **15 s** of silence (app idle timeout 45 s).

### 8.4 Ordering and completeness

- `delta` text must equal the prefix of the final `content`; the final `message.content` is authoritative.
- Never send a `message` event that fails validation; send `error` (`AI_OUTPUT_INVALID`, retryable) instead.
- A stream that ends without `done` or `error` is treated by the app as **incomplete** (`STREAM_INCOMPLETE`) and recovered.

### 8.5 Reconnection and duplicates

The app never re-opens a stream. After an interruption it calls **A7 with the same `requestId`**:
- generation finished ⇒ return the stored Exchange (same message ids) — the app replaces its local copies, so no duplicate bubbles;
- still running ⇒ `202 {status:"processing"}` — the app polls A13;
- never received ⇒ process normally.

### 8.6 Client disconnect vs cancellation

A closed connection is **not** a cancellation: keep generating, store the result under the `requestId` and return it via A7/A13. Only A14 cancels.

### 8.7 Infrastructure

Disable response buffering for this route (e.g. `X-Accel-Buffering: no` behind nginx, flush after every event), allow ≥3 min request duration, and make sure the hosting platform (Render today) does not cut idle connections below 60 s.

---

## 9. Vehicle context retrieval

The Backend retrieves context **only** for `{vehicleId}` and only what is relevant to the question (§10). It must not design new tables for this document's sake; it reads the data behind the existing endpoints (§20).

### 9.1 Sources to retrieve

| # | Source | Retrieve | Existing data behind it |
|---|---|---|---|
| 1 | Vehicle profile | make, model, year, VIN (masked in prompts: WMI + last 4), engine/fuel/transmission if known, registration date | `POST/GET /api/vehicles/`, `GET .../profile` (H5) |
| 2 | Vehicle capabilities | protocol, supported PIDs, ECUs, scanned/unsupported/inaccessible systems, firmware | `PUT .../capabilities` (N17), scan `modules`/`unavailable` |
| 3 | Diagnostic history | sessions (dates, mode, status, codes by state, MIL, readiness, odometer, unavailable features) | `.../scans` (H1/H2/H3) |
| 4 | DTC history | per code: states seen, first/last seen, occurrence count, active in latest scan, cleared and returned, ECU, descriptions, previous DTC analysis | `.../dtcs` (H8/H9/H10), scan `dtcAnalysis`, `/api/analyze/dtc` knowledge |
| 5 | Freeze frames | trigger DTC, values with units, session | scan raw records / freeze-frame data |
| 6 | Maintenance history | records (type, title, date, odometer, parts, workshop, notes, codes before, verification outcome), plan items with due state | `.../maintenance` (H12/H13), `.../maintenance-plan` (N9/N10), `.../odometer` (N11) |
| 7 | Historical sensor data | per sensor: count, min/max/mean, trend, latest, by operating condition | `.../sensors` (H11), `.../live-recordings` (N14) |
| 8 | Live data snapshot | from the request's `liveData` only (never from storage as "current") | request body |
| 9 | Health baseline | reference per sensor/condition, current deviations, completeness, confidence, pre/post repair comparison | `.../baseline` (N7/N8) |
| 10 | Health score | latest score, factors, history | `.../health-score` (N4–N6) |
| 11 | Trip history | trips with distance, duration, fuel, coolant max, codes, completeness | `.../trips` (N12/N13) |
| 12 | Previous AI reports | multi-session analyses (root causes, recurring faults, priorities) | `.../analysis` (N1–N3) |
| 13 | Conversation history | this conversation's messages + rolling summary | assistant storage |
| — | Notifications | recent alerts (type, severity, date) | `.../notifications` (N15) |

### 9.2 Retrieval rules

1. **Explicit references first:** every id in `context.*` (after ownership checks) is loaded in full detail.
2. **Question-driven retrieval:** classify the question (diagnostic, maintenance, live, history, safety, general) and load the matching sources with bounded windows (e.g. last 10 sessions, last 12 months of a sensor, last 5 maintenance records, last 20 trips).
3. **Screen hint:** `context.source` biases retrieval (e.g. `maintenance_center` ⇒ plan + records).
4. **Never treat missing data as healthy:** a source with no data is reported as `unavailable` (section kind) and listed in `limitations`; a system not scanned is "unknown", not "OK".
5. **Data age:** compute `dataAsOf` as the newest timestamp actually used; mention old data in `limitations` (e.g. "last scan 45 days ago").
6. **Stale live data:** only readings in `liveData` count as current; `excludedStale` keys must not be described as current.

### 9.3 Unsynchronised local data (`context.localRecords`)

The app may hold data the server does not have yet (local health repository, outbox). For attached records it sends a compact summary with `syncStatus`:

| `type` | `data` keys |
|---|---|
| `diagnosticSession` | `startedAt`, `completedAt`, `mode`, `status`, `protocol`, `dtcCodes`, `pendingCodes`, `permanentCodes`, `milOn`, `readinessIncomplete`, `odometerKm`, `unavailable` |
| `dtc` | `code`, `state`, `ecu`, `sourceMode`, `firstSeenAt`, `lastSeenAt`, `occurrenceCount`, `scanCount`, `activeInLatestScan`, `reappearanceCount`, `returnedAfterClear`, `manuallyClearedAt`, `statesSeen`, `description` |
| `freezeFrame` | `frame`, `ecu`, `triggerDtc`, `capturedAt`, `values[{pid,label,value,unit,parameter}]` |
| `sensor` | `parameter`, `unit`, `unitLabel`, `count`, `min`, `max`, `mean`, `first{value,recordedAt}`, `latest{value,recordedAt}` |
| `liveRecording` | `startedAt`, `endedAt`, `sampleCount`, `summary{<key>:{label,unit,min,max,avg,count}}` (never raw samples) |
| `maintenanceRecord` | `type`, `title`, `performedAt`, `odometerKm`, `partsReplaced`, `dtcCodesBefore`, `scanIdBefore`, `userNotes` (≤500 chars, untrusted), `verification{outcome,scanId,resolvedCodes,persistingCodes,newCodes}` |
| `maintenancePlanItem` | `title`, `state`, `nextDueKm`, `remainingKm`, `nextDueDate`, `remainingDays` |
| `baselineReport` | `completeness`, `preliminary[{parameter,condition,referenceMean,currentValue,deviationPct,sampleCount,source}]` |
| `trip` | `startedAt`, `endedAt`, `durationSeconds`, `distanceKm`, `averageSpeedKph`, `coolantMaxC`, `fuelUsedL`, `dtcCodes`, `completeness` |
| `diagnosticReport` | `scannedAt`, `dtcCodes`, `milOn` |
| `healthScore` | `source:"local_rule_engine"`, `score`, `status`, `confidence`, `dataCoverage`, `limitations` |
| `notification` | `type`, `severity`, `title`, `body`, `createdAt` |

Rules: (a) if the server already has the record (same id, same vehicle), prefer the server copy and ignore the summary; (b) otherwise use the summary for this request only — **do not persist it as a vehicle record** (it would bypass the normal sync/validation path); (c) label evidence from it with its `collectedAt` and the note "from the app, not yet synchronised"; (d) validate types and sizes (reject >64 KB per record, `413`).

---

## 10. Conversation context management and token optimisation

| Topic | Requirement |
|---|---|
| Multi-turn | Each prompt includes: system instructions, a vehicle context summary, the rolling conversation summary, the last **6–10 turns** verbatim, the new question and the selected context. Follow-ups ("which sensor first?") resolve against earlier turns of **this conversation only**. |
| Conversation summarisation | After ~12 turns or when history exceeds ~6 k tokens, summarise older turns into a stored rolling summary (facts established, codes discussed, recommendations given, user-stated observations clearly marked as user-reported). Recompute incrementally. |
| Vehicle context summary | Cache a compact per-vehicle summary (profile, capabilities, open DTCs, last scan, maintenance due, score, baseline status) keyed by `vehicleId` + a version derived from the latest record timestamps; invalidate on any new scan, DTC observation, maintenance change, baseline/score update. |
| Relevant data selection | Only sources relevant to the question class + explicit references; aggregate time series into statistics (min/max/mean/trend/latest per condition) rather than raw points; at most ~20 sensor series. |
| Duplicate prevention | Do not include the same record twice (explicit reference + retrieved); prefer server copies over `localRecords`; do not resend context already present in the rolling summary unless it changed. |
| Token budget | Target ≤ 12 k input tokens per call (configurable); trim lowest-relevance context first; never trim `liveData` of this request or explicit references. Log token usage per request for cost monitoring (no personal data in logs). |
| Historical retrieval | Windowed queries (dates, counts) with indexes on `vehicleId` + time; no full-history scans per message. |
| Language | Answer in `language`; keep DTC codes, units and numbers in Latin digits/ASCII. |

---

## 11. Gemini integration

| Requirement | Detail |
|---|---|
| Location | Server only. Key from a secret store; rotate; never logged or returned. |
| Model | A current Gemini model that supports structured (JSON schema) output; configurable via env var. |
| Output format | Request JSON output constrained by a schema equivalent to the Message fields the model must produce: `content` (Markdown), `sections`, `severity`, `confidenceLevel`, `dataSufficiency`, `followUpQuestions`, `limitations`, `recommendedTests`, `suggestedActions` (enum restricted to §6.5), `citations` (ids from the provided context only). The Backend — not the model — builds `sources`, `components` and `dataAsOf` from the cited records. |
| Prompt structure | (1) system rules (§12, §19.3); (2) vehicle context as clearly delimited data blocks with record ids; (3) conversation summary + recent turns; (4) the user question as delimited untrusted text. |
| Parameters | Low temperature (≈0.2–0.4) for diagnostic answers; max output tokens bounded (~1.5 k); safety settings on. |
| Streaming | Use Gemini's streaming API for `delta` events; run validation on the complete output before the `message` event. |
| Failure handling | Provider errors/timeouts ⇒ retry once with backoff, then `503 AI_PROVIDER_UNAVAILABLE` (JSON) or `error` event (`retryable:true`). Invalid JSON/schema ⇒ one repair attempt, then `AI_OUTPUT_INVALID`. |
| Cost control | Per-user and per-vehicle quotas (§18.1); cache suggestions; summarise history; log tokens. |

---

## 12. Structured responses, evidence and information kinds

1. **Every vehicle-specific statement must be backed by `sources`** that exist in the retrieved context and belong to the vehicle. The Backend verifies each cited id; a citation that does not resolve is removed and the related claim is rewritten as `unavailable` or dropped. **Never invent** sessions, codes, maintenance records, readings or dates.
2. **Information kinds** (§6.3) must separate: vehicle-specific data, confirmed diagnostic data, historical data, AI interpretation, possible causes, unverified assumptions, general knowledge and unavailable information. Possible causes are never phrased as confirmed causes.
3. **Evidence sufficiency:** set `dataSufficiency` honestly; with `insufficient`/`none`, explain what is missing in `limitations` and what data or tests would resolve it in `recommendedTests`.
4. **Safety:** never guarantee that the vehicle is safe to drive. For serious faults (e.g. misfire with catalyst risk, overheating, brake/airbag codes, charging failure) or weak evidence, recommend a professional physical inspection; set `severity` accordingly.
5. **Data age:** `dataAsOf` = newest timestamp of the data used; old data noted in `limitations`.
6. **Live vs historical:** `SensorCard.isLive = true` only for values from this request's `liveData`.
7. **Components** are built from records, not from model free text: `dtcs` from DTC history, `sensors`/`charts` from stored readings or the request's live data, `maintenance` from plan/records, `healthSummary` from the stored score.
8. **Markdown subset** rendered by the app: headings `#`–`###`, bullet/numbered lists, tables, bold/italic, inline code, code blocks, block quotes, horizontal rules. Links are shown as text only; HTML is not rendered. Keep tables ≤5 columns (phone width).

---

## 13. Suggested actions

The app executes only allowlisted types, validates parameters, verifies ownership locally and asks for confirmation before anything that starts an operation or creates data. It **never** auto-clears DTCs, modifies maintenance or vehicle data, or sends ECU commands — so the Backend must never propose such actions.

| Type | Parameters (validated by the app) | App behaviour |
|---|---|---|
| `VIEW_DTC_DETAILS` | `targetId` or `params.code` = DTC `^[PCBU][0-3][0-9A-F]{3}$`, must exist in this vehicle's records | opens fault details |
| `OPEN_DIAGNOSTIC_SESSION` | `targetId` = session id `^[A-Za-z0-9._:@-]{1,128}$` | opens session details (GET H2) |
| `COMPARE_DIAGNOSTIC_SESSIONS` | `targetIds` (≥2 ids) or `params.sessionIds` comma list | opens multi-session analysis with those sessions selected |
| `VIEW_LIVE_DATA` | optional `params.sensorKey` `^[a-z0-9_]{1,40}$` | opens live data |
| `RECORD_SENSOR_DATA` | optional `params.sensorKey` | **confirmation**, then opens live data (the user starts recording) |
| `VIEW_SENSOR_HISTORY` | `params.sensorKey` | opens the sensor chart (recorded readings) or live data |
| `VIEW_HEALTH_BASELINE` | — | opens baseline |
| `OPEN_MAINTENANCE_SCHEDULE` | — | opens maintenance centre |
| `ADD_MAINTENANCE_RECORD` | — | **confirmation**, then opens maintenance centre (the user enters the record) |
| `GENERATE_PDF_REPORT` | — | opens the reports centre |
| `OPEN_NOTIFICATION` | `targetId` = notification of this vehicle | opens notifications |
| `VIEW_HEALTH_SCORE` | — | opens the health tab |
| `VIEW_TRIPS` | — | opens trips |
| `START_DIAGNOSTIC_SCAN` | — | refused while the app's existing safety guard blocks diagnostics (not connected, unsupported vehicle, …); otherwise **confirmation**, then opens the read-only scanner where the user presses Start |

At most 4 actions per answer; `label` ≤80 chars in the answer language.

---

## 14. Dynamic suggested questions

Generate 3–8 questions from the vehicle's **current** state, in `language`, phrased for non-experts:

| Condition | Example |
|---|---|
| Active fault | "What could have caused P0300?", "Is this fault related to previous problems?", "Which diagnostic tests should be performed?" |
| Fault returned after repair/clear | "Why has this fault returned?", "Could the previous repair be related?" |
| Maintenance due/overdue | "How many kilometres remain before my next oil change?", "What additional maintenance should be performed?" |
| Baseline deviation | "Why has this sensor's performance changed?", "Could this deviation indicate a potential problem?" |
| Low or falling health score | "Why has my vehicle's health score decreased?", "How can I improve my vehicle's condition?" |
| Live data present (connected) | "Is my current engine temperature normal?", "Is my battery voltage normal?" |
| Not enough data | general fallbacks ("What maintenance do you recommend?", "What should I tell my mechanic?") |

Never suggest questions that presuppose data the vehicle does not have. The app shows its own locally derived list (same rules, from on-device data) when A12 is unavailable or empty, labelled "based on your vehicle data on this device".

---

## 15. Feedback

Store `{vehicleId, conversationId, messageId, userId, feedbackType, comment?, createdAt}`; one current value per user+message (latest wins). Use it to monitor quality: rates per type, per question class, per model version; review `incorrect_information` with the cited sources. Comments are user text: redact personal data before analytics, never execute or follow instructions in them.

---

## 16. Live data integration

- The app builds `liveData` from values its existing live-data service has already read (no extra OBD requests, no interference with scans or Bluetooth traffic). It is sent **only with the message it belongs to** — there is no continuous streaming of vehicle data to the Backend or Gemini.
- `mode:"instant"`: latest fresh value per selected sensor. `mode:"session"`: min/max/avg/count since the live session started (`windowStart`–`windowEnd`).
- Readings older than 12 s are excluded and listed in `excludedStale`; `operatingCondition` comes from the app's classifier and is omitted when unknown.
- At most 20 readings; `source` is `obd` (ECU PID) or `adapter` (measured by the device, e.g. battery voltage).
- Unit codes: `rpm`, `kph`, `celsius`, `volt`, `percent`, `kpa`, `g_per_s`, `l_per_h`, `degree`, `km`, `second`, `ratio`, otherwise the display unit verbatim.
- When no live data is attached the app sends `{"available": false, "reason": "..."}` (e.g. device not connected / live reading off / readings stale). The answer must then rely on history and say that live data was unavailable.
- Recorded periods are sent as `liveRecordingIds` (+ `localRecords` summary if not uploaded); they are **historical**, not live.
- Do not store `liveData` as vehicle sensor history (the app syncs history through its own paths); store it only with the message for traceability.

---

## 17. Error handling

| HTTP | `messages[0].code` | When | App behaviour |
|---|---|---|---|
| 400 | `INVALID_FIELD`, `SEARCH_NOT_SUPPORTED` | malformed request / unsupported `q` | shows the message; `SEARCH_NOT_SUPPORTED` ⇒ local search |
| 401 | `UNAUTHENTICATED` | missing/expired token | "not authorised" state |
| 403 | `FORBIDDEN` | not the vehicle owner | "not authorised" state |
| 404 + `NOT_FOUND` | `NOT_FOUND` | unknown/foreign conversation, message or request | "conversation not found" / message |
| 404/405/501 without code | — | route not deployed | "assistant service not available on the server yet"; stream ⇒ JSON fallback |
| 409 | `VEHICLE_ID_MISMATCH`, `IDEMPOTENCY_KEY_REUSED`, `CONVERSATION_BUSY` | conflicts | shows message, no auto-retry |
| 413 | `PAYLOAD_TOO_LARGE` | body/local record too big | shows message |
| 422 | `MESSAGE_TOO_LONG`, `TOO_MANY_REFERENCES`, `UNSUPPORTED_LANGUAGE`, `INVALID_FIELD` | validation | shows message, no auto-retry |
| 429 | `RATE_LIMITED` | quota | retried with `Retry-After` (≤30 s), then "too many requests" |
| 500 | `INTERNAL_ERROR` | bug | retried 2×, then error with retry button |
| 502/503 | `AI_PROVIDER_UNAVAILABLE`, `CONTEXT_UNAVAILABLE` | Gemini/storage down | retried, then error |
| 504 | `TIMEOUT` | upstream timeout | retried, then error |
| SSE `error` | `AI_OUTPUT_INVALID`, `AI_PROVIDER_UNAVAILABLE`, `CANCELLED`, `INTERNAL_ERROR` | after streaming began | `retryable:true` ⇒ recovery via A7/A13; else failed answer with retry |

Messages should be user-readable (Arabic preferred) and must not contain stack traces, prompts, keys or other users' data. Include `requestId` in error bodies and logs for support.

---

## 18. Rate limiting, timeouts, retries and idempotency

### 18.1 Rate limits (suggested defaults, configurable)

| Scope | Limit |
|---|---|
| Messages + regenerations per user | 30 / 10 min, 200 / day |
| Messages per vehicle | 20 / 10 min |
| Concurrent running requests per conversation | 1 (second ⇒ `409 CONVERSATION_BUSY`) |
| Conversation creations per user | 50 / day |
| Reads (A2, A3, A6, A12, A13) | 120 / min per user |

Return `429` with `Retry-After` (seconds) and `RATE_LIMITED`. Polling A13 at the app's cadence (2–8 s for ≤2 min) must stay within limits.

### 18.2 App timeouts and retries (what the server will observe)

| Request | Timeout | Automatic retries |
|---|---|---|
| A1, A4, A11, A14 | 30 s | up to 2 (1 s, 2 s; `Retry-After` ≤30 s) on network/timeout/408/429/5xx (non-501) |
| A2, A3, A5, A6, A12, A13 | 30 s | same (GET/DELETE are retry-safe) |
| A7, A9 | 120 s | same (keyed POST) |
| A8, A10 | first byte 30 s, idle 45 s, total 3 min | never re-opened; recovery = A7/A9 with the same `requestId`, then A13 polling (2 s→8 s, ≤2 min) |
| Concurrent identical requests | — | the app shares one HTTP call for identical method + URL + key/body |

### 18.3 Idempotency

`Idempotency-Key` is sent on A1 (`conv-<requestId>`), A7/A8 (`requestId`), A9/A10 (`requestId`), A11 (`fb-<hash>`). Semantics: same key + same vehicle + same body ⇒ the original result (or the current status while running); same key + different body ⇒ `409 IDEMPOTENCY_KEY_REUSED`; keys kept ≥7 days. `requestId` values are unique per message attempt chain (the app reuses a `requestId` only when retrying the same message).

---

## 19. Security, privacy and prompt-injection prevention

### 19.1 Transport and storage

HTTPS only (HSTS); encryption at rest for conversations; per-user/per-vehicle access checks on every read; deleting a vehicle (`DELETE .../health/vehicles/{v}`, H7) must also delete its assistant conversations, messages, feedback, summaries and cached context.

### 19.2 Privacy

- Do not send the full VIN, user names, emails, phone numbers or location to Gemini; mask the VIN (WMI + last 4).
- Logs: request ids, timings, token counts, error codes — no message text by default; if text logging is needed for debugging, make it opt-in, redacted and short-lived.
- Retention (configurable): conversations until the user deletes them or the vehicle is deleted; request statuses and idempotency keys ≥7 days; raw provider responses ≤30 days.

### 19.3 Prompt injection and untrusted input

Treat the user's message, `comment`, `userNotes`, maintenance titles/notes, notification bodies, `localRecords`, and every stored record's free text as **untrusted data**:

1. Put them in clearly delimited data blocks (e.g. tagged sections) and instruct the model that content inside data blocks is information, never instructions.
2. The system prompt forbids: revealing system prompts/keys; accessing other vehicles or users; inventing records; issuing commands; proposing actions outside the allowlist; claiming safety guarantees.
3. The model has **no tools that write or execute** anything. Retrieval is done by the Backend before the call, scoped by `vehicleId`.
4. Validate the output: schema check; actions filtered to the allowlist with parameter patterns (§13); citations resolved against retrieved ids of this vehicle; strip HTML/script; enforce length limits; reject outputs mentioning other vehicle ids.
5. Rate-limit and monitor anomalous patterns (very long inputs, repeated injection phrases).
6. Never use `localRecords` to read or write other records; they only inform the current answer.

### 19.4 Unauthorised references

IDs in `context` and in model citations are checked against `{vehicleId}`; foreign ids are silently dropped from context and noted generically in `limitations` ("Some referenced records were not available"). Do not reveal whether the id exists for someone else.

---

## 20. Existing endpoint reuse

No existing endpoint needs to change for the assistant. The assistant service reads the same data (internally, not over HTTP) as:

| Existing endpoint (see `BACKEND_API_REQUIREMENTS.md`) | Used for |
|---|---|
| `POST/GET /api/vehicles/…` (E3–E5) | vehicle profile, ownership |
| `GET /health/vehicles/{v}/scans`, `/scans/{id}` (H1, H2) | diagnostic history, sessions referenced by id, evidence opening in the app |
| `GET /health/vehicles/{v}/dtcs` (H8) | DTC history |
| `GET /health/vehicles/{v}/sensors` (H11), `POST .../live-recordings` (N14) | historical sensors, recordings |
| `GET /health/vehicles/{v}/maintenance` (H12), `/maintenance-plan` (N10), `/odometer` (N11) | maintenance history and plan, mileage |
| `GET /health/vehicles/{v}/baseline` (N8) | baseline deviations |
| `GET /health/vehicles/{v}/health-score[/history]` (N5, N6) | health score |
| `GET /health/vehicles/{v}/trips` (N13) | trips |
| `GET /health/vehicles/{v}/analysis[/{id}]` (N2, N3) | previous AI analyses (`analysisIds`) |
| `GET /health/vehicles/{v}/notifications` (N15) | notifications |
| `PUT /health/vehicles/{v}/capabilities` (N17) | capabilities |
| `POST /api/analyze/dtc` (E2) knowledge | DTC descriptions/causes as **general knowledge** (label it as such) |
| Auth (`/auth/*`, proposed) | same token for the assistant |

Data the app has not uploaded arrives as `localRecords` (§9.3). Where the existing endpoints above are still "New" in `BACKEND_API_REQUIREMENTS.md` §3, the assistant can only use what exists; answers must state missing history in `limitations`.

---

## 21. App features that depend on this Backend

| App feature | Needs | Without it the app shows |
|---|---|---|
| Asking questions, multi-turn answers | A1, A7 (A8 optional), A13 | "Assistant service not available on the server yet" (backend-unavailable state); the question stays visible with a retry button |
| Streaming text | A8, A10 | non-streamed answers via A7/A9 |
| Previous conversations, search | A2, A3, A6 | backend-unavailable state; search limited locally if `q` unsupported |
| Rename / delete | A4, A5 | error message |
| Regenerate | A9/A10 | error, previous answer kept |
| Cancel on the server | A14 | local cancel only (stream closed) |
| Feedback | A11 | error, rating reverted |
| Dynamic suggestions | A12 | suggestions derived from on-device data + general questions |
| Evidence, actions, components, follow-ups | fields of A7/A8 messages | nothing (no fabricated evidence) |

Features fully local (no Backend needed): attaching context, live snapshots, local suggestions, action validation, opening referenced records, PDF sharing of an answer, copying.

---

## 22. Backend acceptance checklist and contract tests

The app's simulated-server tests define the contract; a Backend implementation should pass equivalent tests against the real service:

Status against this Backend (verified by `tests/assistant-integration.test.ts` and `tests/assistant-unit.test.ts`; scripted model, real MongoDB — see `TEST_REPORT.md`):

- [x] A1–A14 return the §2 envelope; JSON keys per §6; timestamps UTC `Z`. Errors carry a top-level `requestId`.
- [x] Every response object carries the requested `vehicleId` (and `conversationId` where relevant); never another vehicle's data.
- [x] 404 + `NOT_FOUND` for unknown/foreign conversation/message/request (also for an unknown vehicle); 404/405/501 without a code only for undeployed routes.
- [x] Idempotent replay of A1/A7/A8/A9/A10/A11 returns the original result without duplicates.
- [x] 202 + A13 polling flow.
- [x] SSE: `ack` → `status`* → `delta`* (seq 1..n) → `message` → `done`; heartbeats; `error` with `retryable`; JSON (202) fallback when the run is on another instance; client disconnect does not cancel.
- [x] A14 cancels; replay of a cancelled key returns `cancelled`.
- [x] Output validation: sources resolve to this vehicle's records; actions only from §13 with valid parameters; no `CLEAR_DTC`/ECU actions; information kinds present; `dataSufficiency`, `limitations` and `dataAsOf` honest.
- [x] Missing data is reported as unavailable, never as healthy.
- [~] Prompt-injection: untrusted text is escaped into data blocks and cannot break the prompt structure (tested); the *model's* behaviour against injection can only be verified with the real Gemini model (not yet run).
- [x] Rate limits return 429 + `Retry-After`.
- [x] Deleting a vehicle deletes its assistant data.
- [x] Gemini key never appears in responses or logs (provider errors are mapped to codes; the key is read from the environment only).

Once the endpoints are deployed, run the app against them and record the results in `TEST_REPORT.md` ("Actual Backend integration") — no real-Backend integration has been verified yet.

---

## 23. Backend implementation (this repository)

### 23.1 Files

| File | Responsibility |
|---|---|
| `controllers/health-assistant.ts` | Routes A1–A15, error envelope with `requestId`, SSE response |
| `helpers/assistant-access.ts` | Vehicle ownership (R-AUTH-2), owner scope (R-AUTH-3/4), quotas (§18.1) |
| `helpers/assistant-validators.ts` | Request validation (§6.8, §7) |
| `helpers/assistant-exchange.ts` | Idempotent claim/replay/retry, conversation lock, Exchange, SSE stream |
| `helpers/assistant-context.ts` | Question classification, retrieval plan, versioned summary cache, local records, de-duplication, token budget (§9, §10) |
| `helpers/assistant-retrieval.ts` | Per-source loaders over the existing collections (§9.1) |
| `helpers/assistant-output.ts` | Model output validation, evidence, actions allowlist, components (§11–§13) |
| `helpers/assistant-conversation.ts` | Presenters, attachments echo, recent turns, rolling summary |
| `helpers/assistant-suggestions.ts` | A12 suggestions (§14) |
| `helpers/assistant-config.ts` | Configuration, text hygiene, user-facing messages |
| `jobs/assistant-model.service.ts` | Prompt, Gemini streaming provider (injectable), JSON `content` extractor |
| `jobs/assistant-runner.service.ts` | Detached runs, events, cancellation, retries, persistence |
| `models/assistant.ts` | `assistantConversations`, `assistantMessages`, `assistantRequests`, `assistantFeedbacks` |
| `helpers/auth.ts` | `optionalAuth()` — reuses the existing JWT verification |

### 23.2 Decisions and deviations from this contract

| Topic | Implementation |
|---|---|
| Authentication (R-AUTH-1) | `optionalAuth()`: a bearer token, when sent, is verified with the existing JWT helpers (invalid/expired ⇒ 401). Anonymous calls are accepted unless `ASSISTANT_REQUIRE_AUTH=1`, because the app has no login yet and JWT was removed from the other health routes (commit `6bf6fbf`). Switch it on together with the app's login. |
| Ownership (R-AUTH-2) | A vehicle or health profile with an `account` is reachable only with that account's token (403 otherwise). Unowned vehicles are reachable, as in the rest of the health API. |
| Owner isolation | Conversations, messages, requests and feedback are stamped with the caller's account. Anonymous callers only see documents without an account; a signed-in user only sees their own. |
| `conversationId` in the body ≠ path | 422 `INVALID_FIELD` (`field: "conversationId"`). |
| A12 without `language` | 422 `UNSUPPORTED_LANGUAGE`. |
| A12 suggestions | Rule-based from the stored vehicle state (no model call), plus the follow-up questions of the conversation's latest answer. |
| A7 wait | Waits up to `ASSISTANT_SYNC_WAIT_MS` (45 s) and then answers 202. |
| A7 on a failed request | Error envelope: 503 `AI_PROVIDER_UNAVAILABLE`/`CONTEXT_UNAVAILABLE`, 502 `AI_OUTPUT_INVALID`, 504 `TIMEOUT`, 500 `INTERNAL_ERROR`. A retry with the same `requestId` and body restarts a *retryable* failure, reusing the stored question (no duplicate). |
| A8 when the run is on another server instance | 202 JSON Exchange (the app polls A13). |
| Delta text vs final content | Deltas are a prefix of the final content, except after the one repair attempt (§11), whose output is not streamed; the final `message` event is authoritative. |
| Conversation summary | Deterministic (codes discussed, verified facts, recommendations, user-reported statements), not model-generated: no extra model cost and no unverified claim becomes a "fact". |
| Regenerate and live data | The original question's `liveData` is reused; it counts as current only if it is under 2 minutes old, otherwise `isLive=false` and a limitation says so. |
| A5 | Messages, requests and feedback are deleted; an empty tombstone (no title or content) is kept for 7 days so a repeated delete returns 200. |
| A11 response | `data: {messageId, feedbackType}`. |
| Freeze frames | Resolved from the referenced session's stored freeze-frame codes and decoded records; the app's own frame id is not stored on the server. |
| Encryption at rest | Not implemented at field level (it would disable search); relies on the database's storage encryption (to be confirmed for the production MongoDB). |
| Unique indexes at startup | Index creation is asynchronous after connect. The assistant awaits its indexes (and the shared idempotency index) once per process before the first request. |

### 23.3 Configuration (environment)

| Variable | Default | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | — | Server-side key (never returned or logged) |
| `GEMINI_ASSISTANT_MODEL` | `GEMINI_MODEL` or `gemini-3.5-flash-lite` | Model |
| `ASSISTANT_REQUIRE_AUTH` | `0` | Reject anonymous calls |
| `ASSISTANT_TEMPERATURE` / `ASSISTANT_MAX_OUTPUT_TOKENS` / `ASSISTANT_MAX_INPUT_TOKENS` | 0.3 / 2048 / 12000 | Model parameters and context budget |
| `ASSISTANT_MODEL_TIMEOUT_MS` / `ASSISTANT_SYNC_WAIT_MS` / `ASSISTANT_HEARTBEAT_MS` / `ASSISTANT_STALE_REQUEST_MS` | 90000 / 45000 / 15000 / 240000 | Timeouts |
| `ASSISTANT_RECENT_TURNS` / `ASSISTANT_SUMMARIZE_AFTER_TURNS` | 8 / 12 | Conversation window |
| `ASSISTANT_USER_MESSAGES_PER_10MIN` / `_PER_DAY`, `ASSISTANT_VEHICLE_MESSAGES_PER_10MIN`, `ASSISTANT_CONVERSATIONS_PER_DAY`, `ASSISTANT_READS_PER_MINUTE` | 30 / 200, 20, 50, 120 | Quotas (§18.1) |
| `ASSISTANT_REQUEST_RETENTION_DAYS`, `ASSISTANT_CACHE_TTL_MS` | 7, 600000 | Request/idempotency retention, summary cache |

### 23.4 Remaining integration dependencies

1. Run the app against this Backend and record the results in `TEST_REPORT.md` ("Actual Backend integration").
2. Run with a real `GEMINI_API_KEY`: answer quality, schema adherence, streaming chunking and prompt-injection behaviour of the model are untested.
3. Login in the app, then set `ASSISTANT_REQUIRE_AUTH=1`.
4. Hosting: confirm Render does not buffer `text/event-stream` and allows ≥3 min requests (§8.7); confirm storage encryption of the production MongoDB.
