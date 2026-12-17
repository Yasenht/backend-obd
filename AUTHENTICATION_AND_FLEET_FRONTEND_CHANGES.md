# Accounts and Fleets — Changes Required in the App

Reply to `AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md`. Paths, bodies, field names and codes follow that document. This file lists only what differs, what changes for existing screens, and what is not built.

> **Not deployed yet.** Phases 0 to 5 are implemented and tested locally only. No real email was sent and no real Gemini call was made. Keep the current fallbacks until the backend team confirms deployment, and keep `AUTH_REQUIRED=false`: sign-in stays optional.

## 1. Summary

| # | Change | App work |
|---|---|---|
| 1 | A bad or expired token now answers `401` on **every** route, also where a token is optional | **Required** |
| 2 | After sign-in, vehicles stored without an account answer `404` until they are added again | **Required** |
| 3 | Without a token, only vehicles that have no owner can be reached | **Required** |
| 4 | `health/sync`, `health/vehicles/profiles` and name search need an account | **Required** |
| 5 | Trip routes: `404 VEHICLE_NOT_FOUND` instead of `403 NOT_OWNER` | **Required** |
| 6 | The earlier email login is replaced by AU1 to AU17 | Check that nothing calls it |
| 7 | Fleet endpoints FL1 to FL23 | Connect; see section 5 |
| 8 | Fleet assistant (FL22) | Connect; see section 6 |

## 2. Tokens

| Request | Answer |
|---|---|
| No token, vehicle without an owner | Works as today |
| No token, vehicle that has an owner | `404 VEHICLE_NOT_FOUND` |
| No token, route that always needs an account | `401 UNAUTHENTICATED` |
| Invalid or expired token, any route outside `auth/` | `401 UNAUTHENTICATED`, even for a vehicle without an owner |
| Valid token, vehicle the account cannot reach | `404 VEHICLE_NOT_FOUND` |
| Valid token, fleet member without the permission | `403 FORBIDDEN` |

Until now vehicle and health routes ignored the token. An old token in the header was harmless; now it fails the request. Refresh before repeating, or send no token at all when signed out.

An access token lasts 15 minutes. These routes always need one: `fleets/…`, the trip route endpoints, `GET health/sync`, `GET health/vehicles/profiles`, and the signed-in routes of `auth/`.

A `404` **with** a code comes from the route. A `404` **without** a code means that the route is not deployed.

## 3. Vehicles after sign-in

A signed-in account does not see a vehicle that was stored without one. The app has to send `POST vehicles/` again with the token:

| Case | Answer |
|---|---|
| The VIN belongs to a vehicle without an owner | `201` with the **same `_id`**, now owned by the account |
| The account already owns this VIN | `200` with the stored vehicle. The sent fields are **not** saved |
| Another account owns this VIN | `201` with a separate, new vehicle. Nothing says that the VIN exists elsewhere |
| New VIN | `201` with a new vehicle |
| No token, VIN already stored without an owner | `409 VEHICLE_ALREADY_REGISTERED`, as today |

In the first case the **older records on the server stay hidden** until the backend team has checked the claim by hand. Lists are then empty although the car is not new. Suggested text: "Older records are being reviewed." Records still on the phone can be uploaded normally.

Search without a token answers only to a complete 17-character VIN of a vehicle without an owner.

## 4. Existing screens used by fleet members

The permission for each route is in §4.2 of the requirements. What the app may notice:

| Screen | Behaviour |
|---|---|
| Trips | A driver sees only trips recorded with their own account. `fuel` is missing without `fuel.view` |
| Maintenance plan | Without `maintenance.create`, `items` are ignored and the answer is still `200`. `items: []` never erases a stored plan |
| Notifications | `read` and `acknowledgedAt` are stored per person. `resolvedAt` is shared |
| Scans | Without `diagnostics.history`, a driver can read back only scans they recorded |
| Uploads after an assignment ended | Scans, trips, odometer readings, fault codes, live recordings and phone alerts are accepted for 7 days if they were made during the assignment. Other writes answer `404`. Reading stops at once |
| Vehicle assistant | Chats belong to the person. A fleet owner cannot read a driver's chats |

