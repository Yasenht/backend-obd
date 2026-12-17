# Odometer Synchronization — Backend Requirements

Extends `BACKEND_API_REQUIREMENTS.md` (same conventions: base path `/api`, envelope `{status, data}`, ids `vehicle:<id>`, UTC timestamps). Nothing in the backend was changed. Deployment of the endpoints below is **not verified** from this repository.

**Why it is needed:** the app prevents double counting on one device, and detects duplicates across devices only from what it can read. It cannot guarantee that two phones agree; only the server can.

## 1. Existing endpoints analyzed

| Endpoint | Use | Verdict |
|---|---|---|
| `POST /health/vehicles/{v}/trips` (N12) | Completed trips, `Idempotency-Key: <trip_id>` | Reuse |
| `GET /health/vehicles/{v}/trips` (N13) | Trips from other devices | Reuse; needs §3.2 |
| `POST /health/vehicles/{v}/odometer` (N11) | Readings, `Idempotency-Key: odo-<hash>` | Reuse; needs §3.1 |
| `PUT /health/vehicles/{v}/maintenance-plan` (N9) | Plan + odometer history | Reuse |
| `GET /health/vehicles/{v}/maintenance-plan` (N10) | Readings from other devices | Reuse |
| `/health/vehicles/{v}/maintenance` (H12, H13) | Maintenance records | No change |
| `/vehicles/…` (E3–E7) | Vehicle identity | No odometer field; no change |

The app now calls N10 and N13 on vehicle selection and when returning to the foreground (at most every 15 min). `404` keeps it working locally.

## 2. Limitations

1. No authentication or ownership check on any endpoint (existing issue).
2. N11 has no server-side rule against two devices sending estimates based on different references.
3. A deleted trip cannot be reported, so other devices keep counting it.
4. No odometer history endpoint independent of the maintenance plan.

## 3. Required modifications

### 3.1 N11 — reading provenance
Accept these optional fields and store them unchanged:

```json
POST /api/health/vehicles/vehicle%3Aveh_123/odometer
Idempotency-Key: odo-3fa91c07
{ "km": 129239.7, "source": "estimated", "recordedAt": "2026-12-11T09:00:00.000Z",
  "note": "trip-accumulated:trip-mi3k2a-7q" }
```
```json
{ "status": true, "data": { "accepted": true } }
```
- `km` keeps its decimals. `estimated` must never replace an `ecu` or `manual` reading as the reference.
- Same key and body: return the original result. Same key, different body: `409 IDEMPOTENCY_KEY_REUSED`.

### 3.2 N13 — incremental reading
Add `since=<ISO>` (by `received_at`) and return deleted trips as `{ "trip_id": "…", "deleted": true }`.

## 4. Proposed new endpoints

| # | Endpoint | Purpose |
|---|---|---|
| NO1 | `DELETE /health/vehicles/{v}/trips/{tripId}` | User deleted a trip. Idempotent; leaves a tombstone |
| NO2 | `GET /health/vehicles/{v}/odometer` | Server-computed value (below) |
| NO3 | `GET /health/vehicles/{v}/odometer/history?limit&offset` | Audit history |

```json
// NO2 response
{ "status": true, "data": {
  "km": 129239.7, "source": "estimated",
  "reference": { "km": 129204, "source": "manual", "recordedAt": "2026-12-10T08:00:00.000Z" },
  "accumulatedKm": 35.7, "appliedTripIds": ["trip-mi3k2a-7q"],
  "version": 12, "updatedAt": "2026-12-11T09:00:03.000Z" } }
```

## 5. Data model

- `odometer_readings`: `vehicle_id, km DECIMAL(10,3), source, recorded_at, received_at, device_id, note, idempotency_key`; unique `(vehicle_id, idempotency_key)`.
- `trips`: existing; unique `(vehicle_id, trip_id)`; add `deleted_at`.
- `odometer_updates` (append-only): `vehicle_id, previous_km, new_km, difference_km, cause, source, trip_id, reason, created_at`.

## 6. Rules the server must guarantee

