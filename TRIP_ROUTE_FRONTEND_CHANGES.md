# Trip Route and Telemetry — Changes Required in the App

Reply to `TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md`. Conventions unchanged: base path `/api`, envelope `{status, data}`, errors `{status: false, messages: [{code, message, field?}]}`, ids `vehicle:<id>` URL-encoded.

> **Not deployed yet.** Implemented and tested locally only. Builds on the odometer changes (trip deletion NO1), which are not deployed either. Keep sending no coordinates until the backend team confirms deployment **and** the app signs users in (section 3).

## 1. Summary

| # | Change | App work |
|---|---|---|
| 1 | Trip summary (N12) accepts the §3 fields; any `end_reason` text | None; trips that failed with `422` before can be resent |
| 2 | `odometer.start_km` is fixed after its first saved value | Check |
| 3 | Route endpoints NR1–NR4 **require a signed-in user** | **Required: sign-in** |
| 4 | Route uploads in parts, gzip allowed | Required |
| 5 | Errors differ from §8 of the requirements | Required |
| 6 | Deleting a trip or vehicle deletes its route | Wording |

## 2. Trip summary (N12, N13)

Since the decision of 2026-12-17 these requests need a token too, like every other request.

- `end_reason`: any text of 1–40 characters (for example `deviceDisconnected`, `ecuConnectionLost`). Trips with these values were rejected with `422` before this change.
- New fields are checked when present; `null` is always allowed and means unknown:

| Field | Rule |
|---|---|
| `distance.method`, `fuel.used_method` | Text ≤ 60 |
| `fuel.type` | Text ≤ 40 |
| `fuel.start_level_pct`, `fuel.end_level_pct` | 0–100 |
| `fuel.refuel_detected`, `gps.available` | Boolean |
| `gps.note` | Text ≤ 500 |
| `gps.source` | Text ≤ 60 |
| `gps.point_count`, `gps.gap_count` | Integer ≥ 0 |

- **`odometer.start_km`** (and `start_source`) keeps the **first value saved**. A later version of the trip with another value, or without one, still returns the first. If the first save had `null`, the first real value is kept.
- Editing a trip: same `trip_id`, new body → `200`, newest wins. There is **no `version` / `If-Match`** for trips (owner decision).
- Partial trips stay partial. N13 never contains route points.

## 3. Sign-in is required for routes

All four route endpoints need `Authorization: Bearer <accessToken>`. Sign-in works as in `LOGIN_FRONTEND_GUIDE.md`: by **username**, with a confirmed email. The earlier email login is gone.

**Changed on 2026-12-17** (accounts and ownership):

- The vehicle needs an **owner**. `POST /api/vehicles/` with a token registers it for the signed-in account. A vehicle stored without an account is attached the same way, under the same `_id`.
- The owner may do everything. A fleet member needs `trips.record` to upload or delete a route and `routes.view` to read one. Only the owner may delete all routes (NR4).
- Another account's vehicle, an unknown vehicle and a vehicle without an owner all answer **`404 VEHICLE_NOT_FOUND`**, so nothing is revealed. This replaces `403 NOT_OWNER`.

## 4. Route endpoints

### NR1 — upload one part

```http
PUT /api/health/vehicles/vehicle%3Aveh_123/trips/trip-mi3k2a-7q/route/0
Authorization: Bearer <token>
Content-Type: application/json
Content-Encoding: gzip        (optional)

{ "source": "freematics_gnss", "last": true,
  "points": [[1765440000000, 24.7136, 46.6753, 50, 600, 270, 9]] }
```
```json
{ "status": true, "data": { "part": 0, "stored": 1 } }
```

