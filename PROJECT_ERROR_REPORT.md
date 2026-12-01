# Project error report

Review date: 2026-11-29. Scope: static review of the backend and safe local
checks. Line numbers refer to the workspace at review time. Findings marked
“code review” describe consequences visible in the implementation; they have
not necessarily been reproduced against MongoDB or a deployed service. No
application code or existing data was changed during this review.

## Highest-priority findings

### 1. The default test can drop a real database — critical

- Evidence: `tests/app.test.ts:17`, `database.ts:26-31`,
  `core/common/env.ts:59-63`, and `deno.json:15`.
- The app test registers a callback that drops the connected database. If no
  connection string is configured, the application falls back to
  `mongodb://localhost:27017/epic-api`. Environment files also take precedence
  over process environment variables. Running the ordinary test task may
  therefore drop a local database that was not created for the test.
- Status: confirmed by code inspection; the destructive test was deliberately
  not run. Earlier work in this workspace also observed the environment-file
  override in practice.
- Suggested direction: require an explicitly configured disposable test database,
  verify its identity before connecting and dropping anything, and fail closed
  when configuration is missing.

### 2. Vehicle-history migration can delete distinct records — high

- Evidence: `controllers/health.ts:120-145`, `:432-475`.
- On a unique-key collision, `moveRecords` deletes the source document without
  comparing its content with the target. Two different scans or readings with
  the same per-vehicle ID can therefore cause data loss. The wider migration
  changes multiple collections sequentially without a transaction, so a
  failure can leave a partially migrated history.
- Status: code review; collision and partial-failure scenarios were not run.
- Suggested direction: retain conflicting documents, report conflicts for
  explicit resolution, and use an appropriate transactional or resumable design.

### 3. Full scan updates can silently replace newer observations — high

- Evidence: `controllers/health.ts:689-732`, `models/health.ts:253-285`,
  `controllers/health.ts:774-855`.
- POST and PUT update an existing scan using only its database ID, without a
  version condition. Schema defaults fill omitted arrays with empty arrays,
  and an omitted VIN is written as null. A stale or incomplete resubmission
  can overwrite newer raw records, DTCs, and VIN. The conditional `If-Match`
  guard exists only on the analysis PATCH route.
- Status: code review; an actual concurrent MongoDB race was not executed.
- Suggested direction: require conditional writes for full updates or implement
  explicit field-level updates while maintaining a documented legacy policy.

### 4. Sensor batches can be partially saved despite an error — high

- Evidence: `controllers/health-sensors.ts:121-178`.
- Each reading is validated for supported key and timestamp immediately before
  it is written. If a later reading fails validation, earlier readings have
  already been upserted even though the request returns an error. A database
  failure can similarly leave a partial batch.
- Status: code review; not reproduced against a live database in this review.
- Suggested direction: validate the complete batch before writing and define
  atomic or explicitly reported partial-write behavior.

### 5. Duplicate unowned vehicles can be created concurrently — high

- Evidence: `controllers/vehicles.ts:188-205`, `models/vehicle.ts:84-92`.
- Vehicle creation first checks for an existing VIN, then inserts separately.
  The unique `(account, vin)` index includes only documents whose account is
  an ObjectId. Public registrations are unowned and therefore excluded from
  that unique index; simultaneous requests for the same VIN can both insert.
- Status: race identified by code review; no concurrent inserts were run.
- Suggested direction: define and enforce a database uniqueness policy for
  unowned records after auditing existing duplicates, without dropping data.

### 6. Out-of-order DTC observations can corrupt “latest” history — high

- Evidence: `controllers/health.ts:1114-1190`.
- Observation writes set `lastSeenAt`, `activeInLatestScan`, and historical
  status based on the request being processed, without checking whether that
  scan is chronologically the latest. Retrying an older scan after a newer
  one can incorrectly reactivate old codes or mark newer codes historical.
- Status: code review; not reproduced with a database during this review.
- Suggested direction: derive latest status from scan chronology and make
  observation updates idempotent under retries and concurrent writes.

## Functional errors

### 7. DTC parser accepts a response for the wrong OBD mode — high

- Evidence: `jobs/ObdParser.ts:126-131`, `:399-409`.
- Reproduced locally: `ObdParser.parse("03", "47 01 33")` returns success
  and `P0133`, although `47` is the mode-07 response byte, not the expected
  mode-03 response byte `43`. The parser accepts any of `43`, `47`, and `4A`
  for each of the three commands.
