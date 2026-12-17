# AI Diagnostics and Assistant — Changes Required in the App

Reply to `AI_DIAGNOSTICS_AND_ASSISTANT_BACKEND_REQUIREMENTS.md`. Base path `/api`; success envelope `{status: true, data}`.

> **Not deployed yet.** Implemented and tested locally only, without real Gemini calls. Keep every existing fallback until the backend team confirms deployment.

## 1. Summary

| # | Change | App work |
|---|---|---|
| 1 | `/analyze/dtc` accepts the v2 request; unknown fields are ignored | Keep the codes-only fallback until deployment, then remove it (§15 item 5) |
| 2 | Errors use the project envelope, **not** `{success, message, requestId}` | **Required** |
| 3 | Gemini failing for every code is now `503`/`504`, no longer `200 analysis_failed` | **Required** |
| 4 | `severityPercentage`, `confidence` and `nextAction` can be `null` | **Required** |
| 5 | Codes are checked against `[PCBU][0-3]xxx` (`P4000` is now invalid) | Check |
| 6 | Results are cached for 24 h per vehicle | Check (8) |
| 7 | Assistant `responseMode` | Required for retries (9.1) |
| 8 | Assistant fault cards: `likelyCause`, `suspectedComponent`, `nextAction` | Optional display |
| 9 | Not built: health text, saved-record analysis, history prompt | None |

## 2. Errors (§11 of the requirements does not apply as written)

All errors use the format every other route uses:

```json
{ "status": false, "messages": [{ "code": "ANALYSIS_UNAVAILABLE", "message": "خدمة التحليل غير متاحة مؤقتاً. حاول مرة أخرى بعد قليل." }] }
```

| HTTP | `messages[0].code` | When | App |
|---|---|---|---|
| 503 | `ANALYSIS_UNAVAILABLE` | Gemini unavailable, not configured, or invalid twice, **for every code** | "Temporarily unavailable" + retry. `message` is in the request's `language` and safe to show |
| 504 | `ANALYSIS_TIMEOUT` | Not finished within 85 s | Same |
| 400 | (validator text) | A known field has a wrong value, e.g. `language: "fr"` | Resend codes only, once (as today). **Do not show `message`**: it is technical |
| 413 | `PAYLOAD_TOO_LARGE` | Body over 256 KB | Send fewer freeze frames or history, or codes only |

- There is no `requestId` in the body.
- No route-specific `429` (per-client limit deferred until sign-in exists). A server-wide limit may still answer `429` if it is enabled.

## 3. `POST /api/analyze/dtc` — what changed in the answer

### 3.1 Status codes

| Situation | Before | Now |
|---|---|---|
| All codes analysed | `200 faults_found` | same |
| Some failed | `200 partially_analyzed` | same |
| All codes invalid (bad format) | `200 analysis_failed` | same (no Gemini call) |
| Gemini failed for every valid code | `200 analysis_failed` | **`503` / `504`** (section 2), even if invalid codes were also sent |
| `codes: []` | `200 no_codes_submitted` | same |