- Point: `[time ms UTC, latitude, longitude, speed km/h?, altitude m?, heading 0–360?, satellites?]`. The optional values may be omitted or `null`.
- `part`: 0–999. 1–1,000 points per part. Body ≤ 512 KB, or ≤ 256 KB gzip that expands to ≤ 512 KB.
- Times must increase within a part **and across parts** (part 1 starts after part 0 ends).
- Sending the same part again **replaces** it, so retries are safe.
- `source` is stored as sent and returned. **Never label phone location `freematics_gnss`**: use a different value such as `phone_gps`. The server cannot tell them apart.
- Points are stored exactly as sent: no snapping, gap filling or smoothing.
- A part may be sent **before or after** the trip summary.
- `last` is stored and returned. The server does not check that all parts arrived.

### NR2 — read part by part

```http
GET /api/health/vehicles/{v}/trips/{tripId}/route?after=-1&limit=5
```
```json
{ "status": true, "data": { "tripId": "trip-mi3k2a-7q",
  "parts": [{ "part": 0, "source": "freematics_gnss", "last": false, "points": [[…]] }],
  "hasMore": true, "nextAfter": 4 } }
```

- `after`: last part already read (default `-1`). `limit`: parts per answer, 1–10 (default 5).
- Read on with `after = nextAfter` while `hasMore` is `true`.
- No route, or a deleted trip: `200` with `parts: []`.

### NR3 / NR4 — delete

| Endpoint | Answer |
|---|---|
| `DELETE …/trips/{tripId}/route` | `{tripId, deletedParts}` |
| `DELETE …/vehicles/{v}/routes` | `{deletedParts}` |

Both are safe to repeat.

## 5. Errors (replaces §8 of the requirements)

| HTTP | `code` | When | App |
|---|---|---|---|
| 401 | `UNAUTHENTICATED` | No token, or an invalid or expired one (not `UNAUTHORIZED`) | Refresh or sign in; keep the route on the phone |
| 403 | `FORBIDDEN` | Fleet member without the permission | Keep on the phone; do not retry automatically |
| 404 | `VEHICLE_NOT_FOUND` | Unknown vehicle, or one the caller cannot reach | Keep on the phone; do not retry automatically |
| 409 | `TRIP_DELETED` | The trip was deleted | **Delete the route on the phone**; do not retry |
| 413 | `PART_TOO_LARGE` | Body too large | Split into smaller parts |
| 415 | `UNSUPPORTED_ENCODING` | `Content-Encoding` other than gzip | Send JSON or gzip |
| 400 | `INVALID_FIELD`, `INVALID_JSON`, `INVALID_BODY` | Bad part number, broken JSON or gzip | Failed list |
| 422 | `INVALID_POINT` | A bad point; `field` is `points[i]`; also times not increasing across parts | Failed list |
| 422 | `INVALID_FIELD` | Missing `source`, no points or more than 1,000 | Failed list |
| 503 | `ROUTES_UNAVAILABLE` | Route storage not configured on the server | Keep on the phone, retry later |

A `404` **with** a code comes from these routes. A `404` **without** a code means that the route is not deployed.

Error messages never contain coordinates, only the point index.

## 6. Deletion and privacy

- **Deleting a trip** (`DELETE /health/vehicles/{v}/trips/{tripId}`) deletes its route at once. The trip summary stays on the server as a deleted entry.
- **Deleting a vehicle** deletes all its routes.
- Changing a vehicle's identity (migration, H6) does **not** move routes, on purpose: they stay under the old id and are not shown under the new one.
- Routes are encrypted on the server. HTTPS and backup retention are deployment matters for the backend team (§6.3, §6.5).

Suggested wording: "Deleting a trip removes its route. The trip summary is kept." Do not promise that the trip summary itself is erased.

## 7. Suggested app tests

1. A trip with `end_reason: "ecuConnectionLost"` uploads (`201`).
2. Upload a 6,000-point route in 6 parts (gzip) and read it back in pages; points equal.
3. Resend part 2 → no duplicate points.
4. A route for a trip deleted on another phone → `409`, route removed from the phone.
5. Signed out → `401`, the route stays on the phone and uploads after sign-in.
6. Phone location labelled `phone_gps` stays `phone_gps` when read back.
7. Edit a trip with another `odometer.start_km` → the first value is returned.
