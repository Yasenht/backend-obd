# Trip Route and Telemetry — Backend Requirements

Extends `BACKEND_API_REQUIREMENTS.md` (conventions) and `ODOMETER_SYNCHRONIZATION_BACKEND_REQUIREMENTS.md` (odometer). Nothing in the backend was changed, and deployment is **not verified** from this repository.

> **Routes are not uploaded today.** The API has no login, so anyone could read a person's movements. §4 must be protected by §6 **before** the app sends any coordinates.

## 1. Existing endpoints analyzed

| Endpoint | Verdict |
|---|---|
| `POST /health/vehicles/{v}/trips` (N12) | Reuse; accept the new fields in §3 |
| `GET /health/vehicles/{v}/trips` (N13) | Reuse; return the new fields |
| `POST /health/vehicles/{v}/odometer` (N11) | Reuse unchanged |
| `POST /health/vehicles/{v}/live-recordings` (N14) | Not suitable: capped at 20,000 samples and not linked to a trip |
| `POST /vehicles/{id}/telemetry/` (E6) | Not suitable: speed and voltage only |

## 2. Limitations

1. No authentication or ownership check.
2. No endpoint stores a route.
3. No way to delete a trip (see NO1 in the odometer requirements).

## 3. Trip payload: new fields

All optional; unknown fields must be ignored.

```json
{ "schema": "trip_summary_v1", "trip_id": "trip-mi3k2a-7q", "vehicle_id": "vehicle:veh_123",
  "end_reason": "ecuConnectionLost", "completeness": "complete",
  "distance": { "km": 35.7, "method": "speed_integration", "coverage_ratio": 0.97 },
  "odometer": { "start_km": 129204, "start_source": "manual", "end_km": 129239.7, "end_source": "estimated" },
  "fuel": { "used_l": 3.0, "used_method": "fuel_rate_integration", "coverage_ratio": 0.95,
            "type": "petrol", "start_level_pct": 65, "end_level_pct": 60, "refuel_detected": false },
  "gps": { "available": true, "note": "…", "source": "freematics_gnss", "point_count": 420, "gap_count": 1 } }
```

- New `end_reason` values: `deviceDisconnected`, `ecuConnectionLost`. Accept unknown values as text.
- Partial trips are final records: never reject or upgrade them.
- `null` means unknown, never 0.
- `odometer.start_km` must not change after the first save.

## 4. Proposed route endpoints

| # | Endpoint | Purpose |
|---|---|---|
| NR1 | `PUT /health/vehicles/{v}/trips/{tripId}/route/{part}` | Upload one part of a route |
| NR2 | `GET /health/vehicles/{v}/trips/{tripId}/route?after=<part>` | Read a route, part by part |
| NR3 | `DELETE /health/vehicles/{v}/trips/{tripId}/route` | Delete one route |
| NR4 | `DELETE /health/vehicles/{v}/routes` | Delete all routes of a vehicle |

```json
PUT /api/health/vehicles/vehicle%3Aveh_123/trips/trip-mi3k2a-7q/route/0
Authorization: Bearer <token>
{ "source": "freematics_gnss", "last": true,
  "points": [ [1765440000000, 10.000000, 20.000000, 50, 120, 270, 9] ] }
```
```json
{ "status": true, "data": { "part": 0, "stored": 1 } }
```

- Point = `[time ms UTC, latitude, longitude, speed km/h?, altitude m?, heading°?, satellites?]`.
- Up to 1,000 points per part, gzip accepted. `PUT` makes a repeat harmless.
- Reject: latitude outside ±90, longitude outside ±180, `(0,0)`, times not increasing (`422`).
- **Do not** snap points to roads, fill gaps or smooth the line. Deriving `gap_count` is fine.
- `source` must be kept; phone location must never be labelled `freematics_gnss`.

## 5. Data model

