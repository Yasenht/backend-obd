# Mandatory Sign-in — Guide for Building the Interface

**For:** the mobile app team. **Decision of 2026-12-17:** nobody uses the app without an account.

Use this file to build or check the screens. All answers below were recorded from the server on a test machine; tokens are shortened. Full rules are in `AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md` (§5 to §9). Changes for other screens are in `AUTHENTICATION_AND_FLEET_FRONTEND_CHANGES.md`.

> **Live since 2026-12-17** on `https://backend-obd.onrender.com/api`. **App versions without sign-in can no longer sync.** They keep working with the data on the phone.
>
> Codes arrive only once the email sender is set up. Check `GET health/healthz`: while `email` is `not_configured`, registration answers `503`. If `email` is missing, the server still runs the version that answers success without sending.

## 1. What to do

| # | Task |
|---|---|
| 1 | Build the app with `--dart-define=AUTH_REQUIRED=true` |
| 2 | Show the sign-in screen when there is no saved session. Remove "continue without an account" |
| 3 | Send `Authorization: Bearer <accessToken>` with every request except those marked "no token" below |
| 4 | On `401 UNAUTHENTICATED`: refresh once, repeat once. If the refresh answers `401` or `403`, open the sign-in screen |
| 5 | Wake the server first (section 2) |
| 6 | Keep data recorded before sign-in, and upload it after the car is added to the account (section 6) |

These work without a token: the `auth/` requests marked below, `GET /api/`, `GET health/healthz`, `GET health/version`, `GET analyze/dtc/healthy`, and signed image addresses. **Everything else answers `401`.**

## 2. Starting the app

```text
App opens
 ├─ no saved session ───────────────► Sign in
 └─ saved session ──► refresh
      ├─ 200, mustChangePassword ───► New password (required)
      ├─ 200 ───────────────────────► Home
      ├─ 401 or 403 ────────────────► Sign in, with the reason
      └─ no network, timeout, 5xx ──► Home, offline. Try again later
```

**The server may be asleep.** A free server sleeps after 15 minutes without traffic and needs about a minute to wake. When the sign-in screen opens, send `GET /api/health/healthz` with a timeout of **90 seconds**. If it takes longer than 3 seconds, show "جارٍ الاتصال بالخادم…". Do not show an error before the 90 seconds are over.

## 3. Screens

### 3.1 Sign in

| Element | Detail |
|---|---|
| Username | Keyboard without auto-correct and capitals. Sign-in is by **username, not email** |
| Password | Button to show or hide it |
| "Keep me signed in" | Sent as `remember` |
| Links | "Create account", "Forgot password?" |

`POST auth/login` (no token)

```json
{ "username": "sara.ali", "password": "…", "remember": true, "deviceName": "Pixel 9" }
```
```json
{ "status": true, "data": {
  "accessToken": "eyJ…", "accessExpiresIn": 900, "refreshToken": "-R4M…",
  "account": {
    "id": "6b2407c43754cc84e328482b", "username": "sara.ali",
    "accountType": "personal", "status": "active", "displayName": null,
    "email": "sara@example.com", "emailVerified": true, "phone": "+218910000000",
    "mustChangePassword": false, "canCreateFleet": true, "memberships": [] } } }
```

| Answer | Interface |
|---|---|
| `200`, `mustChangePassword: true` | Open 3.6. Nothing else works until then |
| `401 INVALID_CREDENTIALS` | One message under the form. Never say which of the two is wrong |
| `403 EMAIL_NOT_VERIFIED` | Open 3.3 with the `challengeId` in `data` |
| `403 ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED` | Message. No retry button |
| `429 RATE_LIMITED` | Disable the button for `Retry-After` seconds and show the time |

### 3.2 Create account

| Field | Rule |
|---|---|
| Username | 3 to 30 characters: `a-z`, `0-9`, `.`, `_`. Begins with a letter. Lower case |
| Email | Must be real: the code goes there |
| Phone | International form, for example `+218910000000` |
| Password | 10 to 128 characters, at least 5 different, without the username, not a common word. **No rule about symbols or capitals** |
| Terms and privacy | A box the person ticks. Not ticked in advance. Links to both texts |

