# AI Vehicle Assistant — Implementation

Application-side implementation of `AI_VEHICLE_ASSISTANT_REQUIREMENTS.md`. The Backend contract the app expects is in `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md`. Requirement status is tracked in `IMPLEMENTATION_PROGRESS.md` (Part 2).

> **Status (2026-12-03):** the app side (Parts 1, §1–§21) is implemented and tested against a **simulated** Backend (`MockClient` in tests). The Backend side (Part 2, §22–§30, this repository) now implements A1–A15 and is tested against a real MongoDB with a scripted model. The two have **not** been run together yet, and no real Gemini call has been made; those are the remaining integration steps (§30).

---

## 1. Analysis of existing functionality

Analysed before any change (file references are to `lib/`).

| Area | What exists | How the assistant uses it |
|---|---|---|
| Vehicle management | `VehicleDetailsRecord` (`models.dart`: id, name, VIN, make, model, year), registration/search via `HttpVehicleManagementApi`; the active vehicle lives in `AppController.vehicleDetails`; the Backend health identity is `vehicle:<serverId>` (`AppController.healthVehicleId`). `_onActiveVehicleChanged()` resets per-vehicle state. | The assistant is keyed by the same `vehicle:<serverId>` identity. Vehicle switching is driven from `_onActiveVehicleChanged()`. |
| Vehicle diagnostics | `DiagnosticScanService` + `AppController.runComprehensiveScan()` → `ComprehensiveScanResult` (DTCs by state, ECUs, freeze frames, readiness); local sessions `DiagnosticScanSession` in `LocalHealthRecordRepository`; remote sessions via `RemoteHealthRecordRepository` (H1/H2) and `DiagnosticRecordDetailsScreen`. | Sessions are attached by id; session evidence opens the existing details screen. No new scan path. |
| DTC analysis | `DtcAnalysisService` (`POST /api/analyze/dtc`) → `DtcAnalysisResult` / `DtcFault`; `FaultDetailsScreen(code)`; DTC history `DtcRecord` (first/last seen, occurrences, returned after clear). | DTC attachments carry the code, state and record id; the "Ask AI Assistant" action lives on `FaultDetailsScreen`. The existing explanation service is not duplicated. |
| AI integration | All AI runs on the Backend (Gemini). Clients: `ObdAnalysisApi`, `DtcAnalysisService`, `HealthBackendApi` (multi-session analysis N1–N3, health score N4–N6); `RecordAiAnalysisService` boundary (unavailable). No Gemini key or SDK in the app. | The assistant is a new section of `HealthBackendApi` (same request core, retries, idempotency, error kinds). |
| Historical analysis | `HealthAnalysisEngine` (local, rule-based `VehicleHealthAssessment`), `MultiSessionAggregator` + `AiAnalysisScreen` (Backend multi-session analysis, cached per vehicle). | Previous analyses (`multiAnalysisHistory`) can be attached by `analysisId`; correlation itself stays on the Backend. |
| Vehicle health history | `healthScans`, `healthDtcRecords`, `healthReadings`, `healthMaintenance`, `healthAssessment` on `AppController`. | Source of attachments and of local suggested questions. |
| Maintenance | `MaintenanceCenterController` (plan items, `statuses`, `dueSoon`, odometer), `MaintenanceRecord` history, `MaintenanceCenterScreen`. | Maintenance records/items attached by id; overdue/upcoming items drive local suggestions; never modified by the assistant. |
| Live sensor data | `AppController.liveValues` (`LiveValue`: value, timestamp, min/max/avg since session start, source, unit), `liveStaleAfter` (12 s), `liveRecordings` (summaries with start/end), `OperatingConditionClassifier`. | Live snapshots are built from these existing values — no new OBD command, no second poller. |
| Health baseline | `BaselineController` (completeness, preliminary comparison, remote `BaselineComparison` with `deviations`), `BaselineScreen`. | Baseline report and deviations are attachable; deviations drive local suggestions. |
| Health score | `RemoteHealthScore` (N5), local `VehicleHealthAssessment.overallScore`. | Shown on the assistant home; low score drives suggestions. |
| Backend integration | `HealthBackendApi`: envelope `{status:true,data}`, `HealthApiException` kinds (`endpointUnavailable` for 404/405/501), retries 1 s/2 s for retry-safe requests, `Idempotency-Key`, in-flight de-duplication, `vehicle:` path guard, optional bearer token. No auth flow exists today (`BACKEND_API_REQUIREMENTS.md` §2.5). No streaming client exists. | Extended, not duplicated: new methods + one SSE reader on the same client. |
| UI and navigation | `MainShell` (5 tabs), `ToolsHub` grid on the home screen, `openNotificationLink()` (fault/maintenance/baseline/device/session/sensor/health score), shared widgets `DiagCard`, `DiagNotice`, `DiagTag`, `DiagInfoRow`, `EmptyState`, `ErrorBanner`, `SectionHeader`, `DtcCodeBadge`, `SensorSparkline`, `MotionEntrance`, `Palette`/`AppColors`. Arabic RTL; locale fixed to `ar` with `en` in `supportedLocales`; bilingual text is chosen with `Localizations.localeOf(context).languageCode` (as in `vehicle_diagnostic_history_screen.dart`). | Reused for every assistant screen; navigation targets reuse `openNotificationLink()`; strings follow the existing per-locale pattern. |
| Reports | `DiagnosticReportService`, `AppController.generateSectionReport()`, `Printing.sharePdf`. | "Share response" builds a PDF through the existing report service. |
| Feedback | None exists. | A new feedback call is added to the same API client (no parallel service). |
| Firmware | Not involved. | Not modified. |

