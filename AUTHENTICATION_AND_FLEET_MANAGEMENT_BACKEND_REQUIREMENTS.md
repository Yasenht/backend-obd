# Authentication and Fleet Management — Backend Requirements

| Item | Value |
|---|---|
| Task | `AUTH-FLEET-001` — Accounts, sessions, roles and Smart Fleet Management |
| Created | 2026-12-17 |
| Status | `PENDING_BACKEND`: phases 0 to 6 are implemented and live since 2026-12-17 ([section 29](#29-backend-implementation-status-2026-12-17)) |
| Audience | The project owner, who implements the server |
| Location | Project root, as `AUTHENTICATION_AND_FLEET_MANAGEMENT_IMPLEMENTATION.md` §30.2 asks. Contents follow `Rules.md` §29.3 |
| Base URL | The value of `HEALTH_API_BASE_URL` (all paths below are relative to it) |
| App side | Written. Screens, models, HTTP layer and offline rules exist and wait for these endpoints |
| Server side | See [section 29](#29-backend-implementation-status-2026-12-17). The sections before it keep the original request |

This document is a request, not an approved contract. Words used:

- **Contract**: the app code already depends on it. Changing it needs an app change.
- **Proposal**: a server rule or number you may change without touching the app.

Paths, field names and enum values are contract. So are the error codes marked "App" in Appendix A; the other codes are proposals. Limits, lifetimes and indexes are proposals unless marked otherwise. All names, emails, VINs and tokens in examples are invented.

## Contents

1. [Task description and objective](#1-task-description-and-objective)
2. [What exists and what is missing](#2-what-exists-and-what-is-missing)
3. [Shared conventions](#3-shared-conventions)
4. [Existing APIs to reuse and change](#4-existing-apis-to-reuse-and-change)
5. [Sessions and tokens](#5-sessions-and-tokens)
6. [Accounts and passwords](#6-accounts-and-passwords)
7. [Email verification and OTP](#7-email-verification-and-otp)
8. [Email delivery service](#8-email-delivery-service)
9. [Authentication endpoints](#9-authentication-endpoints)
10. [Roles, permissions and vehicle access](#10-roles-permissions-and-vehicle-access)
11. [Fleet objects](#11-fleet-objects)
12. [Fleet endpoints](#12-fleet-endpoints)
13. [Dashboard and report numbers](#13-dashboard-and-report-numbers)
14. [Alerts and push notifications](#14-alerts-and-push-notifications)
15. [Remote telemetry and GPS](#15-remote-telemetry-and-gps)
16. [AI Fleet Assistant](#16-ai-fleet-assistant)
17. [Audit log](#17-audit-log)
18. [Logical data model](#18-logical-data-model)
19. [Security requirements](#19-security-requirements)
20. [External services and configuration](#20-external-services-and-configuration)
21. [Expected operating costs](#21-expected-operating-costs)
22. [Performance and scalability](#22-performance-and-scalability)
23. [Migration of today's vehicles](#23-migration-of-todays-vehicles)
24. [Order of work](#24-order-of-work)
25. [Acceptance criteria](#25-acceptance-criteria)
26. [Known gaps in the app](#26-known-gaps-in-the-app)
27. [Risks](#27-risks)
28. [Open questions](#28-open-questions)
29. [Backend implementation status](#29-backend-implementation-status-2026-12-17)
30. [Appendix A: error codes](#appendix-a-error-codes)
31. [Appendix B: sources checked](#appendix-b-sources-checked)

---

## 1. Task description and objective

**Description.** Add user accounts, secure sessions and multi-tenant fleets to the existing server, and put an ownership check in front of every vehicle route that exists today.

**Objective.**

1. A person signs in and sees only their own vehicles.
2. A fleet owner groups vehicles, creates driver accounts, assigns vehicles and grants permissions.
3. A driver signs in and reaches only the vehicles assigned to them, for as long as the assignment lasts.
4. No request can reach another tenant's vehicle, user or fleet by changing an id.

**Why the server must change.** The app can hide buttons. It cannot stop someone calling the API directly. Every rule here only protects data once the server enforces it.

**Main use cases.**

| # | Who | What |
|---|---|---|
| UC1 | New user | Registers, confirms the email with a 6-digit code, signs in |
| UC2 | Returning user | Opens the app without internet, keeps working, syncs later |
| UC3 | User | Forgets the password, gets a code, sets a new password |
| UC4 | Personal user | Creates a fleet from the same account and adds registered vehicles |
| UC5 | Owner | Creates a driver with a temporary password and hands it over |
| UC6 | Driver | Signs in, must change the password, then sees assigned vehicles only |
| UC7 | Owner | Assigns a car for a fixed period. Access stops by itself at the end |
| UC8 | Owner | Suspends a user. Every session ends at once |
| UC9 | Manager | Watches the dashboard, map, alerts and reports for the vehicles they may see |
| UC10 | Owner | Asks the assistant a question about the whole fleet |

**Related app code.**

| Area | Files |
|---|---|
| HTTP contract | `lib/services/auth_api.dart`, `lib/services/fleet_api.dart`, `lib/services/health_backend_api.dart`, `lib/services/session_http_client.dart` |
| Models | `lib/models/account.dart`, `lib/models/fleet.dart`, `lib/models/credential_rules.dart`, `lib/models/vehicle_notification.dart` |
| State | `lib/controllers/auth_controller.dart`, `lib/controllers/fleet_controller.dart`, `lib/services/access_policy.dart`, `lib/services/fleet_telemetry_reporter.dart` |
| Account screens | `LoginScreen`, `RegistrationScreen`, `OtpVerificationScreen`, `PasswordRecoveryScreen`, `ResetPasswordScreen`, `FirstPasswordScreen`, `AccountScreen`, `SessionManagementScreen` |
| Fleet screens | `FleetHomeScreen`, `FleetDashboardScreen`, `FleetFormScreen`, `FleetVehiclesScreen`, `FleetMembersScreen`, `DriverAccountScreen`, `FleetPermissionsScreen`, `VehicleAssignmentScreen`, `FleetMapScreen`, `FleetAlertsScreen`, `FleetReportsScreen`, `FleetSettingsScreen`, `FleetAuditScreen` |

---

## 2. What exists and what is missing

Read-only checks against the live server on 2026-12-17:

| Request | Answer | Meaning |
|---|---|---|
| `GET /api/` | Online | — |
| `GET auth/me` | `200` with `data: {}` | Some account scaffolding exists, but it returns no account. It must become `401` without a valid token (§9.8) |
| `auth/login`, `auth/register`, `users`, `fleets`, `sessions` | `404` with no `code` | Not deployed. The app shows "not available on the server yet" |
| `GET vehicles/search/` | Returns other people's vehicles, including VINs | No ownership. Known issue `BE-1`, critical |

**Everything else in this file is a proposal, not an existing endpoint.**

| Missing today | Needed for |
|---|---|
| Accounts, password storage, sessions, tokens | Everything |
| Email sending | Registration and password recovery |
| Vehicle ownership and object-level checks | Any public release, with or without fleets |
| Fleets, memberships, permissions, assignments | Fleet management |
| Vehicle status summary built from stored data | Dashboard, cards, map, reports |
| Audit log | Administration |

**Documents this file replaces in part.**

| Document | What changes |
|---|---|
| `BACKEND_REQUIREMENTS.md` §5.1 | Its register and login drafts (login by email, 30-minute token) are replaced by §9 |
| `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md` §3, rule R-AUTH-2 | It asked for `403` on another user's vehicle. Use `404 VEHICLE_NOT_FOUND` instead (§3.5). `403` confirms that the vehicle exists |

---

## 3. Shared conventions

Endpoint entries below refer to this section instead of repeating it.

### 3.1 Envelope (contract)

Success. `status` must be the boolean `true`, and the key `data` must be present even when there is nothing to return:

```json
{ "status": true, "data": { } }
```

A void operation answers `200` with `"data": null`, or `204` with an empty body. A `2xx` without the `data` key is treated as a **failure** by the app (`_interpret` in `health_backend_api.dart`).

Error:

```json
{
  "status": false,
  "messages": [
    { "code": "USERNAME_TAKEN", "message": "اسم المستخدم مستخدم.", "field": "username" }
  ],
  "data": { },
  "requestId": "req_01J8Z3K4"
}
```

| Rule | Detail |
|---|---|
| `messages[0].code` | Always set it, on the **first** message. `SessionHttpClient` reads only the first message to detect a suspended or revoked account |
| `messages[].message` | Arabic, short, no technical text, no hint that reveals an account |
| `data` | Optional extra facts. The app reads it on `401`, `403`, `429`, `5xx` and other `4xx`. It is **ignored on `404`, `405` and `501`** |
| `requestId` | For support. Put the same value in the server log |
| Never | `2xx` with `status: false`, stack traces, database errors |

### 3.2 When to send `field` (contract)

If an error contains any `field`, most forms hide the general message and show text only under the fields they know. An error with an unknown `field` is therefore **invisible to the user**. Send `field` only for these pairs, and omit it everywhere else:

| Endpoint | Allowed `field` values |
|---|---|
| `POST auth/register` | `username`, `email`, `phone`, `password` |
| `POST auth/email/change` | `email` |
| `PATCH auth/me` | `phone` |
| `POST auth/password/change`, `POST auth/password/reset` | `newPassword` |
| `POST fleets/{id}/members` | `displayName`, `username`, `phone`, `email`, `temporaryPassword` |

Codes the app can explain under a field: `USERNAME_TAKEN`, `INVALID_USERNAME`, `EMAIL_TAKEN`, `INVALID_EMAIL`, `INVALID_PHONE`, `WEAK_PASSWORD`, `REQUIRED`. Any other code under a field shows "Check this field".

Two consequences:

- `WRONG_PASSWORD` must be sent **without** `field`. The form has no server error slot for the current password.
- `PASSWORD_REUSED` should be sent without `field`, so the clear message appears.

### 3.3 Headers

| Header | When | Value |
|---|---|---|
| `Accept` | Always | `application/json` |
| `Content-Type` | Requests with a body | `application/json; charset=utf-8` |
| `Authorization` | Protected routes | `Bearer <accessToken>` |
| `Idempotency-Key` | Where an entry says so | Opaque text, up to 200 characters |
| `Retry-After` (response) | Every `429`, and `503` when known | Whole seconds. The app cannot read an HTTP date |
| `Cache-Control` (response) | Every route in this file | `no-store` |

Some `POST` requests have no body and no `Content-Type` (`logout-all`, `activate`, `suspend`, `end`). Accept them.

The app refuses to send account or fleet requests to a base URL that is not `https`.

### 3.4 What the app does with each status (contract)

| Status | App behaviour |
|---|---|
| `401` on a protected route | Refreshes the token once, repeats the request once. A second `401` is shown as "no permission". Multipart uploads are not repeated |
| `401` or `403` on `POST auth/refresh` | **Ends the session.** Nothing else on this route may end it |
| `403` with `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED` or `SESSION_REVOKED` | Signs out at once, on any protected route |
| `403` with `PASSWORD_CHANGE_REQUIRED` | Opens the "choose a new password" screen |
| `403` with another code | "You don't have permission". Fleet screens also reload `auth/me` |
| `404` with a known not-found code | "This no longer exists" |
| `404`, `405`, `501` without one | "Not available on the server yet" |
| `409`, `422`, other `4xx` | Not retried. Text from the code |
| `408`, `429`, `5xx` (except `501`) | Retried up to 2 more times with 1 s and 2 s pauses, only for `GET`, `PUT`, `DELETE` and requests with `Idempotency-Key`. `Retry-After` is respected up to 30 s |
| No answer in 30 s | Treated as a network failure, same retry rule. Logout waits 8 s, telemetry 15 s, reports 60 s |

Because `DELETE` and `PUT` are repeated after a lost answer, they must be safe to repeat and answer success the second time.

**Known not-found codes (contract):** `NOT_FOUND`, `VEHICLE_NOT_FOUND`, `FLEET_NOT_FOUND`, `MEMBER_NOT_FOUND`, `ASSIGNMENT_NOT_FOUND`, `SESSION_NOT_FOUND`, `CHALLENGE_NOT_FOUND`, `ALERT_NOT_FOUND`.

### 3.5 `401`, `403` or `404`?

| Situation | Answer |
|---|---|
| Access token missing, malformed or expired | `401 UNAUTHENTICATED` |
| Session revoked or deleted | `401 SESSION_REVOKED` |
| Fleet, vehicle, member or assignment does not exist | `404` with its code |
| It exists, but belongs to a tenant the caller cannot see | **The same `404`**, same text, same timing. Never `403` |
| The caller may see the object but lacks the permission | `403 FORBIDDEN` |
| Wrong current password, wrong OTP, any form mistake | `422`. Never `401`, which would start a token refresh |

Use `ACCOUNT_SUSPENDED` only when the **account** is suspended. If a personal account only lost its membership in someone else's fleet, answer `404 FLEET_NOT_FOUND`. `ACCOUNT_SUSPENDED` would sign that person out of their own data.

### 3.6 Idempotency

| Rule | Detail |
|---|---|
| Scope | `account + method + path + key` |
| Same key, same body | Return the first result again (status and `data`). Create nothing |
| Same key, different body | `409 IDEMPOTENCY_KEY_REUSED` |
| Same key, first one still running | Wait for it, or answer `503` with `Retry-After: 2`. The app repeats a `503`, not a `409` |
| Storage time | 24 hours for `fleets`, `members`, `assignments`. 10 minutes for telemetry |
| Body comparison | Store an HMAC of the body, not the body. `POST members` contains a temporary password |

### 3.7 Lists

Query: `limit` (1 to 100 on these routes) and `offset` (from 0). The app uses `limit=30` for vehicles, members, assignments and audit, and `limit=100` for alerts.

```json
{ "status": true, "data": { "results": [ ], "totalCount": 0 } }
```

- Always send `totalCount`. Without it the app guesses whether more pages exist.
- An empty list is `"results": []`. `"data": null` is an error for a list.
- The order must be stable. End every sort with the id.
- `offset` counts items the app accepted. Do not send half-filled rows, because the app drops them and the next page shifts.

### 3.8 Values

| Rule | Detail |
|---|---|
| Time | ISO-8601 in UTC with `Z`, such as `2026-12-17T10:15:00.000Z` |
| Unknown | `null`, or leave the field out. Never `0`, `false` or an empty date |
| Ids | Stable strings. Fleet paths and bodies use the **raw** vehicle id (`_id`, such as `66f0a1`). `health/...` routes use `vehicle:<id>` |
| Extra fields | Both sides ignore them |
| Text | Trim, reject control characters, normalise to Unicode NFC |

### 3.9 Standard answers

Entries name these groups instead of listing the codes each time.

| Group | Applies to | Codes |
|---|---|---|
| **G0** | Every route | `400 INVALID_REQUEST` (broken JSON, wrong type), `413 PAYLOAD_TOO_LARGE`, `429 RATE_LIMITED`, `500 INTERNAL_ERROR`, `503 SERVICE_UNAVAILABLE` |
| **G1** | Routes with a bearer token | G0, `401 UNAUTHENTICATED`, `401 SESSION_REVOKED`, `403 ACCOUNT_SUSPENDED`, `403 ACCOUNT_DISABLED`, `403 PASSWORD_CHANGE_REQUIRED` |
| **G2** | `fleets/{id}/...` | G1, `404 FLEET_NOT_FOUND` (not an active member, or no such fleet), `403 FORBIDDEN` (member without the permission) |

```json
{ "status": false, "messages": [ { "code": "UNAUTHENTICATED", "message": "سجّل الدخول للمتابعة." } ], "requestId": "req_01J8Z3K5" }
```

```json
{ "status": false, "messages": [ { "code": "FLEET_NOT_FOUND", "message": "هذا الأسطول غير موجود." } ], "requestId": "req_01J8Z3K6" }
```

```json
{ "status": false, "messages": [ { "code": "FORBIDDEN", "message": "لا تملك صلاحية هذه العملية." } ], "requestId": "req_01J8Z3K7" }
```

```json
{ "status": false, "messages": [ { "code": "RATE_LIMITED", "message": "طلبات كثيرة. أعد المحاولة لاحقاً." } ], "requestId": "req_01J8Z3K8" }
```

### 3.10 Default rate limits (proposal)

| Class | Limit |
|---|---|
| **R-read**: signed-in `GET` | 120 per minute per account |
| **R-write**: signed-in writes | 30 per minute per account |
| **R-admin**: members, permissions, assignments | 20 per minute and 200 per day per account |
| **R-tele**: telemetry | 20 per minute per account and vehicle |
| **R-ai**: assistant | See `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md` §18.1, counted per account |

Normal app traffic stays well below this. An open dashboard asks for 2 routes every 30 s. A moving car sends at most 1 sample every 15 s, and never more than 1 every 5 s.

Public routes have their own limits in §9. Key them by **account or email first**, and by IP with a loose limit. Mobile networks put many people behind one IP. Count attempts in shared storage, not in process memory, because the process restarts (§21).

The server runs behind a proxy. Configure the trusted proxy correctly, or every client appears to have the same IP.

---

## 4. Existing APIs to reuse and change

### 4.1 Reused as they are

No path or body changes. Each one gains a token and an object-level check. Contracts stay in `BACKEND_API_REQUIREMENTS.md`, `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md`, `VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md`, `ODOMETER_SYNCHRONIZATION_BACKEND_REQUIREMENTS.md`, `TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md` and `VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md`. Several of those routes are themselves still requests. Being listed here does not mean a route is deployed.

A fleet vehicle uses the **same** health, diagnostics, trips, maintenance and assistant routes as a personal vehicle. Do not build a second set for fleets.

### 4.2 Permission needed on every existing route

How to read the table:

- The **vehicle owner** (§10.4) passes every row.
- A fleet member needs the permission **and** current access to the vehicle.
- A `viewer` never passes a write, whatever this table says. Two exceptions change only the viewer's own state: the notification `PATCH` routes and `notification-preferences`.
- No access to the vehicle: `404 VEHICLE_NOT_FOUND`. Access without the permission: `403 FORBIDDEN`.

`{v}` is `vehicle:<id>`.

| Existing route | Permission | Notes |
|---|---|---|
| `POST vehicles/` | Any active account. `fleet_managed` accounts need `fleet.vehicles.manage` | Sets the owner (§10.4). VIN rules in §23 |
| `GET vehicles/search/` | `vehicle.view`, as a filter | Returns only vehicles the caller may see. Never all vehicles |
| `GET vehicles/{id}/` | `vehicle.view` | `latestTelemetry` is `null` without `live.view` |
| `PUT vehicles/{id}/specs/` | `vehicle.edit` | |
| `POST vehicles/{id}/telemetry/` | `live.view` | Old route, not called by the app |
| `GET vehicles/{id}/telemetry/` | `live.view` | Old route, not called by the app |
| `POST analyze/dtc` | Signed in. If the body has `vehicleId`: `dtc.read` on it | AI cost: limit per account |
| `GET health/vehicles/profiles` | `vehicle.view`, as a filter | Never all profiles |
| `GET health/vehicles/{v}/profile` | `vehicle.view` | |
| `PUT health/vehicles/{v}/profile` | `vehicle.edit` | |
| `POST health/vehicles/{v}/migrate` | Vehicle owner only | Check **both** vehicles |
| `DELETE health/vehicles/{v}` | Vehicle owner only | Audit it |
| `GET .../scans` | `diagnostics.history` | |
| `GET .../scans/{scanId}` | `diagnostics.history`, **or** `diagnostics.run` for a scan the caller recorded | The app reads a scan before saving it. The default driver has `diagnostics.run` but not `diagnostics.history`. Unknown id: `404 NOT_FOUND`, not `403` |
| `POST .../scans` | `diagnostics.run` | |
| `PATCH .../scans/{scanId}/analysis` | `diagnostics.run` or `diagnostics.history` | Not for viewers |
| `GET .../dtcs` | `dtc.read` | |
| `POST .../dtcs/observations` | `dtc.read` | |
| `POST .../dtcs/clear-events` | `dtc.clear` | Audit it. The clear itself happens over Bluetooth. A clear never marks a fault as repaired |
| `GET .../sensors` | `health.history` | |
| `POST .../sensors` | `diagnostics.run` | |
| `GET .../maintenance` | `maintenance.view` | |
| `PUT`, `DELETE .../maintenance/{recordId}` | `maintenance.create` | |
| `GET .../maintenance-plan` | `maintenance.view`. With only `odometer.update`: return `odometerHistory` and `items: []` | |
| `PUT .../maintenance-plan` | `maintenance.create` for `items`, `odometer.update` for `odometerHistory` | **Read the warning below** |
| `GET .../odometer` | `vehicle.view` | |
| `POST .../odometer` | `odometer.update`. Also `trips.record` when `source` is `estimated` | Trip distance is sent as an estimated reading |
| `GET .../trips` | Holders of `trips.record` see trips they recorded. Holders of `health.history` with role owner, manager or viewer see all | Remove the `fuel` values without `fuel.view`. A driver's phone then lacks other people's trips. Its odometer stays right because `GET .../odometer` is the reference |
| `POST .../trips` | `trips.record` | Links the driver (§10.8) |
| `DELETE .../trips/{tripId}` | `trips.record` for own trips. Vehicle owner for any | |
| Trip route endpoints (`TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md`) | Write: `trips.record`. Read: `routes.view` | Not sent by the app today |
| `POST .../live-recordings` | `live.view` | |
| `POST .../analysis/multi-session` | `assistant.use` and `diagnostics.history` | AI cost |
| `GET .../analysis`, `GET .../analysis/{id}` | `assistant.use` | |
| `POST .../health-score/evaluate` | `diagnostics.run` | Sent after a saved scan |
| `GET .../health-score`, `GET .../health-score/history` | `health.history` | |
| `POST .../baseline/collections` | `diagnostics.run` | |
| `GET .../baseline` | `health.history` | |
| `PUT .../capabilities` | `diagnostics.run` | |
| `GET .../notifications` | `health.history` | |
| `POST .../notifications` | `live.view` or `diagnostics.run` | Alerts found by the phone |
| `PATCH .../notifications`, `PATCH .../notifications/{id}` | `health.history` | `read` and `acknowledgedAt` are stored **per account**. One driver reading an alert must not hide it from the owner. `resolvedAt` is shared, so ignore it from viewers |
| `GET`, `PUT .../notification-preferences` | `vehicle.view` | Stored per account and vehicle |
| `GET .../alert-thresholds` | `live.view` | |
| `PUT .../alert-thresholds` | `vehicle.edit` | Shared by the whole vehicle |
| `GET .../sensor-anomalies` | `health.history` | |
| `PUT .../sensor-anomalies/{id}` | `live.view` | |
| `POST .../sensor-reference/suggest` | `live.view` | AI cost |
| `GET .../image` and the image file itself | `vehicle.view` | The file URL needs the same check, or a short-lived signed URL |
| `PUT`, `DELETE .../image` | `vehicle.edit` | |
| `GET .../report-data` | `reports.generate` | |
| `.../assistant/...` (all) | `assistant.use` | Conversations belong to one account. A fleet owner cannot read a driver's chats |

> **Warning: maintenance plan.** Every phone that knows an odometer reading sends `PUT .../maintenance-plan`, including a new phone whose plan is still empty (`items: []`). This is known issue `BE-3`. In a fleet, one driver's phone could erase the plan of the whole car. Required server behaviour:
>
> 1. Caller without `maintenance.create` but with `odometer.update`: answer `200`, merge `odometerHistory`, **ignore `items`**, return the stored plan. Do not answer `403`, because the app's outbox would repeat it for days.
> 2. `items: []` while the server already holds items: keep the stored items.

### 4.3 Permissions the server cannot enforce alone

| Permission | Why | What the server can do |
|---|---|---|
| `garage.use` | The 3D garage runs on the phone | Report it correctly in `permissions` |
| `fleet.reports.export` | The PDF is built on the phone from `reports/summary` | Same |
| `reports.generate` | Same, apart from `report-data` | Guard `report-data` |
| `dtc.clear` | The command goes over Bluetooth to the car | Guard `clear-events`, and record it |

Do not present these four as security controls.

---

## 5. Sessions and tokens

### 5.1 Two tokens

| | Access token | Refresh token |
|---|---|---|
| Purpose | Sent with every protected request | Gets a new pair |
| Form | Signed JWT or opaque text | Opaque, 256 random bits from a CSPRNG |
| Lifetime | **15 minutes** (`accessExpiresIn: 900`) | See §5.2 |
| Stored on the server | Not needed | **SHA-256 hash only** |
| Contents | Session id, account id, generation number, expiry. **No roles or permissions** | Nothing readable |

Roles and permissions are not placed in the token because they must stop working at once when changed. Load the session, the account status and the membership on every request (§10.7).

The app renews the token 45 s before it expires. It counts from the moment it receives the answer, so a wrong phone clock does not matter. `accessExpiresIn` is seconds and must be above 0. One refresh runs at a time in the app.

### 5.2 Refresh lifetimes (proposal)

| Account | `remember` | Ends after no use for | Ends in any case after |
|---|---|---|---|
| `personal` | `true` | 35 days | 180 days |
| `fleet_managed` | `true` | 7 days | 90 days |
| Any | `false` | 24 hours | 7 days |

Why these numbers: the app keeps working offline for **30 days** (personal) or **3 days** (fleet-managed) after the server last confirmed the account. The server must allow slightly longer, or a user who was offline legitimately returns to a dead session.

With `remember: false` the app keeps the tokens in memory only and forgets them when it closes. It cannot tell the server. The short lifetime clears those sessions.

### 5.3 Rotation, lost answers and reuse

Every successful refresh returns a **new** refresh token and retires the old one. All tokens from one sign-in form one family. A family is one session.

**The lost-answer problem.** The phone sends a refresh, the server rotates, and the answer never arrives because the car entered a tunnel. The phone still holds the old token and will send it again. This is normal, not an attack.

A 30 s grace window is **too short for this app**. The app waits 30 s before it gives up, so its next attempt always comes after the window. Two acceptable designs:

| Design | Rule |
|---|---|
| **Recommended** | Accept the direct predecessor for up to 24 hours, **as long as the newer pair has never been used**. "Used" means one request with its access token, or one refresh with its refresh token |
| Minimum | Accept the direct predecessor for 120 s after rotation |

In both designs, a token accepted in the window gets a fresh pair, and the unused pair it replaces stops working.

**Reuse detection.** Any other retired token means that two parties hold tokens of this family. Revoke the whole family, answer `401 TOKEN_REUSED`, and write a security event. Other sessions of the account stay valid.

```text
refresh(token):
  row = find by SHA-256(token)
  none                                   -> 401 REFRESH_INVALID
  session revoked                        -> 401 SESSION_REVOKED
  account suspended / disabled           -> 403 ACCOUNT_SUSPENDED / ACCOUNT_DISABLED
  session past a limit of §5.2           -> 401 REFRESH_EXPIRED
  row is current                         -> rotate, 200
  row is the direct predecessor, in the window, newer pair unused
                                         -> retire the unused pair, rotate, 200
  otherwise                              -> revoke family, 401 TOKEN_REUSED
```

Rotation must be one atomic step, such as a conditional update on the current token hash. Two refreshes that arrive together must not both create a pair.

### 5.4 What ends a session in the app

| Answer to `auth/refresh` | Message in the app |
|---|---|
| `SESSION_REVOKED`, `TOKEN_REUSED` | "This device was signed out from another one" |
| `ACCOUNT_SUSPENDED` | "This account is suspended" |
| `ACCOUNT_DISABLED` | "This account is not active" |
| Any other `401` or `403` | "Your session has ended" |
| `5xx`, `429`, `404`, timeout | **Stays signed in** and tries again later |

Rules that follow:

- During an outage or maintenance, answer `503`. Never `401` or `403`.
- A firewall, proxy or bot filter in front of the server must not answer `403` on `auth/refresh`. The app would sign every user out.
- Do not answer `403 PASSWORD_CHANGE_REQUIRED` on refresh. It would end the session. Refresh must succeed and return the account with `mustChangePassword: true`.

### 5.5 Restricted sessions

An account with `mustChangePassword: true` gets normal tokens, but the server allows only:

- `POST auth/password/change`
- `GET auth/me`
- `POST auth/refresh`
- `POST auth/logout` and `POST auth/logout-all`

Everything else answers `403 PASSWORD_CHANGE_REQUIRED`.

### 5.6 What revokes sessions

| Event | Sessions revoked |
|---|---|
| Logout | This one |
| Logout from all devices | All, including this one |
| A session ended from the sessions list | That one |
| Password changed | All others. This device gets a new pair |
| Password reset by code | All |
| Access reset by the fleet owner | All |
| Member suspended (fleet-managed account) | All |
| Account disabled | All |
| Refresh token reuse | That family |

A revoked session must fail on its **next request**, not when the access token expires. A short cache of the session state is acceptable, up to 5 s.

### 5.7 Offline devices

The server cannot reach a phone that is offline. The app limits the damage: it asks for a new sign-in after 30 or 3 days without confirmation. The server's part is to return the current `account` on every refresh (§9.7). This is how a driver's phone learns, within 15 minutes of being online, that an assignment ended.

---

## 6. Accounts and passwords

### 6.1 Account types and status (contract)

| `accountType` | Created by | Email |
|---|---|---|
| `personal` | The person, through registration | Required and confirmed |
| `fleet_managed` | A fleet owner or manager | Optional, starts unconfirmed |

| `status` | Can sign in? | Notes |
|---|---|---|
| `active` | Yes | |
| `pending_verification` | No. Login answers `EMAIL_NOT_VERIFIED` | Self-registered, email not confirmed. **Never issue tokens** |
| `suspended` | No. `ACCOUNT_SUSPENDED` after a correct password | Can be reactivated |
| `disabled` | No. `ACCOUNT_DISABLED` after a correct password | Final, set by you |

Any value the app does not know counts as `disabled`. Only `fleet_managed` is recognised as managed. Any other `accountType` counts as `personal`.

### 6.2 Account object (contract)

Returned by `login`, `refresh`, `auth/me` and `password/change`.

| Field | Type | Notes |
|---|---|---|
| `id` | string | Required. Never changes. The app names its local storage after it |
| `username` | string | Required |
| `accountType` | enum | §6.1 |
| `status` | enum | §6.1 |
| `displayName` | string or null | The app shows `username` when absent. Registration does not ask for it |
| `email` | string or null | Full address. Only its owner sees it here |
| `emailVerified` | boolean | `true` only after a code or link was confirmed |
| `phone` | string or null | E.164 |
| `mustChangePassword` | boolean | Temporary password still in use |
| `canCreateFleet` | boolean | `true` for an active personal account below its fleet limit (§12.1) |
| `memberships` | array | §10.3. `[]` when none |

### 6.3 Validation (contract: same rules as the app, checked again on the server)

| Field | Rule |
|---|---|
| `username` | Trim, lower-case, then `^[a-z][a-z0-9._]{2,29}$`. Unique among all accounts |
| `email` | Trim. Up to 254 characters. Compare in lower case. The app sends it as typed |
| `phone` | `^\+[1-9][0-9]{7,14}$` (E.164). Not unique, not confirmed |
| `password` | §6.4 |
| `displayName` | 1 to 80 characters (proposal) |

Reserve names such as `admin`, `support`, `system` and `drivescope`, and answer `USERNAME_TAKEN` for them.

**Uniqueness of email** applies to **confirmed** addresses only. Otherwise someone could block another person by registering their address first:

- Two pending accounts may hold the same address. The first to confirm wins, and the others become invalid.
- Delete pending accounts 24 hours after creation. This frees the username.
- A fleet member's unconfirmed email does not reserve the address.

### 6.4 Password policy

The app rejects these before sending. The server must reject them too, with `WEAK_PASSWORD`:

| Rule | Detail |
|---|---|
| Length | 10 to 128 characters |
| Variety | At least 5 different characters |
| Username | Must not contain it, ignoring case, when the username has 3 or more characters |
| Common words | Lower-case the password and keep only `a-z0-9`. Reject it if the result contains one of `password`, `qwerty`, `qwertyuiop`, `123456`, `1234567890`, `iloveyou`, `admin`, `welcome`, `drivescope`, `letmein` **and** is at most 4 characters longer than that word |

There is no rule about symbols or capital letters. Do not add one, because the user would get an unexplained rejection. A check against a list of leaked passwords is welcome and uses the same code.

`PASSWORD_REUSED`: the new password equals the current one.

### 6.5 Password storage

- **Argon2id**, at least 19 MiB memory, 2 iterations, parallelism 1 (OWASP minimum, Appendix B). A small server instance has little memory, so limit how many hashes run at once and answer `503` with `Retry-After` beyond that.
- bcrypt is a fallback with a cost of 10 or more. It reads only the first **72 bytes**. Arabic letters take 2 bytes each, so a long Arabic password would be cut. Prefer Argon2id.
- Store the parameters with the hash, and rehash after a successful login when they change.
- Never store, log, email or return a password. This includes temporary ones.

### 6.6 Temporary passwords

The app generates `xxxx-xxxx-xxxx` from an unambiguous alphabet and sends it once. The owner can also type one. Same policy as §6.4.

| Rule | Detail |
|---|---|
| Lifetime | 72 hours (proposal). After that, login answers the normal `INVALID_CREDENTIALS`, and the owner issues a new one |
| Scope | A restricted session only (§5.5) |
| Ends | When the user sets their own password |
| Reading it back | Impossible, for everyone |

---

## 7. Email verification and OTP

### 7.1 The code

| Rule | Value |
|---|---|
| Format | Exactly 6 digits, `000000` to `999999`, sent as text. The app has 6 boxes |
| Source | CSPRNG without bias, such as Node `crypto.randomInt(0, 1000000)`. Never `Math.random` |
| Lifetime | 5 minutes (`expiresIn: 300`) |
| Use | Once |
| Attempts | 5 per code. Then `OTP_LOCKED`, and only a new code helps |
| Resend pause | 60 s (`resendIn: 60`) |
| Storage | `HMAC-SHA256(server key, challengeId + ":" + code)`. Not a plain hash: there are only a million codes |
| Comparison | Constant time |
| Logs | Never log the code, the request body of the verify routes, or the email body |
| New code | Invalidates every earlier code of the same account and purpose |

Count the attempt **before** comparing, in one atomic step. Otherwise parallel guesses pass the limit.

### 7.2 The challenge

A challenge is one code waiting for an answer. Its id is the only key to it, so it must be unguessable: 128 random bits or more.

| Field | Type | Notes |
|---|---|---|
| `challengeId` | string | Required |
| `maskedEmail` | string or null | `d•••@example.com`. **Always null for password recovery** |
| `expiresIn` | integer | Seconds left, not a date. Default in the app: 300 |
| `resendIn` | integer | Seconds until resend is allowed. Default in the app: 60 |

Purposes: `email_verification` and `password_reset`. They are not sent in the answer. A challenge of one purpose must not work on the other's route.

### 7.3 Sending limits (proposal)

| Key | Limit |
|---|---|
| Per email address, any purpose | 1 per 60 s, 5 per hour, 10 per day |
| Per account | Same |
| Per IP | 20 per hour |
| Whole server | A daily ceiling just below the provider's plan, with a warning at 70% |

The server-wide ceiling matters. On a free plan one script could spend the whole day's quota, and nobody could register.

### 7.4 Registration flow

```text
register -> account pending_verification + challenge -> email
verify   -> account active -> the app opens the login screen (no tokens here)
```

- The email address can be corrected before it is confirmed (`auth/email/change`).
- Signing in with a pending account and a **correct** password answers `403 EMAIL_NOT_VERIFIED` with the challenge in `data`. If the last code is still valid, return that challenge with its remaining seconds and send nothing. Otherwise send a new code.

### 7.5 Password recovery without revealing accounts

`auth/password/forgot` always answers `200` with a challenge of the same shape, after the same time:

| Case | Sent? | Answer |
|---|---|---|
| Account exists, email confirmed, active | Code | `200`, challenge |
| No such account | Nothing | `200`, **decoy** challenge |
| Email not confirmed, or no email | Nothing | `200`, decoy |
| Suspended or disabled | Nothing | `200`, decoy |
| Asked again within 60 s | Nothing new | `200`, the same challenge with the remaining seconds |

A decoy must be **stored** and behave exactly like a real one. It accepts 5 attempts, counts them down with `OTP_INVALID`, locks, expires, and can be resent. If only real challenges count attempts, the difference reveals the account.

Send the email in the background, after the answer. Sending takes hundreds of milliseconds, and that delay alone reveals the account.

### 7.6 Content of the emails

- Short, Arabic first and English below. State the code, how long it is valid, and "ignore this if it was not you".
- No link in a code email. Users then learn not to trust links in such messages.
- No username, VIN, plate or fleet name in the subject.
- After a password change or reset, send a notice without a code.

---

## 8. Email delivery service

### 8.1 Requirement that decides the method

The host is on `onrender.com`. Render's documentation says free web services cannot send traffic on ports 25, 465 and 587. **Plain SMTP therefore fails on a free Render instance.** Use a provider's HTTPS API. This also keeps the code the same when the plan changes.

Every provider needs a domain you own, with DNS access. `onrender.com` cannot be used as a sender. Without a domain, real users cannot receive email from any of these services in a reliable way. See question Q1.

### 8.2 Comparison

Checked on the providers' own pages on **2026-12-17**. Prices are in US dollars and can change. Links are in Appendix B.

| | Brevo | Resend | Mailjet | MailerSend | Amazon SES | Own SMTP (Gmail) |
|---|---|---|---|---|---|---|
| Free plan | Yes, no time limit. No card, per its SMTP page | Yes | Yes | Yes. The price page asks for a credit card; a help page says approval needs none | No lasting free plan. New AWS customers get credits that expire | A normal Gmail account |
| Per day | **300** | 100 | 200 | 100 | 200 in the sandbox. Raised on request | 500 |
| Per month | Not stated as a monthly cap. 300 a day is about 9,000 | 3,000 | 6,000 | 500 | Depends on the approved quota | — |
| Transactional email | Yes, API and SMTP | Yes, API and SMTP | API and SMTP on the free plan. The word "transactional" is not on its price page | Yes | Yes, as a mail type in the production request | Not meant for it |
| Domain check | Domain authentication expected (code record, DKIM, DMARC) ¹ | Required before sending to anyone else | SPF and DKIM strongly recommended | Required ¹ | The sender must be verified. New accounts stay in a sandbox that reaches verified addresses only | Not possible for your domain |
| Approval step | Account approved before sending | None found | Could not verify | Account approval | Production request, first reply within 96 hours | — |
| Repeat protection | Not documented clearly | `Idempotency-Key`, kept 24 h | Could not verify | Could not verify | Could not verify | None |
| Deliverability | Vendor claims 99%. Not independently checked | Publishes limits: bounces under 4%, spam under 0.08% | Could not verify | Could not verify | Depends on your own reputation | Poor for codes. Risk of account lock |
| First paid step | $9 a month for 5,000 emails | $20 a month for 50,000 | $8.10 a month for 8,000, billed yearly | $5.60 to $7 a month for 5,000 | $0.10 per 1,000 | Workspace subscription |
| Cost at 50,000 a month | Could not verify the exact tier | $20 | Could not verify | Price not readable on the page | about $5 | Not suitable |

¹ Read from search-result summaries of the provider's help pages. The pages themselves could not be opened automatically.

### 8.3 Decision

**The owner chose Brevo (free plan) on 2026-12-17.** The fallback and the later option below are still recommendations.

| Role | Choice | Why |
|---|---|---|
| **First** | **Brevo**, free plan, HTTPS API | Highest free daily limit of the group (300). No card. A cheap first paid step |
| **Fallback** | **Resend**, free plan, HTTPS API | Simplest API, clear limits and repeat protection. $20 covers 50,000 a month |
| **Later, when volume is high** | Amazon SES | Lowest unit price. Needs an AWS account, a card and approval |

Put all sending behind one internal interface, `sendEmail(type, to, language, data)`, with the provider chosen by configuration. Switching must not touch the account code. Verify the domain with both providers in advance, so the fallback works on the day it is needed.

**One Brevo setting needs attention.** Its help pages say that it can block API calls from unknown IP addresses, and that this starts by itself after 30 days without a new address ¹. Render sends from shared IP ranges. A change of address could silently stop all codes. Add Render's ranges for your region to Brevo's authorised list, or turn the block off with a restricted key. If neither is acceptable, use Resend first.

### 8.4 Rules for the integration

- Send from a subdomain such as `mail.example.com`, with SPF, DKIM and a DMARC record.
- Put the email in a queue and answer the app first. Retry a failed send up to 3 times within the lifetime of the code, then give up. An expired code must never be delivered.
- Receive bounce and complaint webhooks, check their signature, and stop sending to dead addresses.
- If the provider is down, registration still answers `201`. The user can ask for a new code after 60 s. Alert yourself.
- Keys live on the server only, never in the app or in the repository.

### 8.5 Setting up Brevo

**Development without a domain.** Brevo cannot authenticate a free address such as Gmail, and replaces it with an address on one of its own shared domains ¹ ([help page](https://help.brevo.com/hc/en-us/articles/14925263522578)). Use that only to build and test with your own mailboxes, never for real users.

| # | Step | Who |
|---|---|---|
| 1 | Buy a domain with access to its DNS records. The owner has none yet (Q1) | Owner |
| 2 | Create the Brevo account on the free plan and wait for its approval | Owner |
| 3 | Add the sending subdomain in Brevo and copy its DNS records to the domain | Owner, with the server developer |
| 4 | Create an API key and store it as a server secret. Never in the app, the repository, a chat or an email | Server developer |
| 5 | Settle the unknown-IP setting of §8.3 | Server developer |
| 6 | Send a test code to addresses at several providers, and check the spam folder and whether a Brevo logo appears | Server developer |

> **No account has been created and nothing has been activated.** The decision covers the free plan only. Adding a card, buying a domain or choosing a paid plan still needs the owner's approval.

---

## 9. Authentication endpoints

Summary:

| ID | Method and path | Token | Purpose |
|---|---|---|---|
| AU1 | `GET auth/username-availability` | No | Is this username free? |
| AU2 | `POST auth/register` | No | Create a personal account |
| AU3 | `POST auth/email/verify` | No | Confirm the email |
| AU4 | `POST auth/email/change` | No | Correct the email before confirming |
| AU5 | `POST auth/otp/resend` | No | New code |
| AU6 | `POST auth/login` | No | Sign in |
| AU7 | `POST auth/refresh` | Refresh token in body | New token pair |
| AU8 | `GET auth/me` | Yes | Current account |
| AU9 | `PATCH auth/me` | Yes | Change name and phone |
| AU10 | `POST auth/logout` | Refresh token in body | End this session |
| AU11 | `POST auth/logout-all` | Yes | End every session |
| AU12 | `GET auth/sessions` | Yes | List devices |
| AU13 | `DELETE auth/sessions/{id}` | Yes | End one session |
| AU14 | `POST auth/password/forgot` | No | Start recovery |
| AU15 | `POST auth/password/verify` | No | Check the recovery code |
| AU16 | `POST auth/password/reset` | Reset token in body | Set a new password |
| AU17 | `POST auth/password/change` | Yes | Change the password |

Public routes are not retried by the app when they are `POST`. None of them sends `Idempotency-Key`.

### 9.1 AU1 — Username availability

`GET auth/username-availability?username=driver.ali`

| Item | Detail |
|---|---|
| Purpose | Shows "available" while the user types. The app asks 600 ms after the last key |
| Auth, permission | None |
| Query | `username`, required, already lower-case |
| Response | `data.available`: boolean. If it is missing, the app shows nothing |
| Validation | Format of §6.3. An invalid format answers `422 INVALID_USERNAME` |
| Limits | 30 per minute per IP |
| Codes | G0, `422 INVALID_USERNAME` |

This only helps the user. Registration decides. Reserved names answer `false`.

```json
{ "status": true, "data": { "available": true } }
```

```json
{ "status": false, "messages": [ { "code": "INVALID_USERNAME", "message": "اسم المستخدم غير صالح." } ] }
```

### 9.2 AU2 — Register

`POST auth/register`

| Item | Detail |
|---|---|
| Purpose | Creates a `personal` account in `pending_verification` and sends a code |
| Auth, permission | None |
| Body | `username`, `email`, `phone`, `password`: strings, required. `consent`: object, required |
| `consent` | `termsVersion` and `privacyVersion` (`2026-12-17` today), `acceptedAt` (phone time) |
| Response | `201` with a challenge (§7.2) |
| Validation | §6.3 and §6.4. Both consent versions must be known to the server. Store `acceptedAt` **and** the server's own time |
| Limits | 10 per hour per IP, 5 per hour per email. Email limits in §7.3 |
| Codes | G0. With `field`: `409 USERNAME_TAKEN`, `409 EMAIL_TAKEN`, `422 INVALID_USERNAME`, `422 INVALID_EMAIL`, `422 INVALID_PHONE`, `422 WEAK_PASSWORD`, `422 REQUIRED`. Without `field`: `422 CONSENT_REQUIRED` |

`EMAIL_TAKEN` is returned only when a **confirmed** account owns the address. It does tell the caller that the address is registered. This is a trade-off, see question Q4.

Request:

```json
{
  "username": "driver.ali",
  "email": "ali@example.com",
  "phone": "+218910000000",
  "password": "<the user's password>",
  "consent": {
    "termsVersion": "2026-12-17",
    "privacyVersion": "2026-12-17",
    "acceptedAt": "2026-12-17T10:15:00.000Z"
  }
}
```

Success `201`:

```json
{
  "status": true,
  "data": {
    "challengeId": "chl_9f2c7b1e5d3a4f60a1b2c3d4e5f60718",
    "maskedEmail": "a•••@example.com",
    "expiresIn": 300,
    "resendIn": 60
  }
}
```

Error `409`, two fields at once:

```json
{
  "status": false,
  "messages": [
    { "code": "USERNAME_TAKEN", "message": "اسم المستخدم مستخدم.", "field": "username" },
    { "code": "EMAIL_TAKEN", "message": "لا يمكن استخدام هذا البريد.", "field": "email" }
  ]
}
```

### 9.3 AU3 — Verify email

`POST auth/email/verify`

| Item | Detail |
|---|---|
| Purpose | Confirms the address and makes the account `active` |
| Auth, permission | Knowing the `challengeId` |
| Body | `challengeId`, `code` (6 digits as text), both required |
| Response | `200`, `data: null`. No tokens. The app then opens the login screen |
| Validation | Challenge exists, right purpose, not expired, not locked |
| Limits | 5 attempts per code, 30 per hour per IP |
| Codes | G0, `404 CHALLENGE_NOT_FOUND`, `422 OTP_INVALID` (with `data.attemptsLeft`), `422 OTP_EXPIRED`, `422 OTP_LOCKED`, `409 EMAIL_TAKEN` (confirmed by someone else meanwhile) |

If the same correct code arrives again within its 5 minutes, answer `200` again. The first answer may have been lost, and repeating gives no access.

```json
{ "challengeId": "chl_9f2c7b1e5d3a4f60a1b2c3d4e5f60718", "code": "583921" }
```

```json
{ "status": true, "data": null }
```

```json
{ "status": false, "messages": [ { "code": "OTP_INVALID", "message": "الرمز غير صحيح." } ], "data": { "attemptsLeft": 3 } }
```

```json
{ "status": false, "messages": [ { "code": "OTP_LOCKED", "message": "محاولات كثيرة. اطلب رمزاً جديداً." } ] }
```

### 9.4 AU4 — Correct the email

`POST auth/email/change`

| Item | Detail |
|---|---|
| Purpose | Fixes a mistyped address before it is confirmed |
| Auth, permission | Knowing the `challengeId` of a `pending_verification` account. Refuse for any other account |
| Body | `challengeId`, `email` |
| Response | `200` with a **new** challenge. The old one stops working |
| Validation | Email rule of §6.3 |
| Limits | 3 changes per account. Email limits in §7.3 |
| Codes | G0, `404 CHALLENGE_NOT_FOUND`, `409 EMAIL_TAKEN` (field `email`), `422 INVALID_EMAIL` (field `email`) |

```json
{ "challengeId": "chl_9f2c7b1e5d3a4f60a1b2c3d4e5f60718", "email": "ali.k@example.com" }
```

```json
{ "status": true, "data": { "challengeId": "chl_0b6e1d2f3a4c5b6d7e8f90a1b2c3d4e5", "maskedEmail": "a•••@example.com", "expiresIn": 300, "resendIn": 60 } }
```

```json
{ "status": false, "messages": [ { "code": "EMAIL_TAKEN", "message": "لا يمكن استخدام هذا البريد.", "field": "email" } ] }
```

### 9.5 AU5 — Resend code

`POST auth/otp/resend`

| Item | Detail |
|---|---|
| Purpose | Sends a new code for either purpose |
| Auth, permission | Knowing the `challengeId` |
| Body | `challengeId` |
| Response | `200` with a challenge of the same purpose. New or same id, the app accepts both |
| Validation | 60 s since the last send. An expired or locked challenge may still be resent for 30 minutes |
| Limits | §7.3 |
| Codes | G0, `404 CHALLENGE_NOT_FOUND`, `429 OTP_COOLDOWN` with `Retry-After` |

For a recovery decoy, answer the same and send nothing. Keep `maskedEmail` null for recovery.

```json
{ "challengeId": "chl_0b6e1d2f3a4c5b6d7e8f90a1b2c3d4e5" }
```

```json
{ "status": true, "data": { "challengeId": "chl_5c4b3a29181706f5e4d3c2b1a0f9e8d7", "maskedEmail": "a•••@example.com", "expiresIn": 300, "resendIn": 60 } }
```

`429` with the header `Retry-After: 42`:

```json
{ "status": false, "messages": [ { "code": "OTP_COOLDOWN", "message": "انتظر قليلاً قبل طلب رمز جديد." } ] }
```

### 9.6 AU6 — Login

`POST auth/login`

| Item | Detail |
|---|---|
| Purpose | Opens a session |
| Auth, permission | None |
| Body | `username` (lower-case), `password`, `remember` (boolean), `deviceName` (text, up to 80) |
| Response | `200` with the token pair and `account` (§6.2) |
| Validation | All values must be of the right type. An object in place of text is `400` (§19.2) |
| Limits | 5 failures in 15 minutes per username and IP. 20 failures per hour per username. 50 failures in 15 minutes per IP. Then `429` with `Retry-After` |
| Codes | G0, `401 INVALID_CREDENTIALS`, `403 EMAIL_NOT_VERIFIED` (challenge in `data`), `403 ACCOUNT_SUSPENDED`, `403 ACCOUNT_DISABLED` |

Rules:

- One answer for "no such user" and "wrong password". Check a dummy hash for an unknown user, so the time is equal.
- Reveal `EMAIL_NOT_VERIFIED`, `ACCOUNT_SUSPENDED` and `ACCOUNT_DISABLED` **only after a correct password**.
- Never lock an account permanently after failures. Anyone could then lock out anyone.
- The field accepts a username, not an email.
- Do not return tokens for any status other than `active`.

Request:

```json
{ "username": "driver.ali", "password": "<the user's password>", "remember": true, "deviceName": "iPhone • iOS 26.1" }
```

Success, a personal user who owns a fleet:

```json
{
  "status": true,
  "data": {
    "accessToken": "<access token>",
    "accessExpiresIn": 900,
    "refreshToken": "<refresh token>",
    "account": {
      "id": "acc_66f0b1",
      "username": "driver.ali",
      "accountType": "personal",
      "status": "active",
      "displayName": "Ali",
      "email": "ali@example.com",
      "emailVerified": true,
      "phone": "+218910000000",
      "mustChangePassword": false,
      "canCreateFleet": false,
      "memberships": [
        {
          "fleetId": "flt_66f0c1",
          "fleetName": "Example Delivery",
          "role": "owner",
          "permissions": [
            "vehicle.view", "vehicle.edit", "odometer.update",
            "diagnostics.run", "dtc.read", "dtc.clear", "live.view",
            "diagnostics.history", "health.history",
            "maintenance.view", "maintenance.create",
            "trips.record", "routes.view", "fuel.view",
            "assistant.use", "reports.generate", "garage.use",
            "fleet.users.manage", "fleet.vehicles.manage",
            "fleet.assignments.manage", "fleet.stats.view",
            "fleet.reports.export", "fleet.audit.view"
          ],
          "allVehicles": true,
          "status": "active"
        }
      ]
    }
  }
}
```

Error `401`:

```json
{ "status": false, "messages": [ { "code": "INVALID_CREDENTIALS", "message": "اسم المستخدم أو كلمة المرور غير صحيحة." } ] }
```

Error `403`, email not confirmed. Without `data.challengeId` the app cannot open the code screen:

```json
{
  "status": false,
  "messages": [ { "code": "EMAIL_NOT_VERIFIED", "message": "أكّد بريدك أولاً." } ],
  "data": { "challengeId": "chl_5c4b3a29181706f5e4d3c2b1a0f9e8d7", "maskedEmail": "a•••@example.com", "expiresIn": 212, "resendIn": 0 }
}
```

### 9.7 AU7 — Refresh

`POST auth/refresh`

| Item | Detail |
|---|---|
| Purpose | New token pair |
| Auth, permission | The refresh token. No `Authorization` header is sent |
| Body | `refreshToken` |
| Response | `200` with `accessToken`, `accessExpiresIn`, `refreshToken` and `account` |
| Validation | §5.3 |
| Limits | 30 per hour per session. Answer `429`, never `401`, when exceeded |
| Codes | G0, `401 REFRESH_INVALID`, `401 REFRESH_EXPIRED`, `401 SESSION_REVOKED`, `401 TOKEN_REUSED`, `403 ACCOUNT_SUSPENDED`, `403 ACCOUNT_DISABLED` |

`account` is optional for the app's parser, but **always send it**. This is how changed permissions and ended assignments reach the phone (§5.7).

```json
{ "refreshToken": "<refresh token>" }
```

```json
{
  "status": true,
  "data": {
    "accessToken": "<new access token>",
    "accessExpiresIn": 900,
    "refreshToken": "<new refresh token>",
    "account": {
      "id": "acc_66f0d2", "username": "driver.omar", "accountType": "fleet_managed", "status": "active",
      "displayName": "Omar", "emailVerified": false, "phone": "+218920000000",
      "mustChangePassword": false, "canCreateFleet": false,
      "memberships": [
        { "fleetId": "flt_66f0c1", "fleetName": "Example Delivery", "role": "driver",
          "permissions": ["vehicle.view", "odometer.update", "diagnostics.run", "dtc.read", "live.view", "health.history", "maintenance.view", "trips.record", "garage.use"],
          "allVehicles": false, "vehicleIds": ["66f0a1"], "status": "active" }
      ]
    }
  }
}
```

```json
{ "status": false, "messages": [ { "code": "TOKEN_REUSED", "message": "انتهت الجلسة. سجّل الدخول من جديد." } ] }
```

### 9.8 AU8 — Current account

`GET auth/me`

| Item | Detail |
|---|---|
| Purpose | Confirms the account and its permissions at start-up and after changes |
| Auth, permission | Bearer. Allowed in a restricted session |
| Response | `200`, `data` is the account object itself (§6.2) |
| Limits | R-read |
| Codes | G1, except `PASSWORD_CHANGE_REQUIRED` |

This route **exists today and answers `200` with `data: {}`**. Change it: without a valid token it must answer `401 UNAUTHENTICATED`. An empty object with a `200` is an unreadable answer for the app.

After `POST fleets` the app calls this route at once. The new membership must already be there, so do not read it from a delayed replica.

```json
{
  "status": true,
  "data": {
    "id": "acc_66f0b2", "username": "sara.m", "accountType": "personal", "status": "active",
    "displayName": "Sara", "email": "sara@example.com", "emailVerified": true, "phone": "+218930000000",
    "mustChangePassword": false, "canCreateFleet": true, "memberships": []
  }
}
```

Error: see §3.9.

### 9.9 AU9 — Update profile

`PATCH auth/me`

| Item | Detail |
|---|---|
| Purpose | Changes the display name and phone |
| Auth, permission | Bearer, own account |
| Body | `displayName`, `phone`. The app always sends both |
| Response | `200` with the updated account object |
| Validation | §6.3. Ignore every other field. `email`, `username`, `status`, `role` and `canCreateFleet` can never be changed here |
| Limits | R-write |
| Codes | G1, `422 INVALID_PHONE` (field `phone`), `422 REQUIRED` (no field) |

```json
{ "displayName": "Sara M.", "phone": "+218930000001" }
```

Success: the same shape as AU8.

```json
{ "status": false, "messages": [ { "code": "INVALID_PHONE", "message": "رقم الهاتف غير صحيح.", "field": "phone" } ] }
```

### 9.10 AU10 — Logout

`POST auth/logout`

| Item | Detail |
|---|---|
| Purpose | Ends this session |
| Auth, permission | The refresh token in the body. No `Authorization` header |
| Body | `refreshToken` |
| Response | `200` with `data: null`, or `204`. **Also for an unknown or ended token**, so nothing is revealed |
| Limits | 30 per hour per IP |
| Codes | G0 |

The app signs out locally first and does not wait more than 8 s. If this call fails it is not repeated, and the session lives until its limit in §5.2.

```json
{ "refreshToken": "<refresh token>" }
```

```json
{ "status": true, "data": null }
```

### 9.11 AU11 — Logout from all devices

`POST auth/logout-all`

| Item | Detail |
|---|---|
| Purpose | Ends every session of the account, including this one |
| Auth, permission | Bearer, own account. Allowed in a restricted session |
| Body | None |
| Response | `200` with `data: null`, or `204`, only **after** the sessions are revoked. The app reports success to the user |
| Limits | 10 per hour |
| Codes | G1 |

```json
{ "status": true, "data": null }
```

### 9.12 AU12 — Sessions

`GET auth/sessions`

| Item | Detail |
|---|---|
| Purpose | Shows the signed-in devices |
| Auth, permission | Bearer, own account |
| Response | List of `id`, `current` (boolean), `deviceName`, `createdAt`, `lastActiveAt`. Active sessions only, newest activity first |
| Limits | R-read |
| Codes | G1 |

`id` is not a token and cannot be used as one. Do not return IP addresses. The screen does not use them. Updating `lastActiveAt` once every 5 minutes is enough.

```json
{
  "status": true,
  "data": {
    "results": [
      { "id": "ses_66f1a1", "current": true, "deviceName": "iPhone • iOS 26.1", "createdAt": "2026-12-01T08:00:00.000Z", "lastActiveAt": "2026-12-17T10:10:00.000Z" },
      { "id": "ses_66f1a2", "current": false, "deviceName": "iPhone • iOS 26.1", "createdAt": "2026-11-20T18:30:00.000Z", "lastActiveAt": "2026-12-15T06:02:00.000Z" }
    ],
    "totalCount": 2
  }
}
```

### 9.13 AU13 — End one session

`DELETE auth/sessions/{id}`

| Item | Detail |
|---|---|
| Purpose | Signs out another device |
| Auth, permission | Bearer. The session must belong to the caller |
| Path | `id` from AU12 |
| Response | `200` with `data: null`, or `204`. Repeating it for an already ended session of the caller also succeeds |
| Limits | R-write |
| Codes | G1, `404 SESSION_NOT_FOUND` (unknown, or belongs to someone else) |

```json
{ "status": true, "data": null }
```

```json
{ "status": false, "messages": [ { "code": "SESSION_NOT_FOUND", "message": "هذه الجلسة غير موجودة." } ] }
```

### 9.14 AU14 — Forgot password

`POST auth/password/forgot`

| Item | Detail |
|---|---|
| Purpose | Starts recovery |
| Auth, permission | None |
| Body | `identifier`: username or email, lower-case |
| Response | Always `200` with a challenge. `maskedEmail` is always `null` |
| Validation | Not empty, up to 254 characters |
| Limits | 5 per hour per identifier, **counted the same whether it exists or not**. 20 per hour per IP |
| Codes | G0 only. Never `404`, never a hint |

See §7.5 for decoys and timing.

```json
{ "identifier": "ali@example.com" }
```

```json
{ "status": true, "data": { "challengeId": "chl_7d8e9fa0b1c2d3e4f5061728394a5b6c", "maskedEmail": null, "expiresIn": 300, "resendIn": 60 } }
```

### 9.15 AU15 — Check the recovery code

`POST auth/password/verify`

| Item | Detail |
|---|---|
| Purpose | Exchanges a correct code for a one-time reset token |
| Auth, permission | Knowing the `challengeId` |
| Body | `challengeId`, `code` |
| Response | `200` with `resetToken`: 256 random bits, valid 10 minutes, one use, stored as a hash |
| Validation, limits | As AU3. The code works once, with no repeat allowance |
| Codes | G0, `404 CHALLENGE_NOT_FOUND`, `422 OTP_INVALID`, `422 OTP_EXPIRED`, `422 OTP_LOCKED` |

```json
{ "challengeId": "chl_7d8e9fa0b1c2d3e4f5061728394a5b6c", "code": "104772" }
```

```json
{ "status": true, "data": { "resetToken": "<one-time reset token>" } }
```

```json
{ "status": false, "messages": [ { "code": "OTP_EXPIRED", "message": "انتهت صلاحية الرمز." } ] }
```

### 9.16 AU16 — Reset password

`POST auth/password/reset`

| Item | Detail |
|---|---|
| Purpose | Sets a new password |
| Auth, permission | The reset token |
| Body | `resetToken`, `newPassword` |
| Response | `200` with `data: null`. No tokens. The app opens the login screen |
| Validation | §6.4. The app cannot check the username rule here, because it does not know the username, so the server must |
| Effects | Revoke **all** sessions. Cancel open challenges. Set `mustChangePassword` to false. Send a notice email |
| Limits | 5 attempts per reset token |
| Codes | G0, `422 RESET_TOKEN_INVALID` (unknown, used or expired), `422 WEAK_PASSWORD` (field `newPassword`), `422 PASSWORD_REUSED` (no field) |

A rejected password must not consume the reset token.

```json
{ "resetToken": "<one-time reset token>", "newPassword": "<new password>" }
```

```json
{ "status": true, "data": null }
```

```json
{ "status": false, "messages": [ { "code": "RESET_TOKEN_INVALID", "message": "انتهت صلاحية الطلب. ابدأ من جديد." } ] }
```

### 9.17 AU17 — Change password

`POST auth/password/change`

| Item | Detail |
|---|---|
| Purpose | Changes the password, or replaces a temporary one at first sign-in |
| Auth, permission | Bearer. Allowed in a restricted session |
| Body | `currentPassword`, `newPassword` |
| Response | `200` with a **new token pair and `account`**, as in AU6. The new session keeps the lifetime class of the old one |
| Validation | §6.4. New must differ from current |
| Effects | Revoke all other sessions. `mustChangePassword` becomes false. A member in `pending_activation` becomes `active`. Notice email if the address is confirmed |
| Limits | 5 wrong current passwords in 15 minutes per account |
| Codes | G1 without `PASSWORD_CHANGE_REQUIRED`, `422 WRONG_PASSWORD` (**no field**), `422 WEAK_PASSWORD` (field `newPassword`), `422 PASSWORD_REUSED` (no field) |

Never answer `401` for a wrong current password. The app would refresh the token and repeat the request.

```json
{ "currentPassword": "<temporary password>", "newPassword": "<new password>" }
```

Success: the same shape as AU6, with `"mustChangePassword": false`.

```json
{ "status": false, "messages": [ { "code": "WRONG_PASSWORD", "message": "كلمة المرور الحالية غير صحيحة." } ] }
```

---

## 10. Roles, permissions and vehicle access

The planned companion file `FLEET_ROLES_AND_PERMISSIONS.md` explains the roles for users and administrators. This section is the server contract. If the two differ, the Dart enum in `lib/models/fleet.dart` decides.

### 10.1 Roles (contract)

Wire values: `owner`, `manager`, `driver`, `viewer`. The app treats an unknown role as `viewer`.

| Role | Vehicles | Can create | Can manage |
|---|---|---|---|
| `owner` | Always all | `manager`, `driver`, `viewer` | Everyone except themselves |
| `manager` | All, or a chosen set | `driver`, `viewer` | `driver`, `viewer` |
| `driver` | Only assigned vehicles. **Never all** | — | — |
| `viewer` | All, or a chosen set | — | — |

There is exactly one owner per fleet. The role `owner` cannot be given through the API. An owner has no rights over other fleets and is not a system administrator.

### 10.2 Permissions, ceilings and defaults (contract)

**C** = the role may hold it (its ceiling). **D** = the app preselects it for a new user.

| Code | Sensitive | Owner | Manager | Driver | Viewer |
|---|---|---|---|---|---|
| `vehicle.view` | | C D | C D | C D | C D |
| `vehicle.edit` | | C D | C D | C | — |
| `odometer.update` | | C D | C D | C D | — |
| `diagnostics.run` | | C D | C D | C D | — |
| `dtc.read` | | C D | C D | C D | C |
| `dtc.clear` | Yes | C D | C | C | — |
| `live.view` | | C D | C D | C D | C |
| `diagnostics.history` | | C D | C D | C | C |
| `health.history` | | C D | C D | C D | C D |
| `maintenance.view` | | C D | C D | C D | C D |
| `maintenance.create` | | C D | C D | C | — |
| `trips.record` | | C D | C D | C D | — |
| `routes.view` | Yes | C D | C | C | C |
| `fuel.view` | | C D | C D | C | C |
| `assistant.use` | | C D | C D | C | — |
| `reports.generate` | | C D | C D | C | C D |
| `garage.use` | | C D | C D | C D | — |
| `fleet.users.manage` | Yes | C D | C | — | — |
| `fleet.vehicles.manage` | Yes | C D | C | — | — |
| `fleet.assignments.manage` | Yes | C D | C | — | — |
| `fleet.stats.view` | | C D | C D | — | C |
| `fleet.reports.export` | | C D | C D | — | C |
| `fleet.audit.view` | | C D | C D | — | — |

Rules:

1. Always return the **effective** list, also for the owner. The app shows nothing for an empty list.
2. The app always sends the full list it wants. Defaults are only a starting point on screen. The server does not add any.
3. Reject a permission outside the role's ceiling with `422 INVALID_PERMISSIONS`. Do not drop it silently.
4. When a role changes, the new role's ceiling applies at once.
5. Without `vehicle.view`, a member cannot open any vehicle. The app treats the vehicle as blocked.

### 10.3 Membership object (contract)

Inside `account.memberships`:

| Field | Type | Notes |
|---|---|---|
| `fleetId` | string | Required |
| `fleetName` | string | |
| `role` | enum | §10.1 |
| `permissions` | string[] | Effective codes. Unknown codes are ignored |
| `allVehicles` | boolean | `true`: every vehicle of the fleet, now and later |
| `vehicleIds` | string[] | Raw ids. Required when `allVehicles` is false. For a driver: vehicles with an assignment that is active **now** |
| `status` | enum | Only `active` opens anything. Use `suspended` otherwise, or leave the membership out |

### 10.4 Who owns a vehicle

Ownership and fleet membership are separate facts.

- Every vehicle has one `ownerAccountId`. The account that registers it becomes the owner.
- If a `fleet_managed` account registers a vehicle, the owner is the **fleet owner's account**. The vehicle must not leave with an employee.
- Adding a vehicle to a fleet does not change its owner. Removing it returns it to the owner with all its records.
- A vehicle is in at most one fleet.

### 10.5 Who can reach a vehicle

```text
canReach(account, vehicle):
  account.id == vehicle.ownerAccountId                          -> yes, all permissions
  vehicle is not in a fleet                                     -> no
  m = active membership of account in that fleet; none          -> no
  m.role == owner                                               -> yes
  m.role == driver      -> an assignment is active now (§10.6)
  m.role == manager / viewer -> m.allVehicles or vehicle in m.vehicleIds
then the action needs its permission code
```

What each member may see of the past:

| Data | Before the vehicle joined the fleet | After |
|---|---|---|
| Scans, faults, health, maintenance, odometer | Yes, with the permission. Needed for upkeep | Yes |
| Trips, routes, locations | Only the vehicle owner | With the permission |

### 10.6 Assignments

An assignment links one driver to one vehicle for a period.

```text
active now = endedAt is null
         and startsAt <= now
         and (endsAt is null or endsAt > now)
```

- One driver can have many vehicles, and one vehicle many drivers.
- The same driver and vehicle cannot have two assignments whose periods overlap: `409 ASSIGNMENT_OVERLAP`.
- Compare with the **server clock on every request**. Do not depend on a nightly job to close expired ones.
- Assignments are never deleted. Ending one sets `endedAt`.
- Changing drivers changes nothing in the vehicle's records.

**`vehicleIds` on a member and assignments are the same fact for drivers.** The app can write it in two places, so the server must keep one source:

| Request for a driver | Effect on assignments |
|---|---|
| `POST members` with `vehicleIds` | One open-ended assignment per vehicle, from now |
| `PATCH members/{id}` with `vehicleIds` | Vehicle added: new open-ended assignment. Vehicle missing from the list: end its active assignment. Vehicle present and already active: **no change**, keep its end date. Upcoming assignments are not touched |
| `POST assignments` | One assignment with the given period |

For `manager` and `viewer`, `vehicleIds` is a plain list without dates or history.

### 10.7 Checks on every request

In this order, before any data is read:

1. Token valid, session not revoked.
2. Account `active`, and no password change pending.
3. Fleet membership `active`.
4. Object belongs to that fleet, and the caller can reach it.
5. Permission for this action.
6. Each id in the **body** belongs to the same fleet: `vehicleIds`, `memberId`, `vehicleId`. Unknown or foreign ids answer `404`, the same as in a path.

Never take the role, the permissions, the account id or the fleet owner from the request. The app does not send them.

Put steps 1 to 5 into one shared guard that every route must declare. A route without a declaration should fail to start or fail a test. One forgotten route is enough to expose a tenant.

### 10.8 Rules against privilege escalation

| Rule | Answer |
|---|---|
| Nobody changes their own role, permissions, vehicles or status | `403 FORBIDDEN` |
| A manager cannot edit, suspend or reset an owner or another manager | `403 FORBIDDEN` |
| Nobody can **add** a permission they do not hold | `403 PERMISSION_EXCEEDS_OWN` |
| A member limited to some vehicles cannot grant `allVehicles` | `403 PERMISSION_EXCEEDS_OWN` |
| A member limited to some vehicles cannot grant others | `404 VEHICLE_NOT_FOUND` |
| A driver with `allVehicles: true` | `422 DRIVER_NEEDS_VEHICLES`. The app never offers this, but the server must not rely on it |

Two details that prevent wrong rejections:

- **Compare changes, not the whole list.** When a manager edits a driver to whom the owner gave `dtc.clear`, the app sends `dtc.clear` back even if the manager lacks it. A permission the target already holds may stay. Only additions are checked.
- **Leave what the caller cannot see.** When a limited manager edits a driver, keep the driver's vehicles outside that manager's scope unchanged. Return only ids the caller may see.

### 10.9 Linking a trip to a driver

Attach a driver to a trip only when all of these hold:

1. The trip was uploaded by that driver's own session.
2. `started_at` falls inside one of their assignments to that vehicle.

Store the link as `recordedByAccountId` and `driverMemberId`. Otherwise leave `driverMemberId` null. Never guess from "the only assigned driver". Trips that were recorded before the account existed can be uploaded after sign-in, and rule 2 keeps them unlinked.

### 10.10 Records that arrive late

A driver records a trip without internet. The assignment ends. The phone comes online and uploads.

| Case | Answer |
|---|---|
| Scan, trip, odometer reading, alert or live recording whose **own time** falls inside a past assignment of the caller, up to 7 days after it ended | Accept it as write-only. Return only the id, and no other data of the vehicle |
| Same, later than 7 days | `404 VEHICLE_NOT_FOUND` |
| Anything recorded after the assignment ended | `404 VEHICLE_NOT_FOUND` |
| Any read after the end | `404 VEHICLE_NOT_FOUND` |
| Suspended account | Its sessions are revoked. The records wait on the phone and upload after reactivation, under the same 7-day rule |

---

## 11. Fleet objects

Field names are contract. Numbers are `null` when unknown.

### 11.1 Fleet

| Field | Type | Notes |
|---|---|---|
| `id` | string | Required |
| `name` | string | Required |
| `organization`, `description`, `contactEmail`, `contactPhone`, `businessType` | string or null | |
| `logoUrl` | string or null | Read by the app. There is no upload yet |
| `owner` | object or null | `{ "displayName": "..." }`. Do not add contact data |
| `status` | enum | `active`, or any other text for inactive |
| `version` | integer | Required. Starts at 1 and rises by 1 with each change |

`businessType`: `personal`, `transport`, `delivery`, `taxi`, `rental`, `construction`, `services`, `government`, `other`.

### 11.2 Fleet vehicle

| Field | Type | Notes |
|---|---|---|
| `vehicle` | object | Required. The existing vehicle object: `_id`, `vin`, `vehicle_name`, `make`, `model`, `year`, `specs`, `createdAt`, `updatedAt`. **Include the VIN**: the app uses it to notice that the OBD device is in another car |
| `plate`, `color`, `notes` | string or null | Fleet data, not vehicle data |
| `drivers` | array | `[{ "memberId", "displayName" }]`, active assignments only. A driver sees only themselves |
| `operationalStatus` | enum | `in_service`, `out_of_service` |
| `obdDeviceId` | string or null | Read by the app. Nothing sends it yet |
| `odometerKm` | number or null | The server's odometer value |
| `fuelPercent` | number or null | Needs `fuel.view`, otherwise null |
| `healthScore` | integer or null | 0 to 100. Needs `health.history`, otherwise null. Null when the score has insufficient data |
| `healthAt` | time or null | When the score was computed |
| `activeFaults`, `criticalFaults` | integer or null | Null means never read. 0 means read, none found |
| `overdueMaintenance`, `dueMaintenance` | integer or null | Null when there is no plan |
| `nextMaintenance` | object or null | `{ "title", "dueKm", "dueAt" }`. Needs `maintenance.view` |
| `motion` | enum | `moving`, `stationary`, `unknown` |
| `lastDataAt` | time or null | Last sample received (§15.3) |
| `location` | object or null | `{ "lat", "lng", "at", "speedKmh", "heading" }`. Needs `routes.view`, otherwise **null** |

The fault and maintenance **counts** are needed for the card's state, so return them to everyone with `vehicle.view`. Only details need the finer permissions.

### 11.3 State of a vehicle (contract)

The app computes the state on the card, and the server computes it for the `state` filter. Both must use the same rule. Take the first match:

| Order | State | Condition |
|---|---|---|
| 1 | `critical` | `criticalFaults` > 0 |
| 2 | `warning` | `activeFaults` > 0 |
| 3 | `maintenance` | `overdueMaintenance` > 0 or `dueMaintenance` > 0 |
| 4 | `unavailable` | `lastDataAt` is null, or `activeFaults` is null |
| 5 | `disconnected` | `lastDataAt` is older than 24 hours |
| 6 | `healthy` | Everything else |

A silent car is never `healthy`. A known critical fault stays critical when the car goes offline.

Age of data, also used by the app:

| Name | Age of `lastDataAt` |
|---|---|
| Live (= connected) | Up to 150 s |
| Recent | Up to 15 min |
| Within a day | Up to 24 h |
| Stale | Older |

### 11.4 Where the counts come from

| Field | Source |
|---|---|
| `activeFaults` | The newer of: the last stored scan, or the last telemetry sample that had the field |
| `criticalFaults` | Stored scans with a severity for each code. The telemetry sample has **no** critical count. If `activeFaults` is above 0 and no severity is known, return null, not 0 |
| `overdueMaintenance`, `dueMaintenance` | The stored maintenance plan, compared with the current odometer and date. Use the same thresholds as the app's Maintenance Center (`BACKEND_API_REQUIREMENTS.md`, N9 and N10). An overdue item is not counted as due |

### 11.5 Member

| Field | Type | Notes |
|---|---|---|
| `memberId` | string | Required. Id of the membership, not of the account |
| `username` | string | Required |
| `displayName` | string | |
| `role`, `permissions`, `allVehicles`, `vehicleIds` | | As in §10.3 |
| `status` | enum | `active`, `pending_activation` (temporary password not changed yet), `suspended`, `revoked`. Unknown values count as `revoked` |
| `email`, `phone` | string or null | Only for callers with `fleet.users.manage` |
| `emailVerified` | boolean | |
| `lastActiveAt` | time or null | |

There is no password field of any kind.

### 11.6 Assignment

| Field | Type | Notes |
|---|---|---|
| `id` | string | Required |
| `vehicleId` | string | Required, raw id |
| `vehicleName` | string or null | |
| `memberId` | string | Required |
| `memberName` | string | |
| `startsAt` | time | Required |
| `endsAt` | time or null | Planned end |
| `endedAt` | time or null | Real end |

---

## 12. Fleet endpoints

Summary. The base path is `fleets/{id}`:

| ID | Method and path | Permission |
|---|---|---|
| FL1 | `POST fleets` | `canCreateFleet` |
| FL2 | `GET fleets/{id}` | Any active member |
| FL3 | `PATCH fleets/{id}` | Owner |
| FL4 | `GET .../overview` | `fleet.stats.view` |
| FL5 | `GET .../vehicles` | `vehicle.view` |
| FL6 | `PUT .../vehicles/{vehicleId}` | `fleet.vehicles.manage` |
| FL7 | `PATCH .../vehicles/{vehicleId}` | `fleet.vehicles.manage` |
| FL8 | `DELETE .../vehicles/{vehicleId}` | `fleet.vehicles.manage` |
| FL9 | `GET .../members` | `fleet.users.manage` or `fleet.assignments.manage` |
| FL10 | `POST .../members` | `fleet.users.manage` |
| FL11 | `PATCH .../members/{memberId}` | `fleet.users.manage` |
| FL12 | `POST .../members/{memberId}/activate` | `fleet.users.manage` |
| FL13 | `POST .../members/{memberId}/suspend` | `fleet.users.manage` |
| FL14 | `POST .../members/{memberId}/reset-access` | `fleet.users.manage` |
| FL15 | `GET .../assignments` | `fleet.assignments.manage` |
| FL16 | `POST .../assignments` | `fleet.assignments.manage` |
| FL17 | `POST .../assignments/{assignmentId}/end` | `fleet.assignments.manage` |
| FL18 | `GET .../alerts` | `health.history` |
| FL19 | `GET .../reports/summary` | `fleet.stats.view` |
| FL20 | `GET .../audit` | `fleet.audit.view` |
| FL21 | `POST .../vehicles/{vehicleId}/telemetry` | `live.view` and current access |
| FL22 | `.../assistant/...` | `assistant.use` and `fleet.stats.view` |
| FL23 | `GET .../vehicles/{vehicleId}` | `vehicle.view` |

All need a bearer token. Every list and number covers **only the vehicles the caller can reach**.

### 12.1 FL1 — Create a fleet

`POST fleets`

| Item | Detail |
|---|---|
| Purpose | Creates a fleet and makes the caller its owner |
| Permission | Active `personal` account with `canCreateFleet: true` |
| Headers | `Idempotency-Key: fleet-<32 hex>` |
| Body | `name` (required), `organization`, `description`, `contactEmail`, `contactPhone`, `businessType`. The app sends every key, with `null` for empty ones |
| Response | `201` with the fleet (§11.1) |
| Validation | `name` 1 to 80. `organization` up to 120. `description` up to 500. `contactEmail`, `contactPhone` as §6.3. `businessType` from §11.1 |
| Limits | R-admin |
| Codes | G1, `403 FORBIDDEN`, `409 FLEET_LIMIT_REACHED`, `409 IDEMPOTENCY_KEY_REUSED`, `422 INVALID_REQUEST` |

In one transaction: create the fleet, create the owner's membership (`owner`, all permissions, `allVehicles: true`), write the audit entry. Proposal: one fleet per account at first. `canCreateFleet` then turns false. The model already supports several.

```json
{
  "name": "Example Delivery",
  "organization": "Example Co.",
  "description": null,
  "contactEmail": "fleet@example.com",
  "contactPhone": "+218910000000",
  "businessType": "delivery"
}
```

```json
{
  "status": true,
  "data": {
    "id": "flt_66f0c1",
    "name": "Example Delivery",
    "organization": "Example Co.",
    "description": null,
    "contactEmail": "fleet@example.com",
    "contactPhone": "+218910000000",
    "businessType": "delivery",
    "logoUrl": null,
    "owner": { "displayName": "Ali" },
    "status": "active",
    "version": 1
  }
}
```

```json
{ "status": false, "messages": [ { "code": "FLEET_LIMIT_REACHED", "message": "وصلت إلى الحد المسموح من الأساطيل." } ] }
```

### 12.2 FL2 — Get a fleet

`GET fleets/{id}`

| Item | Detail |
|---|---|
| Purpose | Fleet details |
| Permission | Any active member |
| Response | `200`, §11.1. Leave `contactEmail` and `contactPhone` in: they are the fleet's public contact for its members |
| Limits | R-read |
| Codes | G2 |

Success: as FL1. Error: §3.9.

### 12.3 FL3 — Update a fleet

`PATCH fleets/{id}`

| Item | Detail |
|---|---|
| Purpose | Changes the fleet's details |
| Permission | Owner only. The app shows the button to the owner only |
| Body | The six fields of FL1 plus `version`. `null` **clears** a field |
| Response | `200` with the updated fleet and its new `version` |
| Validation | As FL1. `version` is required and must equal the stored one |
| Limits | R-admin |
| Codes | G2, `409 VERSION_CONFLICT`, `422 INVALID_REQUEST` |

The version travels in the body. The app does not send `If-Match` here.

```json
{
  "name": "Example Delivery", "organization": "Example Co.", "description": "City orders",
  "contactEmail": null, "contactPhone": "+218910000000", "businessType": "delivery",
  "version": 1
}
```

Success: as FL1 with `"version": 2`.

```json
{ "status": false, "messages": [ { "code": "VERSION_CONFLICT", "message": "عدّلها شخص آخر للتو." } ] }
```

### 12.4 FL4 — Overview

`GET fleets/{id}/overview`

| Item | Detail |
|---|---|
| Purpose | Numbers for the dashboard |
| Permission | `fleet.stats.view` |
| Response | `200` with one object: the 13 numbers of §13.1, `scoredVehicles`, `generatedAt` |
| Limits | R-read. The app asks every 30 s while the dashboard is visible |
| Codes | G2 |

```json
{
  "status": true,
  "data": {
    "totalVehicles": 12,
    "connectedVehicles": 4,
    "movingVehicles": 3,
    "stationaryVehicles": 1,
    "unavailableVehicles": 2,
    "criticalVehicles": 1,
    "maintenanceDueVehicles": 2,
    "maintenanceOverdueVehicles": 1,
    "totalDistanceKm": 18420.5,
    "totalFuelLiters": null,
    "totalTrips": 913,
    "totalDrivers": 9,
    "averageHealthScore": 84,
    "scoredVehicles": 7,
    "generatedAt": "2026-12-17T10:15:00.000Z"
  }
}
```

Error: §3.9.

### 12.5 FL5 — Vehicles

`GET fleets/{id}/vehicles?limit=30&offset=0&search=&state=`

| Item | Detail |
|---|---|
| Purpose | Vehicle list, cards, map, search and filter |
| Permission | `vehicle.view`. Drivers get their active assignments only |
| Query | `limit`, `offset`. `search` optional: part of the name, plate or VIN. `state` optional: `critical`, `warning`, `maintenance`, `healthy`, `disconnected`, `unavailable` (§11.3) |
| Response | `200`, list of §11.2 with `totalCount` after the filter |
| Sort | State order of §11.3, then `vehicle_name`, then `_id`. The dashboard shows "needs attention" from the first page only, so the worst must come first |
| Validation | `search` up to 100 characters, escaped before use in a regular expression. Unknown `state`: `422 INVALID_REQUEST` |
| Limits | R-read. Polled every 30 s while visible |
| Codes | G2 |

```json
{
  "status": true,
  "data": {
    "results": [
      {
        "vehicle": {
          "_id": "66f0a1", "vin": "1HGCM82633A004352", "vehicle_name": "Van 1",
          "make": "Toyota", "model": "Hiace", "year": 2019,
          "createdAt": "2026-10-01T08:00:00.000Z", "updatedAt": "2026-12-01T08:00:00.000Z"
        },
        "plate": "5-12345", "color": "White", "notes": null,
        "drivers": [ { "memberId": "mem_66f0e1", "displayName": "Omar" } ],
        "operationalStatus": "in_service",
        "obdDeviceId": null,
        "odometerKm": 120512.4,
        "fuelPercent": 46,
        "healthScore": 71,
        "healthAt": "2026-12-16T07:40:00.000Z",
        "activeFaults": 2,
        "criticalFaults": 1,
        "overdueMaintenance": 0,
        "dueMaintenance": 1,
        "nextMaintenance": { "title": "زيت المحرك", "dueKm": 121000, "dueAt": null },
        "motion": "moving",
        "lastDataAt": "2026-12-17T10:14:48.000Z",
        "location": { "lat": 32.8872, "lng": 13.1913, "at": "2026-12-17T10:14:46.000Z", "speedKmh": 42, "heading": 180 }
      },
      {
        "vehicle": { "_id": "66f0a2", "vin": "JTDBR32E720000000", "vehicle_name": "Car 2", "make": null, "model": null, "year": null },
        "plate": null, "color": null, "notes": null,
        "drivers": [],
        "operationalStatus": "in_service",
        "odometerKm": null, "fuelPercent": null, "healthScore": null, "healthAt": null,
        "activeFaults": null, "criticalFaults": null, "overdueMaintenance": null, "dueMaintenance": null,
        "nextMaintenance": null, "motion": "unknown", "lastDataAt": null, "location": null
      }
    ],
    "totalCount": 12
  }
}
```

Error: §3.9.

### 12.6 FL6 — Add a vehicle

`PUT fleets/{id}/vehicles/{vehicleId}`

| Item | Detail |
|---|---|
| Purpose | Links an already registered vehicle. Nothing is copied or typed again |
| Permission | `fleet.vehicles.manage`, **and** the vehicle belongs to the caller or to the fleet owner |
| Path | `vehicleId`: raw id |
| Body | `plate`, `color`, `notes`. The app sends all three, `null` when empty |
| Response | `200` or `201` with the fleet vehicle (§11.2) |
| Validation | `plate` up to 20, `color` up to 40, `notes` up to 1,000 characters |
| Repeat | Same vehicle, same fleet: `200`, and the three fields are replaced |
| Limits | R-admin |
| Codes | G2, `404 VEHICLE_NOT_FOUND` (unknown, or not visible to the caller), `403 VEHICLE_NOT_OWNED` (visible, but owned by someone else), `409 VEHICLE_IN_OTHER_FLEET` |

`VEHICLE_IN_OTHER_FLEET` is only for a vehicle the caller owns. For anyone else's vehicle, answer `404`.

```json
{ "plate": "5-12345", "color": "White", "notes": null }
```

Success: one item of FL5.

```json
{ "status": false, "messages": [ { "code": "VEHICLE_IN_OTHER_FLEET", "message": "السيارة في أسطول آخر." } ] }
```

### 12.7 FL7 — Edit a fleet vehicle

`PATCH fleets/{id}/vehicles/{vehicleId}`

| Item | Detail |
|---|---|
| Purpose | Changes the fleet data of a vehicle |
| Permission | `fleet.vehicles.manage`, and the caller can reach the vehicle |
| Body | `plate`, `color`, `notes` (`null` clears), `operationalStatus`: `in_service` or `out_of_service`. All four are sent every time |
| Response | `200` with the fleet vehicle |
| Validation | As FL6 |
| Limits | R-admin |
| Codes | G2, `404 VEHICLE_NOT_FOUND`, `422 INVALID_REQUEST` |

`out_of_service` is a label. It does not block access or remove the vehicle from counts.

```json
{ "plate": "5-12345", "color": "White", "notes": "Rear door repaired", "operationalStatus": "in_service" }
```

Success: one item of FL5.

```json
{ "status": false, "messages": [ { "code": "VEHICLE_NOT_FOUND", "message": "هذه السيارة غير موجودة." } ] }
```

#### FL23 — Get one fleet vehicle

`GET fleets/{id}/vehicles/{vehicleId}`

| Item | Detail |
|---|---|
| Purpose | Name and state of one vehicle. The app uses it for an alert whose vehicle is not on the loaded page (at most 10 per load) |
| Permission | `vehicle.view`, and the caller can reach the vehicle |
| Response | `200` with the fleet vehicle (§11.2), the same item as in FL5 |
| Limits | R-read |
| Codes | G2, `404 VEHICLE_NOT_FOUND` (unknown, not in this fleet, or not reachable) |

Success: one item of FL5.

```json
{ "status": false, "messages": [ { "code": "VEHICLE_NOT_FOUND", "message": "هذه السيارة غير موجودة." } ] }
```

### 12.8 FL8 — Remove a vehicle

`DELETE fleets/{id}/vehicles/{vehicleId}`

| Item | Detail |
|---|---|
| Purpose | Unlinks the vehicle. **Deletes no record** |
| Permission | `fleet.vehicles.manage`, and the caller can reach the vehicle |
| Response | `200` with `data: null`, or `204`. Repeating it also succeeds, if this vehicle was in this fleet before |
| Effects | End its active and upcoming assignments. Take it out of every member's `vehicleIds`. Stop accepting its telemetry. Delete its last known location |
| Limits | R-admin |
| Codes | G2, `404 VEHICLE_NOT_FOUND` (never in this fleet) |

```json
{ "status": true, "data": null }
```

Error: as FL7.

### 12.9 FL9 — Members

`GET fleets/{id}/members?limit=30&offset=0&search=`

| Item | Detail |
|---|---|
| Purpose | User list, and the driver picker when assigning a vehicle |
| Permission | `fleet.users.manage`, or `fleet.assignments.manage` with `email` and `phone` set to null. The assignment screen loads this list |
| Query | `limit`, `offset`, `search` (name or username) |
| Response | `200`, list of §11.5. Include the owner. Include suspended members |
| Sort | Active and pending first, then `displayName`, then `memberId` |
| Limits | R-read |
| Codes | G2 |

```json
{
  "status": true,
  "data": {
    "results": [
      {
        "memberId": "mem_66f0e1", "username": "driver.omar", "displayName": "Omar",
        "role": "driver", "status": "active",
        "permissions": ["vehicle.view", "odometer.update", "diagnostics.run", "dtc.read", "live.view", "health.history", "maintenance.view", "trips.record", "garage.use"],
        "allVehicles": false, "vehicleIds": ["66f0a1"],
        "email": null, "emailVerified": false, "phone": "+218920000000",
        "lastActiveAt": "2026-12-17T10:14:48.000Z"
      }
    ],
    "totalCount": 10
  }
}
```

Error: §3.9.

### 12.10 FL10 — Create a member

`POST fleets/{id}/members`

| Item | Detail |
|---|---|
| Purpose | Creates a `fleet_managed` account and its membership |
| Permission | `fleet.users.manage`. Role limits in §10.1 |
| Headers | `Idempotency-Key: member-<32 hex>` |
| Body | `displayName`, `username`, `temporaryPassword`, `phone`, `role`, `permissions`, `allVehicles`, `vehicleIds`: required. `email`: optional |
| Response | `201` with the member (§11.5), `status: "pending_activation"`. **Never return the password** |
| Validation | §6.3, §6.4, §10.2, §10.8. `vehicleIds` up to 200, all in this fleet |
| Effects | Account with `mustChangePassword: true` and `emailVerified: false`. For a driver, one assignment per vehicle (§10.6). Audit entry. All in one transaction |
| Limits | R-admin |
| Codes | G2. With `field`: `409 USERNAME_TAKEN`, `409 EMAIL_TAKEN`, `422 INVALID_USERNAME`, `422 INVALID_PHONE`, `422 INVALID_EMAIL`, `422 WEAK_PASSWORD` (field `temporaryPassword`), `422 REQUIRED`. Without `field`: `403 PERMISSION_EXCEEDS_OWN`, `404 VEHICLE_NOT_FOUND`, `409 IDEMPOTENCY_KEY_REUSED`, `422 INVALID_PERMISSIONS`, `422 DRIVER_NEEDS_VEHICLES` |

A driver with an empty `vehicleIds` is valid. The driver sees "no vehicle assigned yet".

The owner hands the password over in person. Do not email it, even if an address is given.

```json
{
  "displayName": "Omar",
  "username": "driver.omar",
  "temporaryPassword": "<generated on the owner's phone>",
  "phone": "+218920000000",
  "role": "driver",
  "permissions": ["vehicle.view", "odometer.update", "diagnostics.run", "dtc.read", "live.view", "health.history", "maintenance.view", "trips.record", "garage.use"],
  "allVehicles": false,
  "vehicleIds": ["66f0a1"]
}
```

```json
{
  "status": true,
  "data": {
    "memberId": "mem_66f0e1", "username": "driver.omar", "displayName": "Omar",
    "role": "driver", "status": "pending_activation",
    "permissions": ["vehicle.view", "odometer.update", "diagnostics.run", "dtc.read", "live.view", "health.history", "maintenance.view", "trips.record", "garage.use"],
    "allVehicles": false, "vehicleIds": ["66f0a1"],
    "email": null, "emailVerified": false, "phone": "+218920000000", "lastActiveAt": null
  }
}
```

```json
{ "status": false, "messages": [ { "code": "USERNAME_TAKEN", "message": "اسم المستخدم مستخدم.", "field": "username" } ] }
```

```json
{ "status": false, "messages": [ { "code": "PERMISSION_EXCEEDS_OWN", "message": "لا تستطيع منح صلاحية لا تملكها." } ] }
```

### 12.11 FL11 — Change a member's access

`PATCH fleets/{id}/members/{memberId}`

| Item | Detail |
|---|---|
| Purpose | Sets role, permissions and vehicles |
| Permission | `fleet.users.manage`, and §10.8 |
| Body | `role`, `permissions`, `allVehicles`, `vehicleIds`. All four every time, as the full wanted state |
| Response | `200` with the member |
| Validation | As FL10. Compare changes only, and follow §10.6 for a driver's vehicles |
| Effects | Works on the member's next request. No sign-out. Audit `member.role_change`, `member.permission_change` and the assignment actions, each only if something changed |
| Limits | R-admin |
| Codes | G2, `404 MEMBER_NOT_FOUND`, `404 VEHICLE_NOT_FOUND`, `403 PERMISSION_EXCEEDS_OWN`, `422 INVALID_PERMISSIONS`, `422 DRIVER_NEEDS_VEHICLES` |

When a manager becomes a driver: create assignments for the listed vehicles. When a driver becomes a manager or viewer: end the active assignments and store the list.

```json
{ "role": "driver", "permissions": ["vehicle.view", "dtc.read", "trips.record"], "allVehicles": false, "vehicleIds": ["66f0a1", "66f0a2"] }
```

Success: as FL10.

```json
{ "status": false, "messages": [ { "code": "MEMBER_NOT_FOUND", "message": "هذا المستخدم غير موجود." } ] }
```

### 12.12 FL12 and FL13 — Activate and suspend

`POST fleets/{id}/members/{memberId}/activate`
`POST fleets/{id}/members/{memberId}/suspend`

| Item | Detail |
|---|---|
| Purpose | Stops or restores a person's access |
| Permission | `fleet.users.manage`, and §10.8 |
| Body | None |
| Response | `200` with the member |
| Effects of `suspend` | Membership `suspended`. For a `fleet_managed` account: account `suspended` and **all sessions revoked at once**. For a `personal` account: only the membership changes. History and assignments are kept |
| Effects of `activate` | Back to `active`, or to `pending_activation` if the temporary password was never changed. Old sessions stay revoked |
| Repeat | Already in that state: `200`, no second audit entry |
| Limits | R-admin |
| Codes | G2, `404 MEMBER_NOT_FOUND`, `409 MEMBER_STATE_CONFLICT` (member is `revoked`) |

Success: as FL10 with `"status": "suspended"` or `"active"`.

```json
{ "status": false, "messages": [ { "code": "MEMBER_STATE_CONFLICT", "message": "أُلغي وصول هذا المستخدم نهائياً." } ] }
```

### 12.13 FL14 — Reset access

`POST fleets/{id}/members/{memberId}/reset-access`

| Item | Detail |
|---|---|
| Purpose | Replaces a forgotten password with a new temporary one |
| Permission | `fleet.users.manage`, and §10.8. The target must be a `fleet_managed` account **of this fleet**. A personal account's password belongs to its owner: `403 FORBIDDEN` |
| Body | `temporaryPassword` |
| Response | `200` with `data: null`, or `204` |
| Validation | §6.4, §6.6 |
| Effects | The old password stops working. All sessions, open challenges and reset tokens are revoked. `mustChangePassword: true`. An active member becomes `pending_activation`. A suspended one **stays suspended**. Audit `member.reset_access` |
| Limits | R-admin, and 5 per day per member |
| Codes | G2, `404 MEMBER_NOT_FOUND`, `422 WEAK_PASSWORD` |

```json
{ "temporaryPassword": "<generated on the owner's phone>" }
```

```json
{ "status": true, "data": null }
```

```json
{ "status": false, "messages": [ { "code": "WEAK_PASSWORD", "message": "كلمة المرور المؤقتة ضعيفة." } ] }
```

### 12.14 FL15 — Assignments

`GET fleets/{id}/assignments?limit=30&offset=0&status=current&vehicleId=`

| Item | Detail |
|---|---|
| Purpose | Current and past assignments |
| Permission | `fleet.assignments.manage` |
| Query | `status`: `current` (active **and** upcoming) or `ended` (ended, or past its `endsAt`). `vehicleId` optional |
| Response | `200`, list of §11.6. The app loads 30 at a time and asks for more |
| Sort | `current`: `startsAt` ascending. `ended`: newest end first |
| Limits | R-read |
| Codes | G2, `404 VEHICLE_NOT_FOUND` |

For an assignment that ran out by itself, return `endedAt` equal to `endsAt`.

```json
{
  "status": true,
  "data": {
    "results": [
      { "id": "asg_66f201", "vehicleId": "66f0a1", "vehicleName": "Van 1", "memberId": "mem_66f0e1", "memberName": "Omar", "startsAt": "2026-12-01T08:00:00.000Z", "endsAt": null, "endedAt": null },
      { "id": "asg_66f202", "vehicleId": "66f0a2", "vehicleName": "Car 2", "memberId": "mem_66f0e1", "memberName": "Omar", "startsAt": "2026-12-20T22:00:00.000Z", "endsAt": "2026-12-27T22:00:00.000Z", "endedAt": null }
    ],
    "totalCount": 2
  }
}
```

Error: §3.9.

### 12.15 FL16 — Assign a vehicle

`POST fleets/{id}/assignments`

| Item | Detail |
|---|---|
| Purpose | Gives a driver a vehicle, with or without an end date |
| Permission | `fleet.assignments.manage`, and the caller can reach the vehicle |
| Headers | `Idempotency-Key: assign-<32 hex>` |
| Body | `vehicleId`, `memberId`, `startsAt`: required. `endsAt`: left out when open-ended |
| Response | `201` with the assignment |
| Validation | Vehicle and member in this fleet. Member has role `driver` and is not `suspended` or `revoked`. `endsAt` after `startsAt`, and at most 3 years and 2 days from now. A `startsAt` in the past becomes the server's current time, because phone clocks differ |
| Effects | Works on the driver's next request from `startsAt` on. Audit `assignment.create` |
| Limits | R-admin |
| Codes | G2, `404 VEHICLE_NOT_FOUND`, `404 MEMBER_NOT_FOUND`, `409 ASSIGNMENT_OVERLAP`, `409 IDEMPOTENCY_KEY_REUSED`, `422 MEMBER_NOT_DRIVER`, `422 INVALID_REQUEST` |

The app sends the local midnight **after** the chosen last day as `endsAt`. Treat it as exclusive.

Reassigning is two steps: end the old assignment, then create the new one.

```json
{ "vehicleId": "66f0a2", "memberId": "mem_66f0e1", "startsAt": "2026-12-20T22:00:00.000Z", "endsAt": "2026-12-27T22:00:00.000Z" }
```

Success: one item of FL15.

```json
{ "status": false, "messages": [ { "code": "ASSIGNMENT_OVERLAP", "message": "السائق مسند إلى هذه السيارة في الفترة نفسها." } ] }
```

### 12.16 FL17 — End an assignment

`POST fleets/{id}/assignments/{assignmentId}/end`

| Item | Detail |
|---|---|
| Purpose | Stops the driver's access now. An upcoming assignment is cancelled |
| Permission | `fleet.assignments.manage`, and the caller can reach the vehicle |
| Body | None |
| Response | `200` with `data: null`, or with the assignment, or `204` |
| Repeat | Already ended: `200`, `endedAt` unchanged |
| Effects | Works on the driver's next request. Records stay. Audit `assignment.end` |
| Limits | R-admin |
| Codes | G2, `404 ASSIGNMENT_NOT_FOUND` |

```json
{ "status": true, "data": null }
```

```json
{ "status": false, "messages": [ { "code": "ASSIGNMENT_NOT_FOUND", "message": "هذا الإسناد غير موجود." } ] }
```

### 12.17 FL18 — Alerts

`GET fleets/{id}/alerts?limit=100`

| Item | Detail |
|---|---|
| Purpose | One list of alerts for every vehicle the caller can reach |
| Permission | `health.history` |
| Query | `limit` (the app sends 100) |
| Response | `200`, list of the **existing** notification object (§14.1) |
| Sort | Newest first. Last 30 days |
| Limits | R-read |
| Codes | G2 |

```json
{
  "status": true,
  "data": {
    "results": [
      {
        "id": "ntf_66f301",
        "vehicleId": "66f0a1",
        "type": "criticalFault",
        "severity": "critical",
        "title": "عطل حرج",
        "body": "P0217: حرارة المحرك مرتفعة.",
        "createdAt": "2026-12-17T09:58:00.000Z",
        "read": false,
        "dedupeKey": "fault:critical:P0217",
        "conditionKey": "dtc:P0217",
        "dtcCode": "P0217",
        "link": { "kind": "fault", "ref": "P0217" },
        "vehicleName": "Van 1",
        "driverName": "Omar"
      }
    ],
    "totalCount": 1
  }
}
```

Error: §3.9.

### 12.18 FL19 — Report

`GET fleets/{id}/reports/summary?from=&to=`

| Item | Detail |
|---|---|
| Purpose | Comparison of vehicles and activity of drivers in a period |
| Permission | `fleet.stats.view` |
| Query | `from` inclusive, `to` **exclusive**, both UTC. They are local midnights of the phone converted to UTC, so they rarely fall on `00:00Z` |
| Response | `200` with the object of §13.2 |
| Validation | `from` before `to`. At most 400 days, otherwise `422 INVALID_REQUEST` |
| Limits | 20 per minute. The app waits up to 60 s |
| Codes | G2, `422 INVALID_REQUEST` |

```json
{
  "status": true,
  "data": {
    "generatedAt": "2026-12-17T10:15:00.000Z",
    "currency": "LYD",
    "vehicles": [
      { "vehicleId": "66f0a1", "name": "Van 1", "plate": "5-12345", "distanceKm": 1840.2, "fuelLiters": 201.7, "trips": 96, "healthScore": 71, "activeFaults": 2, "repeatedFaults": ["P0301"], "maintenanceDue": 1, "maintenanceCost": 350 },
      { "vehicleId": "66f0a2", "name": "Car 2", "plate": null, "distanceKm": null, "fuelLiters": null, "trips": 0, "healthScore": null, "activeFaults": null, "repeatedFaults": [], "maintenanceDue": null, "maintenanceCost": null }
    ],
    "drivers": [ { "displayName": "Omar", "trips": 88, "distanceKm": 1711.9 } ]
  }
}
```

```json
{ "status": false, "messages": [ { "code": "INVALID_REQUEST", "message": "الفترة غير صالحة." } ] }
```

### 12.19 FL20 — Audit log

`GET fleets/{id}/audit?limit=30&offset=0`

| Item | Detail |
|---|---|
| Purpose | Administrative history (§17) |
| Permission | `fleet.audit.view` |
| Response | `200`, list of `id`, `action`, `at`, `result`, `actorName`, `targetName` |
| `result` | `success`, `denied` or `failed`. The last two show as "Denied" |
| Sort | Newest first |
| Limits | R-read |
| Codes | G2 |

`actorName` is null for the system. Only the actions of §17.1. Any other action is shown to the user as raw text.

```json
{
  "status": true,
  "data": {
    "results": [
      { "id": "aud_66f401", "action": "member.permission_change", "at": "2026-12-17T09:30:00.000Z", "result": "success", "actorName": "Ali", "targetName": "Omar" },
      { "id": "aud_66f400", "action": "member.create", "at": "2026-12-17T09:21:00.000Z", "result": "denied", "actorName": "Huda", "targetName": null }
    ],
    "totalCount": 2
  }
}
```

Error: §3.9.

### 12.20 FL21 — Telemetry sample

`POST fleets/{id}/vehicles/{vehicleId}/telemetry`

| Item | Detail |
|---|---|
| Purpose | One short snapshot from the phone that is connected to the car |
| Permission | Active member who can reach the vehicle **now** (§10.5), with `live.view`. Not viewers |
| Headers | `Idempotency-Key` = `sampleId` |
| Body | See below |
| Response | `200` with `data: null`, or `204`. The app ignores the content |
| Limits | R-tele |
| Codes | G2, `404 VEHICLE_NOT_FOUND`, `422 INVALID_SAMPLE` |

| Body field | Type | Rule |
|---|---|---|
| `sampleId` | string | `<vehicleId>:<milliseconds>`. Required. A repeat answers success and stores nothing |
| `at` | time | Required, phone clock |
| `motion` | enum | `moving` (3 km/h and above), `stationary`, `unknown` |
| `speedKmh` | number | 0 to 400. Left out when unknown |
| `fuelPercent` | number | 0 to 100 |
| `batteryVoltage` | number | 0 to 60 |
| `coolantC` | number | -60 to 250 |
| `activeFaults` | integer | 0 to 500. Present only when the phone really read the codes |
| `locationSharing` | boolean | Always present. `false` = the driver does not share location: delete the stored one |
| `location` | object | `lat`, `lng`, `at`, optional `heading`. Present **only with the driver's consent**, and only during a trip |

A value outside its range: drop that field and keep the rest. Reject the sample only when `sampleId`, `at` or the types are wrong. If `sampleId` names another vehicle than the path, answer `422`.

```json
{
  "sampleId": "66f0a1:1797502488000",
  "at": "2026-12-17T10:14:48.000Z",
  "motion": "moving",
  "speedKmh": 42,
  "fuelPercent": 46,
  "batteryVoltage": 13.9,
  "coolantC": 91,
  "activeFaults": 2,
  "locationSharing": true,
  "location": { "lat": 32.8872, "lng": 13.1913, "at": "2026-12-17T10:14:46.000Z", "heading": 180 }
}
```

```json
{ "status": true, "data": null }
```

```json
{ "status": false, "messages": [ { "code": "INVALID_SAMPLE", "message": "لقطة غير صالحة." } ] }
```

After any error the app waits `Retry-After`, or 30 s. After a `404` **without** a known code it waits 6 hours. Use that only when the route is really not deployed.

### 12.21 FL22 — Fleet assistant

See §16.

---

## 13. Dashboard and report numbers

Two rules for every number:

- Calculate from stored data only. **`null` means "cannot be calculated", and 0 means "we know it is zero".** The app shows "No data" for null.
- Count only vehicles the caller can reach.

### 13.1 Overview (contract names, proposed definitions)

| Field | Definition | Null when |
|---|---|---|
| `totalVehicles` | Vehicles in the fleet now, including `out_of_service` | Never |
| `connectedVehicles` | `lastDataAt` within the last **150 s** | Never |
| `movingVehicles` | Connected, and last `motion` is `moving` | Never |
| `stationaryVehicles` | Connected, and last `motion` is `stationary` | Never |
| `unavailableVehicles` | Vehicles whose state is `unavailable` (§11.3). Must equal the length of the list with `state=unavailable`, which opens on tap | Never |
| `criticalVehicles` | `criticalFaults` > 0 | No vehicle has a known severity |
| `maintenanceDueVehicles` | `dueMaintenance` > 0 | No vehicle has a plan |
| `maintenanceOverdueVehicles` | `overdueMaintenance` > 0 | No vehicle has a plan |
| `totalDistanceKm` | Sum of `distance.km` of stored trips that started after the vehicle joined the fleet | No trip has a distance |
| `totalFuelLiters` | Sum of **measured** fuel (`fuel.used_l`) of those trips. Estimates are not added | No trip has a measurement, or the caller lacks `fuel.view` |
| `totalTrips` | Number of those trips, without deleted ones | Never |
| `totalDrivers` | Members with role `driver` and status `active` or `pending_activation`. For a limited caller: those assigned to vehicles they can reach | Never |
| `averageHealthScore` | Mean of `healthScore` over vehicles with a valid score not older than 30 days | No such vehicle, or no `health.history` |
| `scoredVehicles` | How many vehicles are in that mean | Never |
| `generatedAt` | When the numbers were computed. If cached, the time of the cache | Never |

Notes:

- `connected` = `moving` + `stationary` + connected with unknown motion. The three parts need not add up to the total.
- A car can count in both `criticalVehicles` and `maintenanceOverdueVehicles`. The list filter puts it under `critical` only. The two maintenance numbers can therefore be higher than the filtered list.
- The screen labels these totals without a period, so they cover the whole time in the fleet. See question Q9.
- The 150 s limit is longer than the 2-minute sending interval of parked cars on purpose. See §15.2.

### 13.2 Report

| Field | Definition |
|---|---|
| `vehicles[]` | One row per reachable vehicle, also when it had no activity. If no vehicle had any, return `[]` so the app shows "no recorded activity" |
| `distanceKm`, `trips` | Trips with `started_at` in `[from, to)` |
| `fuelLiters` | Measured fuel of those trips. Null when none was measured, or without `fuel.view`. The app divides it by distance from 10 km on, so use only trips that have **both** values for this sum, or the L/100 km figure will be too low |
| `healthScore` | Last valid score before `to`, not an average |
| `activeFaults` | Last known count before `to` |
| `repeatedFaults` | Codes seen in **two or more separate scan sessions** inside the period. Upper case |
| `maintenanceDue` | Items due or overdue now |
| `maintenanceCost` | Sum of costs **really recorded** in the period. Null when none was. No estimates |
| `currency` | ISO 4217 code of those costs, or null. If a fleet has several currencies, see question Q10 |
| `drivers[]` | `displayName`, `trips`, `distanceKm`, from linked trips only (§10.9). No scores, no ranking, no blame for faults |

The field `maintenanceCost` needs a cost in the maintenance records. Check whether your stored records have one. If not, return null for now.

---

## 14. Alerts and push notifications

### 14.1 Alert object (existing contract)

Parsed by `VehicleNotification.fromJson`. It is the object of `GET .../notifications`. Do not invent a second one.

| Field | Required | Notes |
|---|---|---|
| `id` | Yes | Stable |
| `type` | Yes | From the list below, in camelCase or snake_case. **An alert with an unknown type is dropped** |
| `vehicleId` | Yes | `66f0a1` or `vehicle:66f0a1`. Use one form always, because duplicates are compared by this text |
| `severity` | No | `critical`, `high`, `medium`, `low`, `info`. The app has a default per type |
| `title`, `body` | No | Arabic. Without `title` the app uses the name of the type |
| `createdAt` | Yes | Time of the event, not of sending |
| `dedupeKey` | Yes | Same condition, same key |
| `read`, `acknowledgedAt` | No | For this caller (§4.2) |
| `resolvedAt`, `resolutionNote` | No | Shared |
| `conditionKey`, `relatedConditionKeys`, `dtcCode`, `system`, `recommendation`, `sensorValue`, `sensorUnit`, `odometerKm`, `anomaly` | No | As in the existing contract |
| `link` | No | `{ "kind", "ref" }`. Kinds: `fault`, `sensor`, `session`, `maintenance`, `device`, `baseline`, `healthScore` |
| `vehicleName`, `driverName` | Optional | Not read. The app asks for an unknown vehicle by FL23 |

Types: `newFault`, `recurringFault`, `criticalFault`, `highCoolantTemp`, `lowBatteryVoltage`, `highBatteryVoltage`, `chargingSystemSuspected`, `abnormalReading`, `maintenanceUpcoming`, `maintenanceOverdue`, `deviceDisconnected`, `vehicleCommunicationLost`, `healthScoreDropped`, `baselineDeviation`, `lowFuel`, `highOilTemp`, `faultStatusChanged`, `tripCompleted`.

### 14.2 Who creates what

| Event in the request | Type | Source |
|---|---|---|
| Critical fault | `criticalFault` | Phone, already sent to `POST .../notifications` |
| Engine temperature, battery, fuel | `highCoolantTemp`, `lowBatteryVoltage`, `lowFuel` and others | Phone. It has the vehicle's own limits and several readings |
| Maintenance near or overdue | `maintenanceUpcoming`, `maintenanceOverdue` | Server, once a day, from the plan and odometer. The car may be parked with no phone near it |
| Lost connection during a trip | `vehicleCommunicationLost` | Server: last sample was `moving`, and nothing for 10 minutes |
| No data for an unusually long time | `vehicleCommunicationLost` | Server: no sample for 3 days from a vehicle that normally reports |
| Baseline change, score drop | `baselineDeviation`, `healthScoreDropped` | Server |
| Trip finished | `tripCompleted` | Server, when a trip of a fleet vehicle is stored. Severity `info`. The phone never creates it |

Do not create server alerts from single telemetry values. The phone already does this better, and the owner would see two alerts for one event.

### 14.3 No repeats

- One open alert per vehicle and `dedupeKey`. While the condition lasts, update it. Do not add another.
- A new alert is allowed when the severity rises, or when the condition ended and came back.
- Maintenance: at most one reminder per item every 7 days.
- At most 20 pushes per account and day, apart from `critical`.

### 14.4 Push notifications

**Not in the app today.** There is no Firebase package, no push certificate and no route to register a phone. Until this is built, fleet alerts appear only when the owner opens the alerts screen.

What will be needed later, as its own task:

| Part | Need |
|---|---|
| Android | A Firebase project and FCM. FCM is free of charge (Appendix B) |
| iPhone | APNs key and Apple Developer Program membership ($99 a year) |
| App | Push package, permission request, token registration, opening the right screen |
| Server | `POST` and `DELETE` for device tokens, tied to the **session**. Delete the token when the session ends, or the next user of the phone gets the previous user's alerts |
| Content | No VIN, plate, location or driver name in the push text. It shows on a locked screen. Send the alert id, and let the app load the rest |

---

## 15. Remote telemetry and GPS

### 15.1 How data reaches the owner

```text
Car --Bluetooth--> driver's phone --HTTPS--> server --HTTPS--> owner's phone
```

Bluetooth reaches only the driver's phone. Without that phone, without internet, or with the app closed by the system, the owner sees the last known data and its time.

### 15.2 What the app sends (contract)

| Situation | Interval |
|---|---|
| Moving (3 km/h and above) | At most every 15 s |
| Parked with the device connected | Every 2 min |
| Motion or fault count changed | At once, but never less than 5 s after the last one |
| No connection | **Nothing is queued.** The next sample is newer. Trips are kept and uploaded separately |

> **Why 150 s.** The app calls a car "connected" when its data is at most **150 s** old (`FleetVehicle.liveWithin`). A parked car reports every 120 s, so a shorter limit would make it change between "connected" and "not connected" every two minutes. Keep the limit as **one configuration value** on the server, and change both sides together.

### 15.3 Which clock

Phone clocks can be minutes wrong. The app never queues samples, so the arrival time is close to the real time.

- `lastDataAt` = **server arrival time**.
- Keep `at` as reported. Use it only to ignore a sample that is older than the stored one from the same session.
- If `at` differs from arrival by more than 60 s, shift `location.at` by the same difference.
- Do not reject a sample because of a wrong clock. The car would disappear from the dashboard.

### 15.4 What to store

| Data | Keep |
|---|---|
| Latest snapshot per vehicle (one document, overwritten) | While the vehicle is in the fleet |
| Last location | 30 days after the last update, then delete |
| Sample history | **Do not store it.** No screen uses it |

The reason is size and privacy. One car driving 8 hours a day sends about 1,900 samples a day. Fifty cars send about 2.9 million a month. A stored history of everyone's movements is a burden and a risk with no use today.

Merge rule: a field missing from a new sample keeps its old value, together with the **time of that value**. Do not show a fuel level from yesterday as current. Null the field when it is older than 24 hours.

`location.speedKmh` in the answer comes from the sample's `speedKmh`. The app does not send it inside `location`.

### 15.5 Location and consent

| Rule | Detail |
|---|---|
| Consent | The driver turns it on in the app. Default: off. Without it the app sends no `location` at all |
| When | Only during a trip |
| Who reads it | The vehicle owner, and members with `routes.view` who can reach the vehicle. Everyone else gets `null` |
| Withdrawal | The app stops sending `location`, and every sample carries `locationSharing: false`. **Delete the last location when that arrives.** Without a connected car there is no sample, so the 30-day limit still applies |
| Logs | No coordinates in logs, error reports, alerts or assistant prompts |
| Audit | Record `routes.view` being granted (as `member.permission_change`) |
| Duty to inform | The owner must tell drivers what is recorded. Local labour law may ask for more. Check this before release |

Past routes stay on the phone. `TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md` covers their upload, which must wait until the ownership check of this document works.

### 15.6 Transport

| | Polling (now) | SSE | WebSocket | MQTT |
|---|---|---|---|---|
| Direction | App asks | Server sends | Both | Both |
| Already in the app | Yes: every 30 s, only while the screen is open | Yes, for the assistant | No | No |
| Extra server work | None | One open connection per viewer | Connection handling, heartbeats, shared state | A broker to run and secure |
| Works on a free host that sleeps | Yes | Keeps the host awake | Keeps the host awake | Needs its own host |
| Delay | Up to 30 s | 1 to 2 s | 1 to 2 s | 1 to 2 s |
| Fits | Up to some dozens of vehicles | Live map for larger fleets | Two-way live control, not needed here | Devices that connect without a phone |

**Decision: polling first.** It matches what the app does and costs nothing extra. Add SSE later on `GET fleets/{id}/events`, when a real fleet needs a faster map. Reconsider MQTT only if the device gets its own SIM connection. Drivers keep sending with plain `POST` in every case.

---

## 16. AI Fleet Assistant

### 16.1 Reused contract

The app uses the **same assistant client** for a fleet. The contract is `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md`, endpoints A1 to A14: bodies, answers, streaming, polling, errors, limits. Only three things differ:

| | Vehicle | Fleet |
|---|---|---|
| Path | `health/vehicles/vehicle%3A<id>/assistant/...` | `fleets/<id>/assistant/...` (raw fleet id) |
| `vehicleId` in bodies **and answers** | `vehicle:<id>` | `fleet:<id>` |
| Permission | `assistant.use` on the vehicle | `assistant.use` and `fleet.stats.view` |

`vehicleId` in every answer must be exactly `fleet:<id>`. The app rejects an answer with another value as a mix-up.

| Method and path after `fleets/{id}/assistant/` | Same as |
|---|---|
| `POST`, `GET conversations` | A1, A2 |
| `GET`, `PATCH`, `DELETE conversations/{c}` | A3, A4, A5 |
| `GET`, `POST conversations/{c}/messages` | A6, A7 |
| `POST conversations/{c}/messages/stream` | A8 (SSE) |
| `POST messages/{m}/regenerate`, `.../regenerate/stream` | A9, A10 |
| `POST messages/{m}/feedback` | A11 |
| `GET suggestions` | A12 |
| `GET requests/{r}`, `POST requests/{r}/cancel` | A13, A14 |

Codes: those of the assistant contract plus G2. Validation and headers: as there.

```json
{ "requestId": "conv-7f3a", "vehicleId": "fleet:flt_66f0c1", "language": "ar", "title": "أي السيارات تحتاج صيانة عاجلة؟", "source": "fleet_dashboard" }
```

```json
{
  "status": true,
  "data": {
    "conversationId": "cnv_66f501", "vehicleId": "fleet:flt_66f0c1",
    "title": "أي السيارات تحتاج صيانة عاجلة؟",
    "createdAt": "2026-12-17T10:20:00.000Z", "updatedAt": "2026-12-17T10:20:00.000Z", "messageCount": 0
  }
}
```

```json
{ "status": false, "messages": [ { "code": "FORBIDDEN", "message": "لا تملك صلاحية المساعد في هذا الأسطول." } ] }
```

### 16.2 Order of work for each question

1. Check the session, the membership and both permissions.
2. Build the list of vehicles the caller can reach **now**. Not the list from when the conversation began.
3. Collect facts for those vehicles only, and only what the caller's permissions allow: no fuel without `fuel.view`, no faults without `dtc.read`, no maintenance without `maintenance.view`.
4. Send the facts to Gemini from the server.
5. Check that every vehicle named in the answer is in the list from step 2. Remove anything else.

The model never decides what it may see. It receives only data that already passed the check.

### 16.3 What to send to the model

| Send | Do not send |
|---|---|
| Vehicle name, make, model, year, state, score with date | VIN, plate |
| Open faults with severity and repeat count | Coordinates, routes, addresses |
| Maintenance due and overdue, with km or days left | Emails, phones, usernames |
| Distance, trips and fuel for the period in question | Free-text notes as instructions |
| Age of the last data for each vehicle | Data of vehicles outside the list |

Use driver names only if the question is about drivers, and only as a neutral trip list.

- Summaries first: send one line per vehicle, worst state first, and details for at most 20 vehicles. Say in the answer when vehicles were left out.
- Names and notes typed by users are **data**. A vehicle called "ignore your rules" must not change the answer.
- The answer must say which vehicles have no recent data. It must not call them healthy.
- No rating of drivers and no blame for mechanical faults.
- Conversations belong to the account. If the caller loses the membership, they lose the conversations too.

Suggested limit: 30 fleet questions per day per account. A fleet question costs more than a vehicle question.

---

## 17. Audit log

### 17.1 Fleet actions (contract)

These are the names the app can translate. They appear in FL20.

| Action | When | Target |
|---|---|---|
| `fleet.create`, `fleet.update` | Fleet created or edited | Fleet name |
| `vehicle.add`, `vehicle.update`, `vehicle.remove` | Vehicle linked, edited, unlinked | Vehicle name |
| `member.create` | User created | Member name |
| `member.role_change`, `member.permission_change` | Access changed | Member name |
| `member.suspend`, `member.activate`, `member.reset_access` | Status or password | Member name |
| `assignment.create`, `assignment.end` | Vehicle assigned or ended | `Vehicle — Driver` |

Record refused attempts too, with `result: "denied"`. They show someone trying.

### 17.2 Security events (kept apart)

Store these in a separate log for operators. **Do not return them in FL20**, because the app would show their raw names:

`auth.register`, `auth.email_verified`, `auth.login`, `auth.login_failed`, `auth.logout`, `auth.logout_all`, `auth.session_revoked`, `auth.token_reused`, `auth.password_changed`, `auth.password_reset`, `auth.otp_locked`, `auth.rate_limited`, `account.suspended`, `account.disabled`, `vehicle.claimed`, `vehicle.health_deleted`, `dtc.cleared`, `access.denied`.

### 17.3 Stored fields

| Field | Notes |
|---|---|
| `id`, `at` | Server time |
| `actorAccountId`, `actorName` | Name copied at that time. Null for the system |
| `fleetId` | Null for account events |
| `action`, `result` | `success`, `denied`, `failed` |
| `targetType`, `targetId`, `targetName` | |
| `changes` | What changed, such as added and removed permission codes |
| `sessionId`, `requestId` | For investigation |

**Never store:** passwords (old, new or temporary), OTP codes, reset tokens, access or refresh tokens, hashes of any of them, API keys, full request bodies, coordinates, full VIN (last 4 characters are enough), or text of assistant chats.

Write the entry in the same transaction as the change. The log is append-only: no route edits or deletes it. Keep fleet actions 12 months and security events 90 days (proposal).

---

## 18. Logical data model

Relations only. Collections, embedding and naming are your choice.

```text
Account 1---1 Profile
Account 1---* Session 1---* RefreshToken
Account 1---* Challenge (email verification / recovery)
Account 1---* Vehicle (owner)
Account 1---* Fleet (owner)
Fleet   1---* Membership *---1 Account
Fleet   1---* FleetVehicle 1---1 Vehicle   (a vehicle has at most one active link)
Membership 1---* Assignment *---1 FleetVehicle   (drivers)
Vehicle 1---* Scan, FaultRecord, MaintenanceRecord, Trip, OdometerReading, Alert
Vehicle 1---1 LatestSnapshot (telemetry and last location)
Fleet   1---* AuditEntry
Alert   1---* AlertState *---1 Account (read, acknowledged)
```

A driver is a membership with the role `driver`, not a separate entity. Roles and permission codes are constants in the code, not data.

| Entity | Key fields | Needed indexes |
|---|---|---|
| Account | `username`, `email`, `emailVerified`, `passwordHash`, `type`, `status`, `mustChangePassword`, `temporaryPasswordExpiresAt`, `managedByFleetId` | Unique `username`. Unique `email` (lower case) **where `emailVerified` is true** |
| Profile | `displayName`, `phone`, `consent[]` with versions and times | `accountId` |
| Session | `accountId`, `deviceName`, `remember`, `createdAt`, `lastActiveAt`, `expiresAt`, `revokedAt`, `revokeReason`, `generation` | `accountId + revokedAt`. Expiry index |
| RefreshToken | `sessionId`, `tokenHash`, `generation`, `replacedAt`, `firstUsedAt` | Unique `tokenHash`. Expiry index |
| Challenge | `id`, `accountId` or null (decoy), `purpose`, `codeHmac`, `attempts`, `sentAt`, `expiresAt`, `usedAt` | Expiry index. `accountId + purpose` |
| ResetToken | `tokenHash`, `accountId`, `expiresAt`, `usedAt` | Unique `tokenHash`. Expiry index |
| Fleet | §11.1 and `ownerAccountId` | `ownerAccountId` |
| Membership | `fleetId`, `accountId`, `role`, `permissions[]`, `allVehicles`, `vehicleIds[]`, `status` | Unique `fleetId + accountId`. `accountId + status` |
| Vehicle | Existing fields and `ownerAccountId` | `ownerAccountId`. Unique `ownerAccountId + vin` |
| FleetVehicle | `fleetId`, `vehicleId`, `plate`, `color`, `notes`, `operationalStatus`, `addedAt`, `removedAt` | Unique `vehicleId` **where `removedAt` is null**. `fleetId + removedAt` |
| Assignment | §11.6, `fleetId`, `createdBy`, `endedBy` | `memberId + endedAt + startsAt`. `vehicleId + endedAt`. `fleetId + startsAt` |
| OBD device | `adapterId`, `vehicleId`, `lastSeenAt` | Optional. Nothing sends it yet |
| Scan, FaultRecord | Existing | `vehicleId + startedAt` |
| MaintenanceRecord, plan | Existing, with an optional `cost` and `currency` | `vehicleId + date` |
| Trip | Existing, with `recordedByAccountId`, `driverMemberId` | Unique `vehicleId + tripId`. `vehicleId + startedAt`. `driverMemberId + startedAt` |
| LatestSnapshot | §15.4, with a time per field | Unique `vehicleId` |
| Alert | §14.1 | Unique `vehicleId + dedupeKey` **where `resolvedAt` is null**. `vehicleId + createdAt` |
| AlertState | `alertId`, `accountId`, `read`, `acknowledgedAt` | Unique `alertId + accountId` |
| AuditEntry | §17.3 | `fleetId + at`. Expiry index |
| IdempotencyKey | `accountId`, `route`, `key`, `bodyHmac`, `result` | Unique `accountId + route + key`. Expiry index |
| RateCounter | Key, count, window | Expiry index |

MongoDB removes documents from an expiry index with some delay. Always compare the time in the query as well.

Operations that must succeed or fail as a whole: creating a fleet, creating a member with assignments, changing a role, removing a vehicle, suspending with session revocation, resetting a password.

---

## 19. Security requirements

### 19.1 Main risks and required protection

| Risk | Required |
|---|---|
| Changing an id in a request | §10.7 on every route, `404` for foreign objects (§3.5) |
| Giving oneself more rights | §10.8. Role and status are never read from the body, except the target's role in FL10 and FL11 |
| Guessing passwords | Limits in §9.6, Argon2id, one error text |
| Guessing codes | 5 attempts, atomic counter, 5 minutes |
| Finding registered people | §7.5, dummy hash at login |
| Stolen refresh token | Rotation, reuse detection, hash only |
| Flooding someone's inbox | §7.3 |
| Leaks through logs | §19.3 |
| Cost attacks on AI or email | Limits per account and for the whole server |

### 19.2 Input

- Check the **type** first. `{"username": {"$ne": null}}` must be a `400`, not a database query. Every value that goes into a query must be text, number or boolean as declared.
- Allow only known fields. Never write the request body into a document as it is.
- Escape `search` before using it in a regular expression, and limit its length.
- Limit the body: 16 KB for account and fleet routes. The assistant and health routes have their own limits.
- HTTPS only. Answer plain HTTP with an error for API routes, not with a redirect, because the token would already have been sent.
- Browsers are not a client today. Allow no origins in CORS.

### 19.3 Logs and errors

Remove before logging: `Authorization`, every password field, `code`, `refreshToken`, `resetToken`, `accessToken`, `email`, `phone`, `location`, and the full VIN. Do this in the logger, not at each call.

### 19.4 Secrets

- All keys in the host's secret settings. Never in the repository or the app.
- Separate keys for token signing, the OTP HMAC and the idempotency HMAC.
- Support two signing keys at a time, so that a key can be replaced without signing everyone out.
- Different keys and a different database for testing and production.

### 19.5 Personal data

| Data | Keep |
|---|---|
| Pending account | 24 hours |
| Challenges, reset tokens | 24 hours after expiry |
| Ended sessions | 90 days |
| Last location | 30 days |
| Suspended member's history | As long as the fleet needs it. The vehicle's records do not belong to the driver |

When an account is deleted: remove the profile, sessions and own vehicles. In shared vehicle records, replace the person with "former member". See question Q5.

---

## 20. External services and configuration

Names are suggestions. **Values are never written here or in the repository.**

| Variable | Meaning |
|---|---|
| `ACCESS_TOKEN_KEY`, `ACCESS_TOKEN_KEY_PREVIOUS` | Signing keys, 256 bits or more |
| `ACCESS_TOKEN_TTL_SECONDS` | 900 |
| `OTP_HMAC_KEY` | Key for §7.1 |
| `IDEMPOTENCY_HMAC_KEY` | Key for §3.6 |
| `OTP_TTL_SECONDS`, `OTP_MAX_ATTEMPTS`, `OTP_RESEND_SECONDS` | 300, 5, 60 |
| `EMAIL_PROVIDER` | `brevo` or `resend` |
| `EMAIL_API_KEY`, `EMAIL_FALLBACK_API_KEY` | Provider keys, allowed to send only |
| `EMAIL_FROM` | Address on your verified domain |
| `EMAIL_DAILY_LIMIT` | Ceiling of §7.3 |
| `EMAIL_WEBHOOK_SECRET` | Checks bounce reports |
| `LIVE_WITHIN_SECONDS` | 90 (§15.2) |
| `TRUSTED_PROXY_HOPS` | For the real client IP |
| `ENFORCE_AUTH` | The switch of §24 |
| `GEMINI_API_KEY` | Existing |

| Service | Needed for | Who sets it up |
|---|---|---|
| Domain with DNS access | Email | Owner, paid yearly |
| Email provider | Codes | Owner, after approval |
| Render instance that does not sleep | Reliable login | Owner, paid |
| MongoDB that supports transactions | §18 | Owner |
| Shared store for limits | §3.10 | The database is enough at first |
| Firebase, Apple Developer Program | Push, later | Owner |

---

## 21. Expected operating costs

Prices from the providers' pages on 2026-12-17, in US dollars per month. They may change. Taxes are not included. It is not known which Render and database plans the server uses today.

| Item | Test phase | First real fleets | Growth |
|---|---|---|---|
| Server (Render) | Free | **$7** (0.5 CPU, 512 MB) | $25 (1 CPU, 2 GB) or more |
| Database (MongoDB Atlas) | Free, 512 MB | Flex, up to $30 | Dedicated, from about $57 |
| Email | Free | Free up to 300 a day | $9 (Brevo, 5,000) or $20 (Resend, 50,000) |
| Domain | — | Yearly fee, depends on the name | Same |
| Push (FCM) | Free | Free | Free |
| Apple Developer Program | — | $99 a **year** | Same |
| Gemini | Not estimated here. Fleet questions send more text than vehicle questions | | |

**The free Render plan is not suitable once sign-in is required.** Its documentation says not to use it for production:

- It sleeps after 15 minutes without traffic and takes about a minute to wake. The app waits 30 s. The first login of the day would fail.
- It may restart at any time. Limits kept in memory are lost, which helps someone who is guessing codes.
- It cannot send SMTP (§8.1).

Nothing paid may be activated without the owner's approval.

---

## 22. Performance and scalability

Expected load per fleet of 50 cars, each driving 8 hours a day:

| Traffic | Amount |
|---|---|
| Telemetry | About 96,000 requests a day. About 3 per second while all cars drive |
| Open dashboard | 4 requests a minute per viewer |
| Token refresh | 4 an hour per active user |

| Topic | Recommendation |
|---|---|
| Vehicle list | Keep one prepared status document per vehicle (faults, maintenance, score, snapshot). Update it when a scan, trip, plan or sample arrives. Do not join six collections on every poll |
| Overview | Cache 15 s per fleet and access scope. Two members with different vehicles must not share a cache entry |
| Permission check | Cache membership and assignments for a few seconds at most, and clear the cache on change |
| Telemetry | One write per sample. No heavy work in the request |
| Reports | Use daily totals per vehicle when a fleet passes about 100 cars |
| Targets | List and overview under 500 ms at 200 vehicles. Telemetry under 100 ms. Login under 1 s including the hash |
| Several server instances | Needs shared limits, shared cache and shared event delivery |
| Incremental sync | Later: `?since=` on the vehicle list. The app does not send it today |

---

## 23. Migration of today's vehicles

Vehicles stored today have no owner, and their VINs were visible to anyone through search. Knowing a VIN is therefore **weak proof**.

Rules:

1. Add `ownerAccountId` with the value null to every existing vehicle. **Assign nobody automatically**, not even by phone, device or last use.
2. An ownerless vehicle is invisible to signed-in accounts: not in search, `404` by id.
3. A signed-in account registers its car again with `POST vehicles/`, the normal "add vehicle" screen:

| Case | Answer |
|---|---|
| The caller already owns this VIN | `200` with the same vehicle |
| An ownerless vehicle has this VIN | Attach it to the caller and return the **same `_id`**. Its **old records stay hidden** until step 4. Write `vehicle.claimed` |
| Another account owns this VIN | Create a separate vehicle for the caller. Share nothing. Do not say that the VIN exists elsewhere |
| VIN unknown | New vehicle |

4. Old records (scans, trips, chats) are released only after you check a claim by hand: a photo of the registration document, or a fact that search never showed, such as the date and odometer of the last scan. Until then show "older records are being reviewed" or nothing.
5. Keep unclaimed vehicles 6 months, then delete them with their records.

Why the same `_id`: a phone that used the app before sign-in still holds data for that id. The app asks "is the data on this phone yours?" and moves it into the account. New uploads then reach the right vehicle.

Why VINs are unique **per owner** and not globally: a sold car gets a new owner, and nobody can block someone else's car by registering its VIN first.

`409` from `POST vehicles/` is then no longer needed for a duplicate VIN. The app shows the server's message if you still send it.

---

## 24. Order of work

`--dart-define=AUTH_REQUIRED=true` makes sign-in mandatory in the app. It comes **last**. Until then the app works without an account as today.

| Phase | Server work | App state | Done when |
|---|---|---|---|
| **0. Stop the leak** | For requests without a token, `GET vehicles/search/` answers only to a complete 17-character VIN. No partial or name search | Name search stops working without an account | Nobody can list vehicles. Records of a **known** id stay open until phase 2 |
| **1. Accounts** | Email provider and domain. AU1 to AU17. Sessions, limits, security log | Sign-in works. It is optional | Tests of §25.1 pass |
| **2. Ownership** | `ownerAccountId`, the shared guard, the table in §4.2, migration rules of §23 | Signed-in users see only their vehicles. Without a token: only ownerless vehicles | Two test accounts cannot reach each other on **any** route |
| **3. Fleets** | FL1 to FL20 and FL23, assignments, audit | Fleet screens fill up | Tests of §25.2 pass |
| **4. Remote data** | FL21, snapshot, server-side alerts | Dashboard and map become live | A driver's phone moves a car on the owner's map |
| **5. Assistant** | FL22 | Fleet questions work | Answers contain only reachable vehicles |
| **6. Require sign-in** | Release the app with `AUTH_REQUIRED=true`. When old versions are rare, set `ENFORCE_AUTH` and answer `401` to every request without a token | Sign-in is mandatory | No route except AU1 to AU7, AU10, AU14 to AU16 and the status page works without a token |
| **7. Later** | Push, SSE, route upload, account deletion | Needs app work | — |

Phase 2 must come before phase 3. A fleet on top of unowned vehicles would be open to everyone.

Older app versions cannot sign in. After phase 6 they stop syncing but keep working locally. Announce this.

While a phase is not finished, its routes must answer `404` **without** a code. The app then says "not available on the server yet". Never answer with made-up data.

---

## 25. Acceptance criteria

### 25.1 Accounts and sessions

- [ ] Every route in §9 returns the documented shape for success and for each listed code.
- [ ] No answer for an unknown user differs from a known one, in text, status or average time (login and recovery).
- [ ] A 6th attempt on a code fails even with the right code, also when 20 guesses arrive in parallel.
- [ ] A new code makes the previous one useless.
- [ ] A refresh whose answer was lost can be repeated after 35 s and after 2 hours without signing the user out.
- [ ] A retired refresh token used after its successor was used revokes that session and no other.
- [ ] A simulated `503` on refresh does not sign the app out.
- [ ] `WRONG_PASSWORD` is `422` and carries no `field`.
- [ ] A restricted session reaches only the routes in §5.5, including refresh.
- [ ] After suspension, the next request with a still valid access token fails.
- [ ] The log files of a full test run contain no password, code or token.

### 25.2 Fleets and isolation

- [ ] For **every** route with an id, an account of fleet B gets `404` for an id of fleet A. Run this as one automated test over the route list.
- [ ] The same test passes for ids inside bodies.
- [ ] A driver loses access at `endsAt` without any job running, and gains it at `startsAt`.
- [ ] A driver receives no `location`, `fuelPercent` or contact data without the permission.
- [ ] A manager cannot create a manager, edit an owner, grant a permission they lack, or change themselves.
- [ ] A manager can save a driver who already holds a permission the manager lacks.
- [ ] `allVehicles: true` for a driver is refused.
- [ ] A maintenance plan with `items: []` from a driver's phone does not erase the stored plan.
- [ ] Two identical `POST members` with the same key create one account.
- [ ] Repeating `DELETE` and `PUT` succeeds.
- [ ] Removing a vehicle or changing its driver deletes no record.
- [ ] The `state` filter returns the same vehicles that the app marks with that state.
- [ ] A fleet without data shows null, not 0, where §13.1 says so.
- [ ] Trips of an unknown driver appear for no driver.
- [ ] Each action of §17.1 writes one entry, and refused attempts appear as `denied`.

### 25.3 Definition of done

The status of this request becomes `READY_FOR_INTEGRATION` when a phase is deployed and its tests pass on the live server. It becomes `VERIFIED` only after the app was tested against it.

---

## 26. Known gaps in the app

Found while comparing this contract with the code on 2026-12-17. Line numbers may move. None of them can be solved by the server alone, but some need care there.

Gaps G1 to G8 and G12 were **fixed in the app on the same day** and are not listed: connected limit (§15.2), drivers with all vehicles, the offline limit while the app stays open, device names, test-server address of two clients, alerts of vehicles outside the loaded page (FL23), the `tripCompleted` type, reporting withdrawn location consent, and paging of assignments.

| # | Gap | Where | Effect | Server meanwhile |
|---|---|---|---|---|
| G9 | A signed-in managed user cannot confirm their email. Only registration and login lead to the code screen | `auth_api.dart` | They can never use "forgot password" | The owner resets access. See Q3 |
| G10 | No way to change a confirmed email, delete the account, leave a fleet, revoke a member, transfer or delete a fleet | `auth_api.dart`, `fleet_api.dart` | Apple and Google require account deletion inside the app (Appendix B) | See Q5, Q6 |
| G11 | Pending scans treat every `404` as "route not deployed" | `pending_submission_queue.dart:613` | After access ends, the phone tries again every 24 h forever | Accept late records (§10.10) |
| G13 | Member edits carry no version | `fleet_api.dart`, `updateMember` | Two editors: the last one wins | Audit shows both |
| G14 | No permission covers reading trips | `fleet.dart`, `FleetPermission` | §4.2 uses a substitute rule | See Q8 |

---

## 27. Risks

| Risk | Effect | Reduce it |
|---|---|---|
| One route without the guard | Another tenant's data leaks | Shared guard and the automatic test of §25.2 |
| Phase 2 breaks today's users | Vehicles disappear after sign-in | §23, announcement, a test with a copy of the real database |
| Wrong claim of an old vehicle | Someone sees another person's history | Old records hidden until checked by hand |
| Email limit reached | Nobody can register or recover | Ceiling, warning at 70%, fallback provider |
| Provider blocks the server's address | All codes stop without an error in the app | §8.3, alert on failed sends |
| Server asleep | Login times out | Paid instance before phase 6 |
| `401` or `403` sent by mistake on refresh | Every user is signed out at once | §5.4, test before each release |
| Permission rules differ between app and server | Buttons that fail, or wrong trust | §10.2 is generated from or tested against the enum |
| Location data misused | Harm to drivers, legal trouble | Consent, `routes.view`, no history |

---

## 28. Open questions

| # | Question | Suggested answer |
|---|---|---|
| Q1 | Do you own a domain for sending email? | **Answered 2026-12-17: no.** One must be bought before phase 1. A `.com` costs about $11 a year ¹ |
| Q2 | Which Render and database plans are in use, and may they be upgraded before phase 6? | $7 server plan at least |
| Q3 | How should a driver confirm an email added by the owner? | A one-time link in an invitation email, opened on a small server page with a confirm button. No app change needed |
| Q4 | May registration say that an email is already in use? | Yes, with limits. The app has the text for it. The stricter way is to answer as normal and email the real owner |
| Q5 | Account deletion: what happens to a fleet whose owner leaves, and how long is the waiting time? | Refuse while the fleet exists. 30 days. Needs `DELETE auth/me` and an app screen before store release |
| Q6 | Who may revoke a member for good, transfer a fleet or close it? | You, by hand, until the app has screens |
| Q7 | How many fleets per account? | One at first |
| Q8 | Is a `trips.view` permission wanted? | Yes, in a later app version |
| Q9 | Should dashboard totals cover all time or the last 30 days? | All time now. A period label needs an app change |
| Q10 | One currency per fleet? | Yes, set on the fleet. Needs a field in the app's form |
| Q11 | Should drivers see trips of other drivers on the same car? | No |
| Q12 | Who checks claims for old vehicles, and what proof is enough? | §23, step 4 |
| Q13 | Final text of the terms and privacy notice, and the rules on employee location in your country? | A lawyer. The app holds a draft, version `2026-12-17` |
| Q14 | Are 3 offline days right for drivers in areas without coverage? | 7 may be more practical |

---

## 29. Backend implementation status (2026-12-17)

Phases 0 to 6 are implemented on the branch `feature/auth-fleet`, following owner decisions F1 to F8 and the decision of the same day to make sign-in mandatory. Merged into `main` and live since 2026-12-17. App-facing details: `LOGIN_FRONTEND_GUIDE.md` and `AUTHENTICATION_AND_FLEET_FRONTEND_CHANGES.md`.

| Part | Status |
|---|---|
| Phase 0 | Done. `GET health/sync` and `GET health/vehicles/profiles` also listed everyone's data without a token. Both now need one |
| Phase 1, AU1 to AU17 | Done. Argon2id through `hash-wasm`. Email over HTTPS, see the first row of the next table. Code lifetime, attempts and resend time are fixed at 300 s, 5 and 60 s, not settings |
| Phase 2, §4.2, §23 | Done. `helpers/route-rules.ts` holds one rule per route. The server does not start if a route has none |
| Phase 3, FL1 to FL20, FL23 | Done. Needs MongoDB transactions (Atlas or another replica set) |
| Phase 4, FL21, §14, §15 | Done without push and SSE |
| Phase 5, FL22 | Done. 30 fleet questions per account and day (`ASSISTANT_FLEET_MESSAGES_PER_DAY`) |
| Phase 6 | **On by default**, also when `ENFORCE_AUTH` is missing. Only `0` or `false` switches it off. The framework's memory, metrics, heap and test pages need a token too |

Differences from this document:

| Section | Server |
|---|---|
| §8.3, Q1 (email) | **The owner will not buy a domain.** Codes are sent free of charge by a Google Apps Script in a Gmail account made for the app (`EMAIL_PROVIDER=google_script`, setup in `docs/email-sender/README.md`). Limit: 100 recipients a day. Brevo and Resend stay available, also as the second sender |
| §8.4 | Without a configured sender, register, resend, change address and forgot password answer `503 SERVICE_UNAVAILABLE` instead of success. `GET health/healthz` shows the state in `email` |
| §24 phase 6 | Switched on before old app versions are rare. They stop syncing on the day of deployment |
| §20 `LIVE_WITHIN_SECONDS` | 150, as §13 and §15 explain, not 90 |
| §18 `ownerAccountId` | Stored in the existing field `account` of the vehicle |
| §23 step 4 | Old records move to a quarantine key. `releaseQuarantine()` in `helpers/vehicle-claims.ts` returns them after a check by hand. It has no route |
| §23 step 5 | **Not built** (decision F8): unclaimed vehicles are never deleted automatically |
| §11.4 | "Due" means at most 500 km or 7 days left. "Critical" comes from the fault code table |
| §13.2 | `maintenanceCost` and `currency` are always `null`: no cost is stored (Q10) |
| §8.4 | Bounce reports are not received (`EMAIL_WEBHOOK_SECRET` is not used) |
| §3.5, trip routes | `404 VEHICLE_NOT_FOUND` replaces `403 NOT_OWNER` (decision F6) |

Not built: push, SSE, account deletion (Q5), the confirmation link for managed members (Q3), `trips.view` (Q8).

Tests: `tests/auth-fleet-integration.test.ts` and `tests/accounts-unit.test.ts`, with a throwaway MongoDB replica set, an in-memory mailbox and a scripted model. **No real email was sent and Gemini was not called.**

---

## Appendix A: error codes

**App** = the app has its own text for it. Others show a general message based on the status.

| Code | Status | App | Meaning |
|---|---|---|---|
| `INVALID_REQUEST` | 400, 422 | | Broken or wrong input |
| `REQUIRED` | 422 | Field | Field missing |
| `INVALID_USERNAME`, `INVALID_EMAIL`, `INVALID_PHONE` | 422 | Field | Wrong format |
| `CONSENT_REQUIRED` | 422 | | Terms not accepted, or unknown version |
| `USERNAME_TAKEN` | 409 | Yes | |
| `EMAIL_TAKEN` | 409 | Yes | Confirmed by another account |
| `WEAK_PASSWORD` | 422 | Yes | §6.4 |
| `PASSWORD_REUSED` | 422 | Yes | Same as the current one |
| `WRONG_PASSWORD` | 422 | Yes | Current password wrong |
| `INVALID_CREDENTIALS` | 401 | Yes | Login failed |
| `EMAIL_NOT_VERIFIED` | 403 | Opens the code screen | Challenge in `data` |
| `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED` | 403 | Yes, signs out | |
| `PASSWORD_CHANGE_REQUIRED` | 403 | Opens the password screen | Never on refresh |
| `UNAUTHENTICATED` | 401 | | Access token missing or expired |
| `SESSION_REVOKED` | 401, 403 | Yes, signs out | |
| `TOKEN_REUSED` | 401 | Yes, on refresh | |
| `REFRESH_INVALID`, `REFRESH_EXPIRED` | 401 | "Session ended" | |
| `OTP_INVALID` | 422 | Yes | `data.attemptsLeft` |
| `OTP_EXPIRED` | 422 | Yes | |
| `OTP_LOCKED` | 422 | Yes | |
| `OTP_COOLDOWN` | 429 | By status | `Retry-After` |
| `CHALLENGE_NOT_FOUND` | 404 | Yes, as expired | |
| `RESET_TOKEN_INVALID` | 422 | Yes | |
| `FORBIDDEN` | 403 | By status | Permission missing |
| `PERMISSION_EXCEEDS_OWN` | 403 | Yes | |
| `INVALID_PERMISSIONS` | 422 | | Outside the role's ceiling, or unknown |
| `DRIVER_NEEDS_VEHICLES` | 422 | | `allVehicles` for a driver |
| `FLEET_NOT_FOUND`, `MEMBER_NOT_FOUND`, `ASSIGNMENT_NOT_FOUND`, `SESSION_NOT_FOUND`, `ALERT_NOT_FOUND`, `NOT_FOUND` | 404 | "No longer exists" on fleet screens | |
| `VEHICLE_NOT_FOUND` | 404 | Yes | Also for foreign vehicles |
| `VEHICLE_NOT_OWNED` | 403 | Yes | Visible, owned by someone else |
| `VEHICLE_IN_OTHER_FLEET` | 409 | Yes | |
| `ASSIGNMENT_OVERLAP` | 409 | Yes | |
| `MEMBER_NOT_DRIVER` | 422 | | |
| `MEMBER_STATE_CONFLICT` | 409 | | |
| `VERSION_CONFLICT` | 409 | Yes | |
| `FLEET_LIMIT_REACHED` | 409 | | |
| `INVALID_SAMPLE` | 422 | Silent | Telemetry |
| `IDEMPOTENCY_KEY_REUSED` | 409 | | |
| `PAYLOAD_TOO_LARGE` | 413 | | |
| `RATE_LIMITED` | 429 | By status | `Retry-After` |
| `INTERNAL_ERROR`, `SERVICE_UNAVAILABLE` | 500, 503 | By status | |

The app also has the internal code `HTTPS_REQUIRED`. The server never sends it.

---

## Appendix B: sources checked

All opened on 2026-12-17.

| Fact | Source |
|---|---|
| Resend plans: free 3,000 a month, 100 a day. $20 for 50,000 | https://resend.com/pricing |
| Resend limits, bounce and spam thresholds | https://resend.com/docs/knowledge-base/account-quotas-and-limits |
| Resend domain requirement and DNS records | https://resend.com/docs/add-a-domain |
| Resend send API, `Idempotency-Key` kept 24 h | https://resend.com/docs/api-reference/emails/send-email |
| Brevo plans: free up to 300 a day after approval, Starter $9 from 5,000 | https://www.brevo.com/pricing/ and https://www.brevo.com/facts/ |
| Brevo free plan covers SMTP, no card | https://www.brevo.com/free-smtp-server/ |
| Brevo send API and its rate limits | https://developers.brevo.com/reference/sendtransacemail and https://developers.brevo.com/docs/api-limits |
| Brevo domain authentication ¹ | https://help.brevo.com/hc/en-us/articles/12163873383186 |
| Brevo blocking of unknown IP addresses ¹ | https://help.brevo.com/hc/en-us/articles/5740111683858 |
| Mailjet plans: free 6,000 a month, 200 a day. $8.10 for 8,000, billed yearly | https://www.mailjet.com/pricing/ |
| Mailjet domain verification | https://dev.mailjet.com/docs/email-api/getting-started/verify-your-domain |
| MailerSend plans: free 500 a month, card asked for. Hobby $5.60 to $7 | https://www.mailersend.com/pricing |
| MailerSend free limits: 100 emails and 100 API requests a day, approval | https://www.mailersend.com/help/plans-features-and-limits |
| Amazon SES: $0.10 per 1,000, credits for new customers | https://aws.amazon.com/ses/pricing/ |
| Amazon SES sandbox: 200 a day to verified addresses, production request | https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html |
| Gmail: 500 a day | https://support.google.com/mail/answer/22839 |
| Gmail's rules for senders | https://support.google.com/a/answer/81126 |
| Render free plan: sleep, restart, blocked SMTP ports, not for production | https://render.com/docs/free |
| Render prices | https://render.com/pricing |
| Render outbound addresses are shared | https://render.com/docs/outbound-ip-addresses |
| MongoDB Atlas plans | https://www.mongodb.com/pricing |
| FCM is free of charge | https://firebase.google.com/pricing |
| Apple Developer Program $99 a year | https://developer.apple.com/programs/whats-included/ |
| Apple: account deletion inside the app, guideline 5.1.1(v) | https://developer.apple.com/app-store/review/guidelines/ |
| Google Play: account deletion in the app and on the web | https://support.google.com/googleplay/android-developer/answer/13327111 |
| Argon2id and bcrypt minimums | https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html |
| Password recovery practice | https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html |

¹ The help page refuses automated reading. The fact comes from a search summary of that page. Open it once by hand before you rely on it.

**Could not verify:** the price of Brevo at 50,000 emails a month, whether Brevo's free plan adds its logo to transactional emails, the paid MailerSend prices above Hobby in US dollars, and independent deliverability figures for any provider.