Top-level `status` values are unchanged (`faults_found`, not the `faults_detected` of the requirements' example).

### 3.2 Top level

| Field | Note |
|---|---|
| `title`, `description` | Now written by Gemini (short). Server text when nothing was analysed |
| `codes` | **Every code sent**, including invalid ones (unchanged meaning) |
| `totalFaults` | Number of different codes |
| `analyzedCount`, `failedCount` | Count **fault entries** (one per code + ECU) |
| `vehicleId` | Always the request's value; absent when not sent |
| `promptVersion` | `dtc-2026-12-11` |
| `relatedFaults` | `[]` or up to 2 groups, every code from the request |

### 3.3 Each fault

| Field | Note |
|---|---|
| Order | Order of `codes`; each code expanded to its observations in request order |
| `observationId`, `module`, `statuses` | **Only when the request had `observations`.** A code without an observation gets `observationId: "CODE\|"` |
| `severity` | `critical`, `high`, `medium`, `low`, or `unknown` if Gemini gave none. The safety floor (§9) is applied |
| `severityPercentage` | **May be `null`.** Kept inside its band: critical 85–100, high 65–84, medium 35–64, low 0–34 |
| `confidence` | **May be `null`.** At most 0.4 when the request had no evidence |
| `nextAction` | `{type, text}` or **`null`** (when Gemini proposed only a replacement and no safe check was available) |
| `repairAction`, `replacementCondition` | `null` when none. `replacementCondition` is always conditional |
| `safetyNote` | **Absent** (not `null`) when there is no safety risk |
| `suspectedComponents[].reason` | May be absent |
| `severityExplanation` | Same text as `severityReason` |
| `status` | First of `statuses`, or `unknown` |
| `category`, `type` | Set by the server from the code (`generic` / `manufacturer_specific`) |
| Failed fault | `{code, [observationId, module, statuses], success: false, error}`; `error` is in the request's language |

**Invalid codes:** the second character must be 0–3. `P4000` and similar now return `{success: false, error: "رمز العطل غير صالح"}` (English: "Invalid fault code").

### 3.4 Request fields with limited effect

- `responseStyle: "detailed"` is accepted, but **gives the same answer as `concise`**: the requirements define no detailed prompt. A "more detail" button (§15 item 4) would not change the result yet.
- `trigger` changes the prompt (`comprehensive_scan`, `automatic_monitoring`, `manual_lookup`). Other values are allowed and ignored.
- `liveReadings` are used, but are **not part of the cache key** (§10).

## 4. Caching

- Same vehicle (`vehicleId`), same codes, observations, vehicle facts, freeze frames, language and style within **24 h** → the stored answer, without calling Gemini. New `liveReadings` alone do **not** produce a new analysis.
- Without `vehicleId`, nothing is cached, except `trigger: "manual_lookup"` with no evidence: shared for **30 days** by make, model, year, codes and language.
- Answers with any failed fault are never cached.

## 5. Settings the backend team controls

`DTC_ANALYSIS_PROMPT=legacy` restores the previous behaviour instantly (old prompt, `200 analysis_failed` instead of `503`, Arabic only, no new fields). Unknown fields stay accepted in both modes.

## 6. Assistant — `responseMode` (A7, A8)

- Send `"responseMode": "concise" | "detailed"` in the message body. Missing = `concise`. Any other value → `422 INVALID_FIELD` (`field: "responseMode"`).
- It is stored with the question. **Regenerate (A9, A10) uses the original question's mode**; do not send it there (it is ignored).
- **Retries:** the mode is part of the body compared for a reused `Idempotency-Key`. Resend the **exact** body: a missing field and an explicit `"concise"` count as different bodies → `409 IDEMPOTENCY_KEY_REUSED`.
- Limits applied by the server after the model:

| | `followUpQuestions` | `suggestedActions` | `sections` | `limitations` (from the model) | `recommendedTests` |
|---|---|---|---|---|---|
| concise | ≤ 1 | ≤ 2 | ≤ 3 | ≤ 2 | ≤ 2 |
| detailed | ≤ 2 | ≤ 3 | ≤ 6 | ≤ 4 | ≤ 4 |

Server notes (for example the safety note) are added to `limitations` on top and never removed. The length of `content` and the "warning first" rule are asked of the model, not enforced by the server.

## 7. Assistant fault cards (`components.dtcs`)

New optional strings on a card: `likelyCause` (≤ 90), `suspectedComponent` (≤ 60), `nextAction` (≤ 130).

- They are filled **only** from a successful `/analyze/dtc` result for the **same vehicle** (`vehicleId` sent to `/analyze/dtc`) and code, from the last **24 h**. Nothing is generated for the card.
- Otherwise they are absent. Always handle a card without them.
- To get them: call `/analyze/dtc` with `vehicleId` (as the app already does on a scan) before the user opens the assistant.
- Cards still appear only for faults the answer cites, at most 10 per answer (unchanged).

## 8. Not built (no backend target)

| Item | Reason |
|---|---|
| `PROMPT_HEALTH` | The health score has no AI-written text |
| `PROMPT_SAVED_RECORD` | The saved-record analysis endpoint does not exist (§15 item 3 stays blocked) |
| `PROMPT_HISTORY` (N1) | Deferred to a separate change |
| Suggestions and conversation summary prompts | Unchanged |

## 9. Answers to §16

1. Before this change, `/analyze/dtc` **rejected** unknown fields (`400`), so the app was always falling back to codes only.
2. Model `gemini-3.5-flash-lite` (setting `GEMINI_MODEL`) through `@google/genai`, with `responseSchema`.
3. The old prompt was in `jobs/gemini-dtc.service.ts`; it remains there as the `legacy` option.
4. Sign-in is not planned for now. Ownership of `vehicleId` is not checked (§12.5).

## 10. Suggested app tests

1. v2 request with an unknown field → `200`, every `observationId` echoed.
2. Gemini unavailable (for example a test backend without a Gemini key) → `503`; the app shows "temporarily unavailable" and still shows the codes.
3. A fault with `severityPercentage: null`, `confidence: null`, `nextAction: null` and no `safetyNote` renders without errors.
4. `P4000` → invalid code row.
5. Assistant: "اشرح بالتفصيل" sends `detailed`; regenerate of that answer is detailed too.
6. Retry of an assistant message after a network error sends the identical body → no `409`.
7. Fault card with and without `likelyCause`.