Not present in the project (so built new, once): conversation models, an SSE reader, a Markdown renderer, a feedback call.

## 2. Implementation plan

1. **Models** — `lib/models/ai_assistant.dart` as a `part` of `models/backend_analysis.dart`, so it reuses the existing tolerant parsers (`_pick`, `_str`, `_date`, …) instead of copying them. Conversation, message, evidence, action (allowlisted enum), suggestion, feedback, request status, live snapshot, attachment and request models.
2. **API** — new section in `HealthBackendApi` under `health/vehicles/{vehicleId}/assistant/…` (vehicle-scoped like every other health route): conversations CRUD, messages (JSON + SSE stream with JSON fallback), regenerate, feedback, suggestions, request status and cancel. HTTPS enforced.
3. **Controller** — `lib/services/vehicle_assistant_controller.dart` (`ChangeNotifier`, same pattern as `MaintenanceCenterController`/`TripLogController`/`BaselineController`), owned by `AppController` and switched from `_onActiveVehicleChanged()`. Per-vehicle generation token so late responses never land in another vehicle's conversation.
4. **Context** — `lib/services/assistant_context_builder.dart`: pure functions that turn existing records into references (ids) plus compact inline summaries for local-only data, and build live snapshots from `liveValues` / `liveRecordings`.
5. **UI** — `lib/screens/vehicle_assistant_screen.dart` (home + conversation), `lib/widgets/assistant_markdown.dart`, `lib/widgets/assistant_components.dart`; reuse the shared widgets listed above.
6. **Entry points** — `ToolsHub`, fault details, faults list, scanner results, session details, live data, maintenance center, baseline, health score, notifications, trips, multi-session analysis, reports centre.
7. **Tests** — model/contract tests with `MockClient`, controller tests (isolation, streaming, cancellation, fallback, retry, feedback), widget tests (RTL Arabic, English, Markdown tables, states), full regression run.
8. **Docs** — `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md`, this file, `CHANGELOG.md`, `TEST_REPORT.md`, `IMPLEMENTATION_PROGRESS.md`.

## 3. Feature architecture

```
Screens (entry points) ──AskAssistantButton / openVehicleAssistant()──┐
                                                                     ▼
VehicleAssistantScreen (home) ─▶ AssistantConversationScreen ─▶ assistant_components / assistant_markdown
          │                                   │
          ▼                                   ▼
AppController ──owns──▶ VehicleAssistantController ──▶ HealthBackendApi (assistant section: JSON + SSE)
     │  extension AppControllerAssistant                 │
     └──▶ AssistantContextBuilder (records → attachments, live snapshots, local suggestions)
                                                         ▼
                                           Backend (AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md) → Gemini
```

- **One assistant per registered vehicle.** `AppController._onActiveVehicleChanged()` calls `assistant.setVehicle('vehicle:<serverId>')`. Changing vehicle clears every conversation, message, attachment, suggestion and in-flight request of the previous vehicle.
- **No AI in the app.** The app never calls Gemini and holds no AI key. Every answer, source, action and server suggestion comes from the Backend.
- **No new sensor collection.** Live snapshots are built from the values the existing live data service has already read (`AppController.liveValues`).

## 4. Implementation overview

