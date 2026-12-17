# Odometer Synchronization — Changes Required in the App

Reply to `ODOMETER_SYNCHRONIZATION_BACKEND_REQUIREMENTS.md`. Same conventions: base path `/api`, envelope `{status, data}`, errors `{status: false, messages: [{code, message, field}]}`, ids `vehicle:<id>` (URL-encoded), UTC timestamps with `Z`.

> **Not deployed yet.** Everything below is implemented and tested locally only. Keep the current `404` fallback until the backend team confirms deployment.

## 1. Summary

| # | Change | App work |
|---|---|---|
| 1 | Resubmitting a trip with new contents is now an **edit** (`200`), not `409` | Required |
| 2 | New error `409 TRIP_DELETED` | Required |
| 3 | New `DELETE …/trips/{tripId}` | Required |
| 4 | `GET …/trips?since=` returns changes and deletions | Required for multi-device |
| 5 | New `GET …/odometer`: the value computed by the server | Required |
| 6 | A lower odometer correction needs `source: "manual"` **and a note** | Required |
| 7 | `ODOMETER_DECREASED` warning is now relative to the reference | Message wording |
| 8 | New `GET …/odometer/history` | Optional |
| 9 | Error codes differ from the table in §8 of the requirements | Required |

## 2. Trips (N12)

### 2.1 Editing a trip
Send the trip again with the **same `trip_id`** and the same `Idempotency-Key` (it must still equal `trip_id`).

| Request | Response |
|---|---|
| New trip | `201 { tripId }` |
| Same `trip_id`, same body (retry) | Original result, replayed |
| Same `trip_id`, different body (edit) | `200 { tripId }`; the newest one received wins |

The server counts the trip once and uses its latest distance. **Remove any handling that expected `409 IDEMPOTENCY_KEY_REUSED` for trips.**

### 2.2 `409 TRIP_DELETED`
Returned when a trip that was deleted (on any device) is submitted again with new contents. The trip stays deleted.

- Remove the outbox entry and delete the trip locally. **Do not show an error to the user** and do not move it to the failed list.
- A byte-identical retry of a request that already succeeded may still return its original `2xx`. The trip remains deleted on the server either way.

### 2.3 Fields the calculation depends on
- Send `ended_at` whenever it is known. Without it, the server uses `started_at + duration_s`.
- Send `distance.km` whenever it is known. A trip without it adds **0 km**.

## 3. Deleting a trip (NO1)

```http
DELETE /api/health/vehicles/vehicle%3Aveh_123/trips/trip-mi3k2a-7q
```
```json
{ "status": true, "data": { "tripId": "trip-mi3k2a-7q", "deleted": true } }
```

- Safe to retry: a repeat, or a trip the server never received, also returns `200`.
- **If the trip's POST is still waiting in the outbox, cancel that POST.** If it is sent after the DELETE, it gets `409 TRIP_DELETED` (see 2.2).
- `400 INVALID_FIELD` when `tripId` is empty or longer than 200 characters.
- **User-facing wording:** the trip disappears from the app, from other devices, from the health score and from the AI assistant. Its stored summary is **kept on the server** for now. Do not tell users the data is "permanently erased".

## 4. Reading changes from other devices (N13 `since`)

```http
GET /api/health/vehicles/{v}/trips?since=2026-12-11T09:00:00.000Z&limit=100&offset=0
```
```json
{ "status": true, "data": { "results": [
  { "schema": "trip_summary_v1", "trip_id": "trip-b", "distance": { "km": 22 }, "received_at": "2026-12-12T09:49:20.969Z" },
  { "trip_id": "trip-a", "deleted": true, "received_at": "2026-12-12T09:49:21.020Z" }
], "totalCount": 2 } }
```

- Returns every trip **created, edited or deleted** at or after `since` (`received_at ≥ since`), **oldest first**.
- A result with `deleted: true` is a deletion: remove that trip locally. Other results are full trips: insert or replace by `trip_id`.
- **Cursor:** store the largest `received_at` you received and send it as the next `since`. It is server time, so **never use the device clock** for this value. Because the boundary is inclusive, the last item comes back again; the insert-or-replace above handles that.
- **Paging:** keep `since` fixed for one sync and increase `offset` (`limit` up to 500) until `offset ≥ totalCount`. You may see an item twice but never miss one.
- **First sync:** `since=1970-01-01T00:00:00.000Z`.
- `since` must include an offset (`Z`). Otherwise the server returns `400 INVALID_SINCE`.
- **Without `since`**, the response is unchanged (newest first, no deletion entries), but deleted trips are left out. A trip missing from this list is not proof that it was deleted, so use `since` to detect deletions.

## 5. Odometer value (NO2)

```http
GET /api/health/vehicles/{v}/odometer
```
```json
{ "status": true, "data": {
  "km": 129239.7, "source": "estimated",
  "reference": { "km": 129204, "source": "manual", "recordedAt": "2026-12-10T08:00:00.000Z" },
  "accumulatedKm": 35.7, "appliedTripIds": ["trip-a", "trip-b"],
  "version": 1797068960982, "updatedAt": "2026-12-12T09:49:20.982Z" } }
```

