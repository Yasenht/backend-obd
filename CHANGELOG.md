# Changelog

## Unreleased — 2026-12-07

### Added — Vehicle catalog specs

Implements `VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md` C1–C4. The optional C5/C6 catalog service is not built.

- **C1 `PUT /vehicles/{id}/specs/`:** stores the extended specifications as an optional `specs` sub-document on the existing vehicle record. No new collection.
  - Full replace: absent fields are removed; `{}` clears the specs.
  - Idempotent.
  - Last write wins on `specs.updatedAt`: an older request returns 200 with the stored specs and `applied: false`.
  - Validation follows §2 and §8: strict enums, id patterns, numeric bounds, 4 KB limit, `updatedAt` at most 24 h ahead. Strings are trimmed and control characters stripped; `displacementL` is rounded to one decimal.
  - Unknown keys give `400` with one `messages[]` entry per field.
  - An unknown vehicle gives `404 VEHICLE_NOT_FOUND`.
  - Ownership is the same as `GET /vehicles/{id}/`.
- **C2:** `GET /vehicles/{id}/` and `GET /vehicles/search/` return `specs` when stored, and omit it otherwise.
- **C3:** `POST /vehicles/` accepts an optional `specs` object. Unknown keys inside it are ignored, invalid known values give `400`, and the payload without `specs` is unchanged.
- **C4:** the AI assistant's vehicle block, the multi-session analysis prompt and the server-side report data (`GET /health/vehicles/{id}/report-data`) include the stored specs.
  - Model prompts list every descriptive field and mark absent ones `"unknown"`. Both prompts tell the model not to infer specs from make, model or year.
  - Catalog ids, provenance and timestamps are not sent to the model.
  - A specs edit changes the assistant's vehicle data version, so cached summaries are rebuilt.
- `vehicle:<id>` keys now resolve a registered vehicle by its public `veh_*` id or its Mongo `_id`, for the assistant, analysis and report data.
- **Tests:** `tests/vehicle-catalog.test.ts` (8 unit tests, plus 1 integration test with 11 steps against a real MongoDB). The throwaway `mongod` helper moved to `tests/fixtures/mongo.ts`.

### Added — Vehicle monitoring and live-data monitoring API

Implements `VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md` (VM1–VM12) and `LIVE_DATA_MONITORING_BACKEND_REQUIREMENTS.md` (LM1–LM3) in `controllers/health-monitoring.ts`.

- **Notifications (VM2–VM5):** `POST …/notifications` stores locally detected alerts (`origin: "local"`, required `Idempotency-Key: notification:<id>`, stored once per `(vehicleId, id)`). `PATCH …/notifications` updates states in bulk. `PATCH …/notifications/{id}` updates one. State fields only move forward, and the earliest timestamp wins. `GET …/notifications?since=&limit=` also returns items whose state changed after `since`. New types `faultStatusChanged`, `highOilTemp` and `lowFuel`. New optional fields from §4.1, plus `anomaly` and `relatedConditionKeys`, are stored and returned as given.
- **Preferences (VM6/VM7):** per-vehicle upsert, last-writer-wins by `updatedAt`.
- **Thresholds (VM8/VM9):** user thresholds validated against the §4.3 ranges (`THRESHOLD_RANGE`) and ordering rules (`THRESHOLD_ORDER`). `manufacturerThresholds` stays `null` until an operator loads a documented source. VM8 also returns `aiSuggested`.
- **Vehicle images (VM10–VM12):**
  - Multipart upload with a streamed 2 MB limit, JPEG checked by magic bytes, a SHA-256 check, a structural JPEG check, and dimension and 16 MP limits.
  - EXIF, XMP, ICC, comment segments and trailing bytes are stripped without re-encoding.
  - Images are stored privately with one current version per vehicle. Replaced or deleted versions are kept for 24 h (TTL).
  - Downloads use HMAC-signed URLs valid for 15 minutes (`GET …/image/content`). The URL stops working as soon as the image is replaced or deleted.
- **Sensor anomalies (LM1/LM2):**
  - Episode upsert by `(vehicleId, id)` with §4.1 validation, `ID_MISMATCH` and `STATUS_REGRESSION`.
  - History sorted by `firstDetectedAt` descending, with `since`, `status` (`open` or one status) and `limit` filters.
- **AI reference ranges (LM3):**
  - Server-side Gemini call behind an injectable provider. The model gets only make, model, year and the sensor keys (no VIN, no identity).
  - The output is validated: §4.3 threshold ranges and ordering, fuel keys dropped, ranges checked for supported sensors, units and inverted values.
  - The result is stored and reused for 30 days, and is never presented as manufacturer data.
  - Returns `data: null` when no key is configured, and `503 AI_UNAVAILABLE` when the provider fails.