| Layer | What was built |
|---|---|
| Models | `lib/models/ai_assistant.dart` (a `part` of `backend_analysis.dart`): conversations, messages, 8 information kinds, sources, the 14 allowlisted action types, DTC/sensor/maintenance cards, charts, health summary, suggestions, feedback, request status, SSE events, live snapshot, attachments and the message request with its local validation (vehicle, length, language, ≤20 attachments). |
| API | `HealthBackendApi` gained the assistant section: A1–A14 (see the Backend document), an SSE reader with JSON fallback, cancellation via `http.AbortableRequest`, HTTPS enforcement, response validation (`CONTEXT_MISMATCH`), text sanitising. |
| State | `VehicleAssistantController` handles conversations (list/search/rename/delete/open/older pages), sending (create the conversation, then stream with progressive text), recovery (re-send JSON with the same `requestId`, then poll request status), 202 polling, cancellation, retry, regenerate (the previous answer is restored on failure), feedback (optimistic, reverted on failure), suggestions (server first, local fallback), and a per-vehicle "epoch" so late events are dropped. |
| Context | `AssistantContextBuilder` + `AppControllerAssistant` extension: attachments for scan sessions, DTCs, freeze frames, current diagnostic report, sensor history, live snapshots (instant or session summary), recordings, maintenance records and plan items, baseline, health score, previous AI analyses, trips and notifications. Each carries its sync status; local-only data also carries a compact summary. Local suggested questions are derived from the vehicle's real state. |
| UI | Assistant home (vehicle summary with image, score, faults, OBD status, live availability, last scan, suggestions, new conversation, previous conversations with search, rename and delete). Conversation screen (Markdown answers, classified sections, cards, charts, evidence, actions, follow-ups, limitations, meta chips, copy, share as PDF, regenerate, feedback, streaming indicator, stop, retry, attachments with an attach sheet, every UI state from §13.5). |
| Entry points | 16 places in existing screens (§9). |

## 5. Reused existing services

| Service | How it is reused |
|---|---|
| `HealthBackendApi` | Extended rather than duplicated. It keeps the same `_send` core (envelope, error kinds, retries, `Retry-After`, `Idempotency-Key`, in-flight de-duplication), the `vehicle:` path guard and the bearer token. |
| `HealthApiConfig` / bearer token | The same authentication mechanism (no new one). |
| Live data service in `AppController` | `liveValues`, `liveStaleAfter`, `liveSessionStartedAt` and `liveRecordings` are reused for snapshots. No OBD command is sent (test: "a live snapshot never sends an OBD command"). |
| `OperatingConditionClassifier` | Classifies the operating condition of a snapshot. |
| `DtcAnalysisService` result (`dtcAnalysis.faultForCode`) | Supplies DTC descriptions for attachments. |
| `BaselineController` | Remote comparison, completeness and preliminary items feed the baseline attachment and suggestions. |
| `MaintenanceCenterController` | Due statuses feed attachments and suggestions. |
| `TripLogController`, `NotificationCenter`, `PendingSubmissionQueue` | Trips, notifications and outbox state (used for the "upload pending" sync status). |
| `RemoteHealthRecordRepository` | Opens referenced scan sessions (`DiagnosticRecordDetailsScreen`). |
| `DiagnosticReportService` / `AppController.generateSectionReport` | "Share" exports an answer as PDF through the existing report pipeline (Arabic shaping included). |
| Multi-session analysis (`multiAnalysisHistory`) | Previous AI analyses are attachable by `analysisId`. |

## 6. Reused existing functions

`openNotificationLink()` (navigation for baseline, maintenance and health score), `buildNotificationsScreen()`, `AppController.diagnoseBlockReason` (the safety guard for "start scan"), `AppController.dtcEntries()`, `HealthSensorKeys.label()`, `formatRecordTime()`, `formatDiagNumber()`, the parsers in `backend_analysis.dart` (`_pick`, `_str`, `_date`, `_finite`, `_unit`, `_score`, `_texts`, `_objects`, `_matchEnum`). Two small extensions made reuse possible: `AppScope.maybeOf()`, and `isScanConfirmedOnServer()` for the sync status.

## 7. Reused existing UI components

`DiagCard`, `DiagNotice`, `DiagTag`, `DiagInfoRow`, `EmptyState`, `ErrorBanner`, `DtcCodeBadge`, `SensorSparkline`, `MotionEntrance`, `MotionSkeleton`, `Palette`/`AppColors`, `kScreenPadding`/`kRadius`, the `ToolsHub` grid, and `VehicleImageCard`. The image card was previously private (`_VehicleImageCard` in `home_screen.dart`). It was made public with an optional `height` (default 180, so the home screen is unchanged) so the assistant header can reuse it instead of a copy. The existing pattern of choosing text by `Localizations.localeOf(context).languageCode` is used for all assistant strings (`AssistantStrings`).

## 8. Newly created files