1. **Trip idempotency:** one trip per `(vehicle_id, trip_id)`. A repeat with another distance is an edit (apply the difference only).
2. **Compute, do not increment:** `reference.km + Σ km of trips not covered by the reference`. Trips ending before the reference contribute 0; overlapping trips count once.
3. **Atomicity:** storing the trip and the new value in one transaction.
4. **Concurrency:** lock the vehicle row, or use `version` with `If-Match` → `412`.
5. **Multi-device:** estimates from devices are informational; NO2 is authoritative.
6. **Offline:** accept late and out-of-order trips; keep idempotency keys ≥ 30 days.
7. **Conflicts:** a lower confirmed reading is stored and flagged `ODOMETER_DECREASED`. It becomes the reference only for a `manual` reading with a reason. Newer time alone is not enough.
8. **Isolation:** every query filtered by vehicle **and** owner.

## 7. Authentication and ownership

Bearer token required (BACKEND_API_REQUIREMENTS.md §2.5). `401` without it; `403` when the vehicle is not the caller's. The vehicle in the body must equal the path (`409 VEHICLE_ID_MISMATCH`).

## 8. Errors

| Status | Code | App behaviour |
|---|---|---|
| 400/422 | `INVALID_FIELD`, `IMPLAUSIBLE_DISTANCE` | Moved to the failed list |
| 401/403 | `UNAUTHORIZED`, `NOT_OWNER` | Kept, retried with backoff |
| 404 | route not deployed | Kept, retried after 24 h |
| 409 | `VEHICLE_ID_MISMATCH`, `IDEMPOTENCY_KEY_REUSED` | Moved to the failed list |
| 412 | stale version | Moved to the failed list |
| 429/5xx | — | Retried with the same key |

## 9. Backward compatibility

All new fields are optional, and unknown fields must be ignored. Older app versions keep working. Enumerations keep `ecu|manual|estimated`.

## 10. Required backend tests

1. Same trip twice (same and new idempotency key): counted once.
2. Same trip with another distance: difference only.
3. Two devices posting the same drive at the same time: counted once.
4. Concurrent trips on one vehicle: no lost update.
5. Late trip before a manual reading: contributes 0.
6. Trips in any order: same value.
7. Deleted trip: subtracted and reported as deleted.
8. Failure inside the transaction: neither trip nor value is stored.
9. Estimated reading after an ECU reading: reference unchanged.
10. Another owner's vehicle: `403`, nothing revealed.

## 11. Backend implementation status (2026-12-12)

Implemented in `controllers/health-sync.ts` and `helpers/odometer.ts`, following owner decisions D1–D8. Not deployed; MongoDB, so §5's SQL types do not apply.

| Item | Implemented as |
|---|---|
| §3.1 N11 | Already met: decimals, `source`, `recordedAt`, `note`, `409 IDEMPOTENCY_KEY_REUSED`. No `device_id` (no source for it). |
| §6.7 warning | N11 returns `warning: "ODOMETER_DECREASED"` when `km` is lower than the reference in force at its `recordedAt` (was: lower than the previous confirmed reading). A justified manual correction is flagged too and still becomes the reference. |
| §3.2 N13 | `since=<ISO>` (≥, by `received_at`, oldest first, indexed) returns live trips **and** tombstones `{ trip_id, deleted: true, received_at }`. Without `since`: unchanged shape, deleted trips left out. Bad `since`: `400 INVALID_SINCE`. |
| N12 edits | Same `trip_id`, different body = edit, newest received wins (`200`). Same body = replay. |
| N12 after delete | `409 TRIP_DELETED`; the trip stays deleted. |
| NO1 | `DELETE …/trips/{tripId}` → `200 { tripId, deleted: true }`, also for a repeat or an unknown trip (nothing stored for an unknown one). |
| NO2 | Computed on every read (no stored total). Fields as in §4; `km` is `null` without an `ecu`/`manual` reading. `version` is the time (ms) of the last change that can affect the value, not a counter. |
| NO3 | `GET …/odometer/history?limit&offset` → `{ results: [{ km, source, recordedAt, receivedAt, note, warning }], totalCount }`, newest reading first. Readings only; trips stay in N13. |
| §6.2 rules | Reference = latest confirmed reading not lower than the previous one; a lower one only if `manual` with a non-empty `note`. Trips that **started** before the reference count 0. Trips overlapping in time count once (longest distance). Trips without `distance.km` count 0. |
| §6.6 | Idempotency keys kept 30 days. |
| §7 auth | **Corrected 2026-12-17:** on this branch the token was ignored and any vehicle could be read by its id. Ownership is checked from `feature/auth-fleet` on: a vehicle the caller cannot reach → `404 VEHICLE_NOT_FOUND`. |