- **AI assistant:** retrieval source #14 (sensor anomaly episodes; source type `sensor_anomaly`) for live, history, safety and diagnostic questions. It covers open episodes and the last 90 days, labelled as episode aggregates.
- **Rate limits:** per user and vehicle, as in VM §7 and LM §10, with `429 RATE_LIMITED` and `Retry-After`.
- **New collections:** `notificationPreferences`, `alertThresholds`, `vehicleImages`, `sensorAnomalies` (`models/vehicle-monitoring.ts`). They are included in vehicle deletion (H7) and identity migration (H6).
- **Tests:** `tests/vehicle-monitoring-unit.test.ts` (19) and `tests/vehicle-monitoring-integration.test.ts` (20 steps against a real MongoDB).

### Changed

- **VM1 (`POST …/scans`):**
  - `AUTO 03/07/0A` raw commands are accepted only when every part is a read mode.
  - `14…` (UDS clear) is now rejected as well.
  - The error code for a clearing or modifying command is now `422 NOT_READ_ONLY` (was `READ_ONLY_VIOLATION`).
  - Automatic sessions (`details.trigger = "automatic"`) have their `details` validated and are limited to 2 per minute per vehicle.
  - The response always echoes `vehicleId`.
- **N15/N16 moved** from `controllers/health-sync.ts` to the new controller. They now use `optionalAuth` and the ownership check: an owned vehicle is `403` for anonymous callers and other users.
  - The `since` error code is now `INVALID_SINCE`.
  - `limit` is now 1–200 (default 100).
  - The single-item PATCH no longer marks a notification unread (`read` only moves forward).
- **Notification ids are unique per vehicle.** The global `notification_id_unique` index is dropped and replaced by `notification_vehicle_id_unique` the first time a monitoring endpoint runs. Server-generated alerts keep their unique `dedupeKey`; the `dedupeKey` of local alerts is stored as `clientDedupeKey`.

### Security

- Monitoring indexes, including the per-vehicle notification index, are awaited before the first request (SECURITY_REVIEW F-04 pattern).
- Write audit lines contain only the vehicle id, the record id, the status and the result: never bodies, image bytes or tokens.

## Unreleased — 2026-12-03

### Added — AI Vehicle Assistant API

- Endpoints A1–A15 under `/api/health/vehicles/{vehicleId}/assistant` (`controllers/health-assistant.ts`): conversations (create, list/search, get, rename, delete), messages (JSON and Server-Sent Events), regenerate (JSON and SSE), feedback, suggested questions, request status, cancellation and message sources.
- Vehicle context retrieval over the existing health data (scans, DTC history, freeze frames, maintenance records and plan, sensor history, live data from the request, baseline, health score, trips, previous analyses, notifications, reports), with a versioned per-vehicle summary cache, duplicate prevention and a token budget.
- Gemini streaming with structured JSON output behind an injectable provider; one retry on provider errors and one repair attempt on invalid output.
- Output validation: evidence resolved against this vehicle's records, unsupported vehicle facts removed, action allowlist with parameter checks, HTML/script removal, VIN masking, honest data sufficiency and safety notes.
- Idempotent requests, one running request per conversation, detached runs that survive client disconnects, cross-instance cancellation and stale-run recovery.
- Per-user and per-vehicle quotas with `429` + `Retry-After`.
- New collections: `assistantConversations`, `assistantMessages`, `assistantRequests`, `assistantFeedbacks` (`models/assistant.ts`).
- `optionalAuth()` middleware (`helpers/auth.ts`) reusing the existing JWT verification; `ASSISTANT_REQUIRE_AUTH` makes it mandatory.
- Tests: `tests/assistant-unit.test.ts` (27) and `tests/assistant-integration.test.ts` (30 steps against a real MongoDB).
- Documentation: `SECURITY_REVIEW.md`, `TEST_REPORT.md`, `IMPLEMENTATION_PROGRESS.md`; `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md` §23 and `AI_VEHICLE_ASSISTANT_IMPLEMENTATION.md` Part 2.

### Changed

- Deleting a vehicle (H7) and migrating a vehicle identity (H6) now include the assistant collections (`ExtendedVehicleModels`).
- `currentOdometer` in `helpers/health-score.ts` is exported for reuse (no behaviour change).
- The idempotency index specification in `models/health-extended.ts` is exported as `IdempotencyIndexes` (same index).

### Security

- The assistant waits for its unique indexes (and the shared idempotency index) before handling requests, closing the start-up window in which they do not exist yet.
- Findings outside the assistant (authentication removed from health routes, `ws` advisory, production 5xx messages, destructive `app.test.ts`) are documented in `SECURITY_REVIEW.md` and left unchanged pending a decision.