| File | Purpose |
|---|---|
| `lib/models/ai_assistant.dart` | Assistant models and parsers (part of `backend_analysis.dart`) |
| `lib/services/vehicle_assistant_controller.dart` | Assistant state, streaming, recovery, isolation |
| `lib/services/assistant_context_builder.dart` | Records → attachments, live snapshots, local suggestions |
| `lib/controllers/app_controller_assistant.dart` | Read-only extension that connects the assistant to `AppController` data |
| `lib/screens/vehicle_assistant_screen.dart` | Assistant home, conversation screen, `AskAssistantButton`, `openVehicleAssistant()`, attach sheet, feedback sheet, PDF share |
| `lib/screens/assistant_navigation.dart` | Action allowlist checks, evidence opening, sensor chart sheet |
| `lib/widgets/assistant_components.dart` | `AssistantStrings` (ar/en), section, evidence, DTC, sensor, maintenance, chart, summary and meta components |
| `lib/widgets/assistant_markdown.dart` | Lightweight Markdown renderer (no new dependency), bidi handling, `assistantPlainText()` |
| `test/ai_assistant_api_test.dart` | API contract tests (19) |
| `test/vehicle_assistant_controller_test.dart` | Controller tests (18) |
| `test/assistant_context_builder_test.dart` | Context and Markdown tests (15) |
| `test/vehicle_assistant_screen_test.dart` | Widget and validation tests (10) |
| `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md`, this file | Documentation |

## 9. Modified files (assistant changes only)

Some of these files also carry earlier, uncommitted firmware/protocol work. Only the assistant changes are listed. No existing function, screen or service was removed.

| File | Change |
|---|---|
| `lib/models/backend_analysis.dart` | `part 'ai_assistant.dart';` |
| `lib/services/health_backend_api.dart` | Assistant section (A1–A14), SSE reader, two timeout parameters (`assistantFirstByteTimeout` 30 s, `assistantIdleTimeout` 45 s), public `sanitizeUserText()` |
| `lib/controllers/app_controller.dart` | Optional `healthBackendApi` constructor parameter (for tests; the default is unchanged), the `assistant` controller, `assistant.setVehicle()` in `_onActiveVehicleChanged()`, `assistant.dispose()`, `isScanConfirmedOnServer()` |
| `lib/controllers/app_scope.dart` | `AppScope.maybeOf()` |
| `lib/screens/home_screen.dart` | `_VehicleImageCard` → public `VehicleImageCard` with optional `height` |
| `lib/screens/home_widgets/vehicle_overview.dart` | "AI Vehicle Assistant" tool; maintenance and notification assistant hooks |
| `lib/screens/fault_details_screen.dart` | "Ask AI Assistant" (DTC plus its freeze frames) |
| `lib/screens/faults_screen.dart` | Ask about current faults; ask about freeze frames |
| `lib/screens/diagnostic_scanner_screen.dart` | Ask about this scan result |
| `lib/screens/vehicle_diagnostic_history_screen.dart` | Ask about history (latest 5 sessions); ask about one session |
| `lib/screens/live_data_screen.dart` | Ask with the current snapshot; per-sensor ask in the sensor sheet |
| `lib/screens/maintenance_center_screen.dart` | Optional `onAskAssistant` callback (app bar + per-item menu) |
| `lib/screens/baseline_screen.dart` | Ask about deviations |
| `lib/screens/health_screen.dart` | Ask about the health score |
| `lib/screens/notifications_screen.dart` | Optional `onAskAssistant` callback (chip on vehicle notifications) |
| `lib/screens/trips_screen.dart` | Ask about a trip (trip details sheet) |
| `lib/screens/reports_center_screen.dart` | Ask about the current diagnostic report |
| `lib/screens/ai_analysis_screen.dart` | Ask about a completed analysis result |

All new hooks are optional or appear only when a registered vehicle matches. Screens built without `AppScope` (as in some existing tests) behave exactly as before.

## 10. Conversation management workflow

1. **Open the home screen.** It loads conversations (A2) and suggestions (A12), showing local suggestions immediately.
2. **New conversation.** It is created on the server only with the first message (A1, key `conv-<requestId>`), then added to the top of the list.
3. **Send.** The question appears at once (`sending`) with an answer placeholder (`pending`).
   - Streaming (A8): `ack` marks the question received. `delta` events append text in `seq` order, ignoring duplicates. `message` replaces the text with the validated final answer.
   - If A8 is not deployed (404/405/501), the app switches to A7 for the rest of the session.
   - If the stream breaks, times out or ends without `done`, it re-sends A7 with the **same** `requestId`. A `202` reply is followed by polling A13 (2/3/5/8 s, at most 2 min).
4. **Failures.**
   - Failed before the server received the question: the question is marked failed, with "Retry" (same `requestId`, so no duplicate).
   - Failed after it was received: the answer is marked failed or incomplete, keeps its partial text, and offers retry/regenerate.
5. **Cancel.** "Stop" closes the stream (aborting the HTTP request), calls A14 (best-effort) and keeps the partial text marked "cancelled".
6. **Other actions.**
   - Regenerate: A9/A10, latest answer only; the previous answer is restored on failure.
   - Rename A4, delete A5 (after a confirmation dialog), older messages A6 with offset paging.
   - Search: server-side `q`; if the server rejects it, the loaded titles are filtered locally and a notice is shown.