- **This value is authoritative.** When it arrives, replace the locally computed value with it.
- `km` keeps decimals (to the metre); round only when displaying.
- `km`, `source` and `reference` are **`null`** when the vehicle has no `ecu` or `manual` reading. Keep the local value in that case.
- `source` is `estimated` when trips were added to the reference. Otherwise it is the reference's source.
- `version` is **a millisecond timestamp, not a counter**. It increases with every change that can affect the value. Use it only to tell whether the value changed; it is not sent back anywhere (no `If-Match`, no `412`).
- **Suggested display while offline** (recommendation): server `km` plus the `distance.km` of local trips the server has not yet acknowledged and that started at or after `reference.recordedAt`.
- Fetch it when you already sync (vehicle selection, return to foreground, at most every 15 min), and after the outbox has finished sending.

### How the server computes it
Mirror these rules if the app computes its own estimate, so the two agree:

1. **Reference:** the confirmed readings (`ecu`, `manual`) are taken in time order. A reading becomes the reference if it is not lower than the current reference. `estimated` readings are never the reference, and a newer time alone is not enough.
2. **A lower reading becomes the reference only if `source` is `manual` and `note` is non-empty** (the note is the reason). See section 6.
3. Trips that **started** before `reference.recordedAt` add 0 km, even if they ended after it.
4. Trips whose time ranges **overlap** (for example the same drive recorded by two phones) count once, using the longest distance.
5. Deleted trips add nothing.

## 6. Correcting the odometer downward (N11)

When the user enters a reading lower than the current value (cluster replaced, typo fixed), the server accepts it as the new reference **only** if it is sent as:

```json
{ "km": 129150.5, "source": "manual", "recordedAt": "2026-12-11T10:00:00.000Z", "note": "Instrument cluster replaced" }
```

- **Make the reason field mandatory in this case.** A manual reading without a note, or an `ecu` reading, is stored but does **not** change the value.
- Response: `201 { "accepted": true, "warning": "ODOMETER_DECREASED" }`. The warning is expected here; show it as information, not as an error.

## 7. `ODOMETER_DECREASED` warning (N11)

A reading now gets `warning: "ODOMETER_DECREASED"` when it is lower than the **reference in force when it was recorded**. Before, it was compared with the previous confirmed reading. The request still succeeds (`201`). Suggested wording: "This reading is lower than the vehicle's recorded odometer."

## 8. Reading history (NO3, optional)

```http
GET /api/health/vehicles/{v}/odometer/history?limit=20&offset=0
```
```json
{ "status": true, "data": { "results": [
  { "km": 129150.5, "source": "manual", "recordedAt": "2026-12-11T10:00:00.000Z",
    "receivedAt": "2026-12-12T09:54:06.520Z", "note": "Instrument cluster replaced", "warning": "ODOMETER_DECREASED" }
], "totalCount": 4 } }
```

Every stored reading (all sources), newest `recordedAt` first. It can replace reading the history from the maintenance plan (N10) for display. Trips are not included; they come from N13.

## 9. Error codes: corrections to the §8 table

| Situation | What the server actually returns | App behaviour |
|---|---|---|
| Validation failure | `422 INVALID_FIELD` (`400` for bad JSON, `INVALID_SINCE`, or `INVALID_FIELD` on DELETE) | Failed list |
| Body too large | `413` | Failed list |
| Trip deleted | `409 TRIP_DELETED` | Drop silently (2.2) |
| Vehicle in body ≠ path | `409 VEHICLE_ID_MISMATCH` | Failed list |
| Same key, different body (readings) | `409 IDEMPOTENCY_KEY_REUSED` | Failed list |
| Identical request still running | `429 REQUEST_IN_PROGRESS` with `Retry-After` | Retry with the same key |
| Unknown vehicle, or one the caller cannot reach | **`404`** with code `NOT_FOUND` or `VEHICLE_NOT_FOUND` | Not "route not deployed"; check `messages[0].code` |
| A token is sent but is invalid or expired | **`401 UNAUTHENTICATED`** | Refresh, then repeat |
| Fleet member without the permission | **`403 FORBIDDEN`** | Keep the reading; do not retry automatically |
| `IMPLAUSIBLE_DISTANCE`, `412`, the codes `UNAUTHORIZED` and `NOT_OWNER` | **Not returned** by these endpoints | — |

**Corrected on 2026-12-17.** An earlier version said that another owner's vehicle already returned `404`. That was wrong: on the odometer branch these routes ignore the token, and any vehicle can be read by its id. The table above describes the server once the accounts work (`feature/auth-fleet`) is deployed. A token then stays optional only for vehicles without an owner. Details: `AUTHENTICATION_AND_FLEET_FRONTEND_CHANGES.md`.

## 10. Retries

Idempotency keys are now kept **30 days** (was 14). A replay after that is processed again, which is safe: a trip is updated by `trip_id`, and an identical reading (same `recordedAt`, `km`, `source`) is stored once.

## 11. Suggested app tests

1. Edit a synced trip's distance → `200`; the odometer changes by the difference only.
2. Delete a trip on phone A → phone B's `since` sync removes it, and its odometer drops.
3. Phone B edits a trip that phone A deleted → `409 TRIP_DELETED`, dropped without an error message.
4. Delete a trip whose POST is still in the outbox → the POST is cancelled.
5. Lower manual reading without a reason → the UI requires one; with one → the value is corrected.
6. Vehicle with only estimated readings → `km: null`, the local value is kept.
7. Two phones record the same drive → counted once.
8. Device clock wrong → the `since` cursor still works (it uses `received_at`).