While typing, 500 ms after the last key: `GET auth/username-availability?username=sara.ali` (no token) → `{ "available": true }`.

`POST auth/register` (no token)

```json
{ "username": "sara.ali", "email": "sara@example.com", "phone": "+218910000000",
  "password": "…",
  "consent": { "termsVersion": "2026-12-17", "privacyVersion": "2026-12-17",
               "acceptedAt": "2026-12-17T10:15:00.000Z" } }
```
```json
{ "status": true, "data": { "challengeId": "chl_1a60…", "maskedEmail": "s•••@example.com",
  "expiresIn": 300, "resendIn": 60 } }
```

`201` → open 3.3. Wrong fields arrive **together**; show each message at its field:

```json
{ "status": false, "messages": [
  { "code": "INVALID_USERNAME", "message": "اسم المستخدم غير صالح.", "field": "username" },
  { "code": "WEAK_PASSWORD", "message": "كلمة المرور ضعيفة.", "field": "password" } ],
  "requestId": "93e7…" }
```

`409`: `USERNAME_TAKEN` (field `username`) or `EMAIL_TAKEN` (field `email`).

### 3.3 Enter the code

Six boxes or one field, digits only, left to right also in Arabic. Offer the code from the keyboard (`AutofillHints.oneTimeCode`).

| Element | Detail |
|---|---|
| Text | "أرسلنا رمزاً إلى s•••@example.com" |
| Timer | Counts down `expiresIn` (5 minutes) |
| "Send again" | Enabled after `resendIn` (60 seconds) |
| "Wrong address?" | Opens a field for another email |
| Hint | "لم يصل الرمز؟ افحص مجلد البريد غير المرغوب." Codes come from a free sender, so spam is possible |

| Request (no token) | Body | Success |
|---|---|---|
| `POST auth/email/verify` | `{challengeId, code}` | `200`, `data: null`. The person is **not** signed in yet: sign in with the password just typed, or open 3.1 |
| `POST auth/otp/resend` | `{challengeId}` | New times |
| `POST auth/email/change` | `{challengeId, email}` | A **new** `challengeId` and new times. The old code stops working. At most 3 changes |

| Error | Interface |
|---|---|
| `422 OTP_INVALID` | "الرمز غير صحيح" and the remaining tries from `data.attemptsLeft` |
| `422 OTP_EXPIRED`, `OTP_LOCKED` | Offer "Send again" |
| `429 OTP_COOLDOWN` | Wait `Retry-After` seconds |
| `404 CHALLENGE_NOT_FOUND` | Start again |

An account that is not confirmed within 24 hours is deleted. The person registers again.

`503 SERVICE_UNAVAILABLE` from register, resend, change address or forgot password: no email can be sent at the moment. Show: "تعذّر إرسال الرمز الآن. حاول لاحقاً." Do not open the code screen.

The sender also has a **daily limit**. The server still answers success when that is reached or when a single message fails. After two codes did not arrive, show: "إن لم يصل الرمز، حاول مجدداً غداً."

### 3.4 Forgot password

One field: username or email. `POST auth/password/forgot` (no token) with `{ "identifier": "sara.ali" }`.

The answer is **always** `200`, also for unknown people, and `maskedEmail` is always `null`. Show: "إن كان الحساب موجوداً، أرسلنا رمزاً إلى بريده." Never say whether the account exists.

### 3.5 Recovery code and new password

1. `POST auth/password/verify` (no token) with `{challengeId, code}` → `{ "resetToken": "ZZwy…" }`. Valid for 10 minutes. Keep it in memory only. Errors as in 3.3.
2. `POST auth/password/reset` (no token) with `{resetToken, newPassword}` → `200`.

Then open 3.1. **All devices are signed out**, this one too. `422 RESET_TOKEN_INVALID`: start again. `422 WEAK_PASSWORD`, `PASSWORD_REUSED`: message at the field.