## 11. Vehicle context aggregation workflow

```
user attaches / entry point prepares context
   → AppControllerAssistant builds AssistantAttachment from the active vehicle's records
   → VehicleAssistantController.addAttachment validates (same vehicle, ≤20, one live snapshot)
   → AssistantMessageRequest.toJson():
        ids by type (diagnosticSessionIds, faultReferences, maintenanceRecordIds, …)
        + localRecords[] only for non-synced items (source "app", collectedAt, syncStatus, compact data)
        + liveData (snapshot) or {available:false, reason}
   → Backend retrieves the rest from its own records (Backend document §9)
```

Sync status: scan sessions are `synced` if this session confirmed them on the server, otherwise `unknown`. Maintenance records and local health scores are `local_only`. Trips and recordings are `pending` while in the outbox. Server analyses, remote scores, baseline comparisons and backend notifications are `synced`. The full history is never sent; recordings are sent as summaries without samples.

## 12. Context attachment mechanism

- **Attach sheet.** Grouped by type with the counts available for this vehicle: live snapshot (current values, or session min/max/avg), fault codes, scan sessions, current diagnostic report, freeze frames, recorded sensor readings, live recordings, maintenance records, maintenance plan, baseline, health score, previous AI analyses, trips, notifications.
- **Unavailable items.** When a type has no records for this vehicle, the sheet says so. When live data is unavailable it shows the reason.
- **Before sending.** Chips above the composer show every attachment; each can be removed. The area wraps and scrolls, so nothing is hidden.
- **From another screen.** Entry points call `openVehicleAssistant(source, attachments, prompt)`. This opens a **new** conversation with the context attached and the prompt pre-filled. Nothing is sent until the user presses Send.

## 13. AI response visualisation

| Element | Shown as |
|---|---|
| Markdown | Headings, lists, tables (horizontal scroll), bold, italic, inline and block code, quotes, rules; links as text only; per-block RTL/LTR; DTC codes and code spans isolated LTR |
| Information kinds | Coloured sections labelled e.g. "سبب محتمل — غير مؤكد" (possible cause — not confirmed), "معرفة عامة (ليست من بيانات مركبتك)" (general knowledge — not your vehicle data), "معلومة غير متاحة" (unavailable information) |
| Severity, confidence, evidence sufficiency, data age | Chips under the answer |
| Insufficient data | Warning notice plus limitations and recommended tests |
| Structured components | DTC cards (`DtcCodeBadge`, severity, state, occurrences), sensor cards (value, min/max/avg, live or historical tag, status colour), maintenance cards, charts (`SensorSparkline`, recorded points only), health summary |
| Streaming | Progress bar and stage label ("Retrieving your vehicle data…", "Writing the answer…"), partial text, then the final validated answer |
| Toolbar | Copy, share PDF, regenerate (latest answer only), helpful / not helpful (with incorrect / missing / not helpful options and an optional comment) |
| Follow-up questions | Chips that pre-fill the composer |

## 14. Evidence source visualisation

The "Sources used in this answer" list shows each source's type icon, label, value and unit, collection date and information kind. Tapping opens the existing record:

| Source | Opens |
|---|---|
| DTC | Fault details |
| Session | Session details, read through the existing remote repository |
| Sensor | Chart sheet of the readings recorded on the device, plus the current live value if fresh |
| Maintenance | Maintenance centre |
| Baseline | Baseline screen |
| Health score | Health tab |
| Trip | Trips |
| AI report | Analysis results |
| Notification | Notifications |
| Live data | Live data screen |
| Report | Reports centre |

A source belonging to another vehicle is shown with "يخص مركبة أخرى — لن يُفتح" (belongs to another vehicle — not opened). Unknown or vehicle-profile sources are shown but not openable.

## 15. Suggested action handling

`checkAssistantAction()` applies four rules:

- **Allowlist only.** It accepts only the 14 allowlisted types. `CLEAR_DTC`, ECU commands and any unknown type are rejected and shown as "إجراء غير مدعوم — لم يُنفَّذ" (unsupported action — not executed).
- **Parameter checks.** Parameters are validated against these patterns:

  | Parameter | Rule |
  |---|---|
  | DTC | `^[PCBU][0-3][0-9A-F]{3}$`, and the code must exist in this vehicle's records |
  | Session id | `^[A-Za-z0-9._:@-]{1,128}$`, and must not belong to another vehicle |
  | Sensor key | `^[a-z0-9_]{1,40}$` |
  | Notification | must be known for this vehicle |
  | Compare | needs two or more sessions |

- **Safety guard.** "Start scan" uses the existing `diagnoseBlockReason`.
- **Confirmation.** Starting a scan, recording sensor data and adding a maintenance record each need a confirmation dialog. They then open the existing screen, where the user acts; nothing runs automatically.