- `trips`: add `fuel_start_pct`, `fuel_end_pct`, `fuel_type`, `refuel_detected`, `route_source`, `route_point_count`, `route_gap_count`, `updated_at`.
- `trip_route_parts`: `vehicle_id, trip_id, part, points (compressed), created_at`; unique `(vehicle_id, trip_id, part)`; deleted with the trip.

## 6. Security and privacy (required before routes are sent)

1. Bearer token on every request; `401` without it.
2. The vehicle **and** trip must belong to the caller; otherwise `403`, revealing nothing.
3. HTTPS only; routes encrypted at rest.
4. No coordinates in logs, analytics, error messages or AI prompts.
5. Deleting a trip or vehicle deletes its routes, backups included, within 30 days.
6. Routes are never returned in trip lists; only NR2 returns them.

## 7. Behaviour

- **Idempotency:** one trip per `(vehicle_id, trip_id)`; mileage applied once (odometer requirements §6).
- **Offline:** trips may arrive days late and out of order; route parts may arrive before or after the trip.
- **Concurrency:** same part from two requests: last complete one wins; trip edits use `version`/`If-Match`.
- **Pagination:** trips `limit`/`offset`; routes by part.
- **Backward compatibility:** older apps send none of the new fields.

## 8. Errors

| Status | Code | App behaviour |
|---|---|---|
| 401/403 | `UNAUTHORIZED`, `NOT_OWNER` | Kept on the phone |
| 404 | route not deployed | Retried after 24 h |
| 409 | `VEHICLE_ID_MISMATCH` | Failed list |
| 413 | `PART_TOO_LARGE` | Failed list |
| 422 | `INVALID_POINT` | Failed list |
| 429/5xx | — | Retried with backoff |

## 9. Required tests

1. Same trip twice: stored once, mileage once.
2. Same route part twice: no duplicate points.
3. Partial trip stored as partial.
4. Trip without the new fields accepted.
5. Another owner's trip or route: `403`.
6. No token: `401`.
7. Invalid or out-of-order points rejected.
8. Deleting a trip removes its route.
9. Long route (6,000 points) uploaded and read in parts.
10. No coordinates in logs or list responses.

## 10. Backend implementation status (2026-12-12)

Implemented on branch `feature/trip-routes` (built on `feature/odometer-synchronization`), following owner decisions T1–T6. Not deployed. App-facing details: `TRIP_ROUTE_FRONTEND_CHANGES.md`.

| Item | Status |
|---|---|
| §3 | Done. `end_reason` accepts any text ≤ 40. New fields checked; `null` = unknown. `odometer.start_km` keeps its first saved value |
| §4 NR1–NR4 | Done in `controllers/health-routes.ts`. Parts 0–999, ≤ 1,000 points, gzip accepted, `422 INVALID_POINT` (also across parts), `PUT` replaces |
| §5 | `tripRouteParts` collection, unique `(vehicleKey, tripId, part)`. Trip fields stay in the stored payload (MongoDB); no extra columns |
| §6.1–6.2 | Bearer token required on NR1–NR4 only (`401 UNAUTHENTICATED`). **Changed 2026-12-17 (owner decision F6, `feature/auth-fleet`):** unknown or foreign vehicle → `404 VEHICLE_NOT_FOUND`, no longer `403 NOT_OWNER`; fleet members need `trips.record` to write and `routes.view` to read, else `403 FORBIDDEN` |
| §6.3 | Parts are gzip-compressed and encrypted with AES-256-GCM (`ROUTE_ENCRYPTION_KEY`), bound to trip and part. Without the key: `503 ROUTES_UNAVAILABLE`. HTTPS: hosting |
| §6.4 | Errors name the point index only. Routes never reach trip lists or AI prompts. No coordinates in the server log (checked) |
| §6.5 | Trip deletion (NO1) and vehicle deletion (H7) delete routes. Identity migration (H6) never moves routes. Backups: Atlas retention (owner) |
| §7 concurrency | Trips: newest wins, no `version`/`If-Match` (T6-A) |
| §9 tests | 1–4, 7–10 verified (unit + isolated server); 5–6 verified on the isolated server |