### 3.6 New password (required)

For people whose account was created by a fleet owner. They receive a username and a temporary password from the owner, not by email.

`POST auth/password/change` with `{currentPassword, newPassword}`. The answer holds a **new pair of tokens**: replace the old one. No back button; only "Sign out". `422 WRONG_PASSWORD` has no `field`: show it at the current password.

Any other request meanwhile answers `403 PASSWORD_CHANGE_REQUIRED` → open this screen.

### 3.7 Account

| Part | Request |
|---|---|
| Name and phone | `PATCH auth/me`. Username and email cannot be changed |
| Change password | As in 3.6. Other devices are signed out |
| Devices | `GET auth/sessions`; end one with `DELETE auth/sessions/{id}`. Mark the one with `current: true` |
| Sign out | `POST auth/logout` with `{refreshToken}`. Delete the tokens on the phone even when the request fails |
| Sign out everywhere | `POST auth/logout-all` |

```json
{ "status": true, "data": { "results": [ {
  "id": "6b2407c43754cc84e3284830", "current": true, "deviceName": "Pixel 9",
  "createdAt": "2026-12-17T16:03:16.648Z", "lastActiveAt": "2026-12-17T16:03:16.664Z" } ],
  "totalCount": 1 } }
```

## 4. Tokens

- Store both in the secure storage of the phone (Keychain, Keystore), never in plain preferences or logs.
- `POST auth/refresh` (no token) with `{refreshToken}` returns **new** access and refresh tokens and the account. Save both before using them. The old refresh token is used up.
- Run **one** refresh at a time. Other requests wait for it.
- Refresh about 45 seconds before `accessExpiresIn` (900 seconds) is over.
- Signed out: send **no** `Authorization` header. An old token answers `401`.

| Refresh answers | Interface |
|---|---|
| `SESSION_REVOKED`, `TOKEN_REUSED` | "This device was signed out." → 3.1 |
| `REFRESH_EXPIRED`, `REFRESH_INVALID` | "Your session has ended." → 3.1 |
| `ACCOUNT_SUSPENDED`, `ACCOUNT_DISABLED` | Reason → 3.1 |
| `429`, `5xx`, timeout, no network | **Stay signed in.** Try again later |

## 5. Every screen

- Show `messages[].message`: it is Arabic and written for people. Decide by `code`, never by the text.
- Four states for each form: ready, sending (button disabled, spinner), error, success.
- Right-to-left layout. Username, email, phone and code stay left-to-right.
- Keep what was typed after an error, except passwords.
- Show `requestId` only in an error-details view, for support.

## 6. People who already use the app

Their cars were stored without an account. After the first sign-in the list on the server is empty.

1. Ask once: "هل بيانات هذا الهاتف لك؟"
2. If yes, send `POST vehicles/` with the token for each car on the phone. The server returns the **same `_id`** and attaches the car to the account.
3. Then upload what is waiting on the phone.
4. Records that were already **on the server** stay hidden until the backend team has checked the claim. Suggested text: "سجلاتك الأقدم قيد المراجعة."

Do not delete anything on the phone in step 2 or 4.

## 7. Not available

| Subject | Meanwhile |
|---|---|
| Sign in with Google or Apple | Username and password only |
| Deleting the account in the app | Not built. **Apple and Google require it** before the app is published. A decision is open |
| Changing a confirmed email | Not possible |

## 8. Checklist

1. Fresh install → sign-in screen, no way around it.
2. Register → code → signed in.
3. Wrong code five times → locked, "Send again" works.
4. Wrong password → one neutral message.
5. Airplane mode with a saved session → app opens offline, nobody is signed out.
6. Access token expired → one refresh, the request succeeds, the person notices nothing.
7. Password reset on phone A → phone B returns to the sign-in screen.
8. Member created by a fleet owner → required to choose a password first.
9. Server asleep → "connecting" text, then sign-in works.
10. Old car on the phone → same `_id` after sign-in, waiting trips are uploaded.