## 16. Integration with existing tools (spec §11)

| Screen | Entry point | Context attached |
|---|---|---|
| Vehicle dashboard | "المساعد الذكي للمركبة" (AI Vehicle Assistant) tile in the tools grid | — (assistant home) |
| Diagnostic scanner | "Ask about this scan" button | Current report, active DTCs, freeze frames |
| DTC details | "اسأل المساعد الذكي" (Ask AI Assistant) | DTC (history, state, description) and its freeze frames |
| Faults list | Ask button | Active DTCs and current report |
| Freeze frame details (faults screen) | Ask button | Freeze frames |
| Vehicle health history | App-bar button | Latest 5 sessions |
| Diagnostic session details | App-bar button | That session |
| Live data dashboard | App-bar button | Current snapshot |
| Sensor details (live sheet) | Button | Session summary of that sensor, and its recorded history |
| Maintenance centre | App-bar button; per-item menu "اسأل المساعد عن أهميته" (ask the assistant why it matters) | Plan and recent records, or the single item |
| Vehicle health baseline | App-bar button | Baseline report and live session summary |
| Vehicle health score | Button | Health score and baseline |
| Notifications | Chip on each vehicle notification | That notification |
| Trip details | Button in the trip sheet | That trip |
| PDF reports | Button in the reports centre | Current diagnostic report |
| Previous AI analysis | Button under a completed result | That analysis |

## 17. Security considerations

- **No AI credentials in the app.** HTTPS is enforced for every assistant request, and the existing bearer token is reused.
- **Vehicle isolation.**
  - Paths carry the vehicle.
  - Every response is checked for `vehicleId` and `conversationId`.
  - Attachments from another vehicle are refused.
  - Switching vehicle drops in-flight results.
  - Sources from another vehicle are not opened.
- **Nothing returned is executed.** Markdown is rendered as text, with no HTML, scripts or links. Actions are allowlisted and validated. There are no ECU commands, DTC clearing, or automatic changes to maintenance or vehicle data.
- **User text is cleaned.** Titles, comments and notes have control characters removed and are capped (titles 120, comments 1000, notes 500 characters).
- **No full VIN is sent.** Exported PDFs reuse the existing report service.
- **Feedback comments** are flagged in the Backend document as untrusted, to be redacted before analytics.

## 18. Technical limitations

| Limitation | Cause | Impact | Possible solution |
|---|---|---|---|
| No real Backend | The assistant endpoints are not deployed | All AI features show "assistant service not available on the server yet"; local features (attachments, local suggestions, navigation, validation) work | Implement `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md` |
| No authentication flow | The app has no login (existing limitation) | The server cannot verify ownership until auth exists | Add the auth endpoints and token storage (existing proposal) |
| Sync status partly unknown | The app only knows scans confirmed in the current session and outbox items | Many references are sent as `unknown` with a summary; the Backend must deduplicate by id | Persist confirmed uploads locally, or add a server "exists" check |
| English UI not reachable | The app locale is fixed to Arabic in `main.dart` (existing) | English strings exist and are tested, but users cannot switch | Add a language setting (out of scope) |
| Markdown subset | A custom renderer avoids a new dependency | Nested lists and images are not rendered (shown as text) | Extend the renderer, or adopt a maintained Markdown package |
| Share as PDF only | There is no text-share plugin in the project | Responses are shared as PDF (copy gives the raw text) | Add a share plugin if text sharing is wanted |
| Server-side cancel is best-effort | A14 may not exist | The local stream always stops; the server may finish generation | Implement A14 |
| Conversations not cached offline | Storage is the Backend's responsibility | Offline, only the conversation currently in memory is visible | Optional local cache (privacy decision needed) |

## 19. Backend dependencies

| Feature | Endpoints |
|---|---|
| Questions and answers | A1, A7, A13 (minimum) |
| Streaming | A8, A10 |
| History | A2, A3, A6 |
| Conversation management | A4, A5 |
| Regenerate | A9 |
| Cancel | A14 |
| Feedback | A11 |
| Dynamic suggestions | A12 |
| Evidence, actions, components | Fields of the message object |
| Correlation, root cause, trends, repair verification | All done by the Backend with Gemini |

All of these are now implemented in the Backend (Part 2); none has been exercised by the app against the real Backend yet.

## 20. Remaining implementation requirements

1. ~~Backend: implement A1–A14 per the Backend document.~~ Done (Part 2). Next: run the app against it and record the results in `TEST_REPORT.md` under real Backend integration.
2. Authentication for production (shared with all health endpoints).
3. Integration tests with real vehicle data (a Freematics ONE+ connected) for live snapshots in real operating conditions.
4. Optional: a language setting so the English UI can be used; a local cache of recent conversations; a text share plugin.

