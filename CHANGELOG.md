# Changelog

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