## 5. Fleets

| Subject | Server |
|---|---|
| Ids | Plain 24-character hex strings such as `6b2403c6fb14e57a9de4d31e`, without prefixes like `flt_`. Treat every id as text |
| Connected | Last data at most **150 s** old, as in the app. The `90` in §20 of the requirements is outdated |
| `null` and `0` | `null` means unknown, `0` means known to be zero. Show them differently |
| `maintenanceCost`, `currency` (report) | Always `null`: no cost is stored |
| `dueMaintenance` | At most 500 km or 7 days left. Overdue items are counted only as overdue |
| Location | Only with the driver's consent and for members with `routes.view`. Deleted when consent is withdrawn, and after 30 days |
| Fleets per account | One. A second one answers `409 FLEET_LIMIT_REACHED` |
| New alerts | `tripCompleted`, `vehicleCommunicationLost` and maintenance alerts are created by the server. Do not create them on the phone |

## 6. Fleet assistant

`fleets/{id}/assistant/…` uses A1 to A14 of the vehicle assistant with the same bodies and answers. It needs `assistant.use` **and** `fleet.stats.view`, so only owners and managers can have it.

| Subject | Behaviour |
|---|---|
| `vehicleId` in bodies | `fleet:<id>`. Another value: `409 VEHICLE_ID_MISMATCH` |
| `vehicleId` in answers and sources | Always exactly `fleet:<id>` |
| Conversation id | In `id`, as in A1, not in `conversationId` as the example in §16.1 shows |
| `context`, `liveData` | Accepted but **not used**. Send `context: {}` and `liveData: {"available": false, "reason": "fleet"}` |
| `sources` | `type: "vehicle_profile"` with the vehicle's id in `id`, and `type: "dtc"` with the code in `id` |
| `suggestedActions`, `components` | Always empty |
| A15 (`messages/{m}/sources`) | Not available for fleets. Sources are inside the message |
| Limit | 30 questions a day per account: `429 RATE_LIMITED` with `Retry-After` |
| Membership ended | `404 FLEET_NOT_FOUND`. Remove the chats from the phone too |

Each question uses the vehicles and permissions of that moment. An older answer in the same chat may name a vehicle that the person can no longer reach.

Example:

```http
POST /api/fleets/6b2403c6fb14e57a9de4d31e/assistant/conversations
Authorization: Bearer <accessToken>
Content-Type: application/json

{ "requestId": "conv-7f3a", "vehicleId": "fleet:6b2403c6fb14e57a9de4d31e",
  "language": "ar", "title": "أي السيارات أولاً؟", "source": "fleet_dashboard" }
```
```json
{ "status": true, "data": {
  "id": "cnv_…", "vehicleId": "fleet:6b2403c6fb14e57a9de4d31e",
  "title": "أي السيارات أولاً؟", "createdAt": "2026-12-17T10:20:00.000Z",
  "updatedAt": "2026-12-17T10:20:00.000Z", "lastMessagePreview": null, "messageCount": 0 } }
```

## 7. Not built

| Subject | Effect in the app |
|---|---|
| Push notifications, SSE | Keep polling |
| Account deletion | Needed for the App Store and Google Play (Q5). Needs a decision, a route and a screen |
| Confirming the email of a managed member (Q3) | These members cannot use "forgot password". The owner resets their access |
| `trips.view` (Q8) | §4.2 is used instead |
| Revoking a member for good, transferring or closing a fleet (Q6) | By hand, on the server |

## 8. Suggested app tests

1. Expired access token on `GET …/odometer` → `401`, one refresh, one repeat.
2. Sign in on a phone with a car stored earlier → `404`, the car is added again, same `_id`, uploads continue.
3. Sign out → no `Authorization` header is sent, not an old one.
4. A driver's assignment ends → reading answers `404`, pending trips still upload.
5. A driver with an empty plan saves → the owner's plan is unchanged.
6. The owner asks the fleet assistant → every `vehicleId` is `fleet:<id>`.
7. Managed member, first sign-in → `PASSWORD_CHANGE_REQUIRED` opens the password screen.