## 21. Test summary

The tests use a **simulated** Backend (`MockClient`); they are not evidence that a real Backend works.

| Run | Result |
|---|---|
| `test/ai_assistant_api_test.dart` | 19 passed |
| `test/vehicle_assistant_controller_test.dart` | 18 passed |
| `test/assistant_context_builder_test.dart` | 15 passed |
| `test/vehicle_assistant_screen_test.dart` | 10 passed |
| Full suite (`flutter test`) | 526 passed: the 464 tests that existed before, unmodified, plus 62 new |
| `flutter analyze` | No issues |

Details are in `TEST_REPORT.md` Part 3.

---

# Part 2 — Backend implementation (this repository)

Deno + Oak + MongoDB on the Epic API framework. Contract: `AI_VEHICLE_ASSISTANT_BACKEND_REQUIREMENTS.md` (§23 lists every deviation). Tests: `TEST_REPORT.md`. Status per requirement: `IMPLEMENTATION_PROGRESS.md`. Security: `SECURITY_REVIEW.md`.

## 22. Analysis of the existing Backend

| Area | What existed | How the assistant uses it |
|---|---|---|
| Framework | `@Controller`/`@Get`… decorators, `.sequence.json` registration, `Response` envelope, `errorHandler` | Same patterns; one new controller registered in `controllers/.sequence.json` |
| Health API helpers | `helpers/health-api.ts`: `readJsonBody` (413/400), `resolveVehicle`, `assertSameVehicle` (409), `readPage`, `runIdempotent`, `hashBody`, `parseIsoTimestamp`; `helpers/health.ts`: `fail`, `randomId`, `getAccountId`, `escapeRegExp`, DTC severity/system | Reused as-is (no copies) |
| Authentication | JWT helpers in `helpers/auth.ts` (`verifyJwt`, `accountFromRequest`, `requireAuth`); `requireAuth` was removed from all health routes in commit `6bf6fbf` ("Update no jwt"); `scopeVehicleAccount` only acts when an account is set | New `optionalAuth()` built on the same helpers; the assistant does its own ownership check because `scopeVehicleAccount` answers `VEHICLE_NOT_FOUND`, which the app would read as "route not deployed" |
| Gemini | `@google/genai` used by `jobs/multi-session-analysis.service.ts` (JSON schema, retry once, server-side key) | Same SDK and key; streaming variant behind an injectable provider |
| Vehicle data | Scans, DTC records, sensor readings, maintenance records (`models/health.ts`); plan, scores, baseline, trips, recordings, notifications, capabilities, analyses (`models/health-extended.ts`) | Read directly (not over HTTP), always scoped by `vehicleKey`, windowed and projected |
| Derived data | `buildBaselineComparison`, `currentOdometer` (now exported), `computeStatistics`, `computeTrend` | Reused for baseline deviations, plan due states, sensor statistics |
| Vehicle deletion / migration | `ExtendedVehicleModels` drives H7 delete and H6 migration | Assistant models appended, so deleting a vehicle deletes its assistant data |

No conversation storage, streaming endpoint or feedback store existed, so those were built once.

## 23. Architecture

```
App ─HTTPS─▶ controllers/health-assistant.ts (A1–A15, guarded envelope)
                │  optionalAuth → authorizeVehicle (403) → owner scope (404)
                ├─▶ helpers/assistant-exchange.ts  claim / replay / retry, conversation lock, SSE
                │        └─▶ jobs/assistant-runner.service.ts  (detached run per requestId)
                │              ├─▶ helpers/assistant-context.ts ─▶ helpers/assistant-retrieval.ts ─▶ MongoDB (vehicleKey-scoped)
                │              ├─▶ jobs/assistant-model.service.ts ─▶ Gemini (stream, JSON schema)
                │              └─▶ helpers/assistant-output.ts  validate → sources / actions / components
                └─▶ models/assistant.ts  conversations · messages · requests · feedback
```

- A run is detached from the HTTP request: closing a stream never cancels it; replays join it; events are buffered for late subscribers.
- The database is the source of truth: A7/A13 read the stored request; a cancellation written by any instance is honoured while streaming; a request lost in a restart is reported as failed and retryable.
- The model writes text and cites context keys; the Backend decides everything else (sources, components, data age, actions, sufficiency, safety notes).

## 24. New files