- Suggested direction: validate the response service against the requested mode.

### 8. Truncated DTC response is reported as no fault codes — high

- Evidence: `jobs/ObdParser.ts:422-457`.
- Reproduced locally: `ObdParser.parse("03", "43 01")` returns
  `success: true`, `status: "no_dtcs"`. The final unmatched byte is silently
  ignored, producing an apparently clean result from incomplete data.
- Suggested direction: validate the complete framing and reject incomplete
  DTC pairs. Retain tests for valid no-code responses.

### 9. Bus initialization errors are classified as generic errors — low

- Evidence: `jobs/ObdParser.ts:54-65` and `:81-88`.
- Reproduced locally: `ObdParser.parse("010C", "BUS INIT: ERROR")` returns
  status `error`, not `bus_init_error`, because the specific branch looks for
  the literal string `ERROR backend `.
- Suggested direction: recognize the adapter's actual bus-init error strings
  and add regression cases.

### 10. Analysis can claim faults or a healthy vehicle without evidence — high

- Evidence: `controllers/analyze-dtc.ts:49-72`, `:78-128`.
- An empty submitted list returns status `healthy` and a title meaning the
  vehicle is healthy, although no-code input alone cannot establish that. If
  every code is invalid or every external call fails, the result still has
  top-level `success: true`, `status: faults_found`, and `totalFaults` equal
  to the number of attempted codes. These outcomes can mislead clients unless
  they interpret each fault's success flag and avoid treating an empty list as
  a complete vehicle assessment.
- Status: confirmed by reading response construction; live AI was not called.
- Suggested direction: distinguish no submitted codes, analyzed codes, and
  analysis failures without breaking existing consumers unexpectedly.

### 11. Failed operations may create profile records — medium

- Evidence: `controllers/health.ts:588-601` before `:603-675`, and
  `controllers/health.ts:395-420`.
- Scan creation calls `ensureProfile` before checking timestamps, body/path
  identity and read-only constraints. Migration creates/ensures the target
  profile before confirming that the source exists. A rejected request can
  therefore still modify the database.
- Status: code review. The behavior depends on whether a profile already
  exists; it was not retested against MongoDB in this review.
- Suggested direction: perform non-mutating validation and source checks
  before creating profiles, and group dependent writes appropriately.

### 12. `/auth/me` cannot return the signed-in account — medium

- Evidence: `controllers/auth.ts:201-205`.
- The route unconditionally returns an empty object, including when a valid
  access token is supplied. This is inconsistent with a conventional “current
  user” endpoint and the existing registration/login functionality.
- Status: confirmed by code review. Public routes were explicitly requested
  earlier; restoring identity verification or changing authentication policy
  requires a product decision.

## Validation and environment findings

### 13. Project-wide formatting check fails — low

- Command: `deno fmt --check`.
- Result: 35 of 141 files were reported as unformatted. No files were
  reformatted. This check is broader than the current lint and type checks.

### 14. Full dependency type checking fails — medium

- Command: `deno check --all controllers/health.ts`.
- Result: 11 errors in external or runtime type declarations, including
  Node/Deno performance and message-port declarations and the external
  `reflect_metadata` package. Standard project checks pass, so this does not
  establish an application-source type error; it does prevent the broader
  dependency-inclusive check from passing in this environment.
- Suggested direction: review compatible Deno and Node type versions and
  dependency pinning before changing project compiler options.

## Explicit access-policy limitation

The user previously directed that all paths remain public. Consistent with that
choice, the current routes do not enforce JWT identity or per-account
ownership; `helpers/health.ts:428-446` permits requests without an account.
This is a confirmed privacy and integrity limitation, not an accidental
authentication regression under the currently stated policy. Anyone with a
record identifier may access or modify associated health records. Enforcing
ownership would require a change to that policy and corresponding frontend
authentication work.

## Checks performed and limits

- `deno lint`: passed, 92 files checked.
- `deno check --unstable-tsgo index.d.ts`: passed.
- `deno check serve.ts`: passed.
- `deno test --allow-env --allow-read --allow-import tests/obd-parser.test.ts`:
  passed, 2 tests.
- Three non-mutating `deno eval` parser probes produced the results in findings
  7–9.
- The full test task was not run because of finding 1. The database-backed
  integration test, external Gemini calls, Flutter app, and deployed service
  were not tested during this review. The results above do not prove that all
  other functionality is correct.