| File | Purpose |
|---|---|
| `controllers/health-assistant.ts` | A1–A15 |
| `models/assistant.ts` | Four collections and their indexes |
| `helpers/assistant-access.ts` | Ownership, owner scope, quotas |
| `helpers/assistant-config.ts` | Configuration, text hygiene, Arabic/English messages |
| `helpers/assistant-validators.ts` | Request validation |
| `helpers/assistant-exchange.ts` | Exchange workflow and SSE |
| `helpers/assistant-context.ts` | Context assembly, caching, budget |
| `helpers/assistant-retrieval.ts` | Source loaders |
| `helpers/assistant-output.ts` | Output validation |
| `helpers/assistant-conversation.ts` | Presenters, turns, rolling summary |
| `helpers/assistant-suggestions.ts` | A12 |
| `jobs/assistant-model.service.ts` | Prompt and Gemini provider |
| `jobs/assistant-runner.service.ts` | Run orchestration |
| `tests/assistant-unit.test.ts`, `tests/assistant-integration.test.ts` | 27 unit tests, 30 integration steps |
| `SECURITY_REVIEW.md`, `TEST_REPORT.md`, `IMPLEMENTATION_PROGRESS.md`, `CHANGELOG.md` | Documentation |

## 25. Modified files

| File | Change | Behaviour change for existing features |
|---|---|---|
| `helpers/auth.ts` | `optionalAuth()` added | None (new export) |
| `helpers/health-score.ts` | `currentOdometer` exported | None |
| `models/health-extended.ts` | Assistant models appended to `ExtendedVehicleModels`; idempotency index spec exported as `IdempotencyIndexes` | Vehicle deletion (H7) and migration (H6) now include assistant data |
| `controllers/.sequence.json`, `models/.sequence.json` | Registration | None |

No existing file, function, endpoint or record was deleted.

## 26. Technical decisions

| Decision | Reason |
|---|---|
| SSE over POST, joined to a detached run | Matches the app's reader; disconnect ≠ cancel (§8.6); replays never start a second generation |
| Stream only the `content` field, extracted from Gemini's partial JSON | Structured output and streaming in one call; deltas stay a prefix of the final content |
| One stored request per (vehicle, requestId) instead of the generic idempotency table | A7 must answer 202 while running (the generic helper answers 429) and allow a retry of failed requests |
| Conversation lock field (`activeRequestId`) | 409 `CONVERSATION_BUSY` across instances without transactions |
| Deterministic rolling summary and suggestions | No extra model calls; no unverified statement is promoted to fact |
| Versioned vehicle-summary cache in the existing Store | Invalidates itself on any new scan, DTC, maintenance, plan, score, baseline, capability or notification |
| Quotas counted from stored requests | Correct across instances; read quota uses the shared Store |
| Injectable model provider | Tests without network; provider can be swapped |

## 27. Integration workflow (Backend side of a message)

1. Validate body (§6.8), `Idempotency-Key` = `requestId`, vehicle (403/404), conversation (404).
2. Replay if the `requestId` exists (same body ⇒ stored result / running job / retry of a retryable failure; different body ⇒ 409).
3. Quotas, conversation lock, store the question, the pending answer and the request; start the run.
4. Run: `ack` → `retrieving_context` (explicit refs → retrieval → summary cache → local records → budget) → `analyzing` (summary + recent turns) → `generating` (stream deltas) → `validating` (one repair attempt) → store → `message` → `done`; failures store a failed/incomplete/cancelled answer and emit `error`.
5. A7 waits up to 45 s, else 202; A8 streams; A13 reports; A14 cancels.

## 28. Security (summary)

See `SECURITY_REVIEW.md`. Highlights: ownership before any lookup; owner-scoped queries; foreign ids dropped silently; untrusted text escaped into JSON data blocks; no model tools; strict output validation and action allowlist; no VIN, names or other vehicles in prompts; logs without text; generic errors.

## 29. Known limitations (Backend)

| Limitation | Impact | Possible solution |
|---|---|---|
| Anonymous access by default | Until the app has login, knowing a vehicle id grants access to its unowned conversations (same as the rest of the health API) | App login, then `ASSISTANT_REQUIRE_AUTH=1` |
| No real Gemini run | Answer quality, schema adherence and the model's injection resistance are unverified | Staging run with a real key |
| Free-text `content` is not claim-checked | Sections without evidence are removed, but the Markdown body is the model's text | Model evaluation set; stricter prompt; post-hoc claim checks |
| In-process run registry | On several instances, a stream cannot join a run on another instance (falls back to 202 + A13) | Shared pub/sub (Redis) for events |
| No field-level encryption | Relies on database storage encryption | Confirm/enable at-rest encryption |
| Freeze frames by session | The app's frame id is not resolvable server-side | Store frame ids at upload |

## 30. Remaining work

1. Run the app against this Backend; record results in `TEST_REPORT.md`.
2. Staging run with a real `GEMINI_API_KEY` (quality, streaming, injection set).
3. App login, then `ASSISTANT_REQUIRE_AUTH=1`.
4. Hosting checks: SSE not buffered, ≥3 min requests, at-rest encryption.
