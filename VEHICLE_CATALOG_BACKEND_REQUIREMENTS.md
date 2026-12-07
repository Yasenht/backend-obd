# Vehicle Catalog — Backend Requirements

**Date:** 2026-12-07
**Scope:** `VEHICLE_CATALOG_EXPANSION_REQUIREMENTS.md` §10.
**App side:** `VEHICLE_CATALOG_IMPLEMENTATION.md`.
**Base URL:** `https://backend-obd.onrender.com/api` (same as `HttpVehicleManagementApi`).

The expanded catalog works **without any backend change**:
- the catalog ships offline inside the app;
- VIN decoding runs on the phone (offline rules, plus the public NHTSA service);
- registration still uses the existing `POST /api/vehicles/` with the **same payload as before**.

The backend is only needed for one thing: keeping the new extended specifications (generation, trim, engine, fuel, transmission, body, drive, market) on the server. That lets them follow the vehicle across devices and reach the AI assistant and server-side reports.

Until the backend supports this, the app:
- keeps specs on the phone (`VehicleSpecStore`);
- retries the upload through the existing outbox.

It never blocks or fails a registration because of specs.

No database redesign and no separate backend system are needed. The only change is one optional embedded object on the existing vehicle document.

---

## 1. Endpoint summary

| # | Method | Path | Status | Priority | App client |
|---|---|---|---|---|---|
| C1 | `PUT` | `/vehicles/{id}/specs/` | **New** | P1 | `HttpVehicleManagementApi.updateVehicleSpecs` (implemented, called via outbox kind `vehicleSpecs`) |
| C2 | `GET` | `/vehicles/{id}/`, `/vehicles/search/` | **Modify (additive)**: return `specs` | P1 | `Vehicle.fromJson` already reads an optional `specs` |
| C3 | `POST` | `/vehicles/` | **Modify (additive, optional)**: accept `specs` | P3 | Not sent yet; the app keeps sending the existing payload |
| C4 | — | AI assistant / analysis pipelines | **Behaviour**: read `vehicle.specs` as context | P2 | — |
| C5 | `GET` | `/vehicle-catalog/...` | **New, optional** catalog overlay | P3 | Not implemented in the app (see §9) |
| C6 | `GET` | `/vehicle-catalog/vin/{vin}` | **New, optional** VIN decode proxy | P3 | Not implemented in the app (see §9) |

Existing endpoints reused **unchanged**:
- `POST /vehicles/` (E3);
- `GET /vehicles/search/` (E4);
- `GET /vehicles/{id}/` (E5);
- the telemetry endpoints;
- every `/health/...` endpoint.

The health endpoints keep receiving only `make`, `model` and `year` in `vehicleSnapshot`. The app does **not** add new keys to existing payloads, because unknown keys might be rejected by current validators.

---

## 2. Data structures

### 2.1 `VehicleSpecs` (embedded `specs` object on the vehicle)

All fields are optional. Any absent field means the value is unknown. The backend must never infer or default a value.

| Field | Type | Rules | Meaning |
|---|---|---|---|
| `manufacturerId` | string | `^[a-z0-9-]{1,40}$` | Catalog manufacturer id (`toyota`, `mercedes-benz`). Absent for manual entries. |
| `modelId` | string | `^[a-z0-9-]+/[a-z0-9_.-]{1,60}$` | Catalog model id (`toyota/land-cruiser`). |
| `generationId` | string | ≤ 120 chars, `[a-z0-9_./-]` | Catalog generation id (`toyota/land-cruiser/j200`). |
| `generation` | string | 1–30 chars | Display name of the generation (catalog or typed). |
| `trim` | string | 1–30 chars | Trim (`GXR`, `Limited`). |
| `engineId` | string | ≤ 160 chars, `[a-z0-9_./-]` | Catalog engine option id. |
| `engineCode` | string | 1–24 chars | Manufacturer engine code (`1GR-FE`). |
| `displacementL` | number | 0.4 < x < 20, one decimal | Litres (heavy trucks reach ~16 L). |
| `cylinders` | int | 1–16 | |
| `powerKw` | int | 10–1500 | |
| `fuelType` | enum | see §2.2 | |
| `transmission` | enum | see §2.2 | |
| `bodyType` | enum | see §2.2 | |
| `driveType` | enum | see §2.2 | |
| `productionMarket` | enum | `ly, mena, gcc, na, latam, eu, uk, ru, cn, jp, kr, in, asean, au, af, global` | Spec / market of the car (GCC-spec, US import...). |
| `customManufacturer` | bool | | The make was typed manually (not in the catalog). |
| `customModel` | bool | | The model was typed manually. |
| `source` | enum | `catalog, vin, manual, mixed` | Where the specs came from. |
| `vinDecodeSources` | string[] | items `offline`, `nhtsa` | VIN decoders that contributed. |
| `catalogVersion` | string | ≤ 20 chars | App catalog version used (`2026.12.07`). |
| `updatedAt` | ISO-8601 UTC | | Client edit time; used for last-write-wins. |

### 2.2 Enumerations (exact strings)

| Enum | Values |
|---|---|
| `fuelType` | `petrol`, `diesel`, `hybrid`, `mhev`, `phev`, `erev`, `ev`, `lpg`, `cng`, `fcev`, `flex` |
| `transmission` | `MT`, `AT`, `CVT`, `DCT`, `AMT`, `SINGLE` |
| `bodyType` | `sedan`, `hatchback`, `liftback`, `wagon`, `coupe`, `convertible`, `roadster`, `suv`, `crossover`, `pickup`, `van`, `minivan`, `truck`, `bus` |
| `driveType` | `FWD`, `RWD`, `AWD`, `4WD` |

Unknown enum values must be **rejected with 400**, not silently stored. The app ignores unknown values it reads (tolerant reader), so the contract can grow later.

### 2.3 Storage

Store `specs` as an embedded sub-document on the existing vehicle document, for example a Mongo field `vehicle.specs`. No new collection is needed, and `make`, `model`, `year` stay where they are.

---

## 3. Identifiers

- **Vehicle:** the existing server `_id` (`{id}` in paths). The outbox uses `vehicle:<id>` internally and strips the prefix before calling `/vehicles/{id}/specs/`.
- **Catalog ids** are stable, lowercase, URL-safe slugs generated by `tool/vehicle_catalog/build_catalog.dart`:
  - manufacturer: `slug(name)`, for example `land-rover`, `skoda` (diacritics folded), `lynk-and-co`;
  - model: `<manufacturerId>/<slug(model)>`, for example `bmw/3-series`;
  - generation: `<modelId>/<slug(generation)>`, for example `toyota/corolla/e170`;
  - engine: `<generationId or modelId>/<litres>-<fuel>[-<code>][-<power>]`, for example `toyota/corolla/e170/1_6-petrol-1zr-fe`.
- **Treat catalog ids as opaque.** They are hints, not foreign keys. The backend must not fail when an id is unknown to it, because the app catalog may be newer than any server copy.
- **Names stay authoritative.** `make` and `model` on the vehicle record stay the user-visible names. Aliases such as `VW` and `Volkswagen` are normalised **in the app** before registration, so new records use the canonical spelling. Existing records are not rewritten.

---

## 4. VIN decoding requirements

**Today:** VIN decoding happens in the app.

**Offline**, with no network:
- WMI table: 280 entries in the bundled catalog;
- plant country from VIN positions 1–2;
- ISO 3779 check digit;
- model year from position 10 (the North-American rule uses position 7).

**NHTSA vPIC** (`DecodeVinValues`):
- runs automatically for North-American VINs (first character 1–5) and on explicit user request for others;
- sends only the VIN;
- results are cached on the phone for 180 days, and "no data" results for 7 days.

**Backend requirements:**
1. `POST /vehicles/` must keep accepting any VIN matching `^[A-HJ-NPR-Z0-9]{17}$`.
   - It must **never** reject a VIN because the check digit fails or a decoder does not recognise it. Many non-North-American VINs have no valid check digit.
   - The existing 409 for duplicate VINs stays.
2. The server must not overwrite user-entered `make`, `model`, `year` or `specs` with its own decoding results.
3. Optional (C6): a server-side decode proxy, if you want to centralise and cache third-party lookups. See §9.

---

## 5. Search, filtering and pagination

- **C1/C2:** no new search parameters are required. The existing `GET /vehicles/search/` stays as it is: `search` / `vin` / `vehicle_name`, `offset`, `limit` 1–100, `includeTotalCount`. It only has to include `specs` in each result item when stored.
- **C5** (optional catalog API) must page like the existing search:
  - `offset` ≥ 0 and `limit` 1–100 (default 50);
  - the response is `{results, totalCount}`;
  - `search` matching is case- and diacritic-insensitive and includes aliases and Arabic names. It must be equivalent to the app's `catalogSearchKey`: lowercase, fold accents, Arabic alef/hamza/teh-marbuta/alef-maqsura forms unified, Arabic-Indic digits mapped to 0–9, and everything else removed except `a-z`, `0-9` and Arabic letters.

---

## 6. Caching requirements

| What | Where | Policy |
|---|---|---|
| Bundled catalog | App asset | Ships with the app; parsed once per session. |
| VIN decode (NHTSA) | Phone | 180 days for results, 7 days for "no data"; network errors are not cached; at most 30 VINs. |
| NHTSA model lists | Phone | 30 days; at most 40 make/year keys; only fetched on explicit user action. |
| Commons images | Phone | 30 days for lookups, 3 days for misses; at most 60 keys. |
| Logos | Phone | Existing service; at most 48 logos persisted (was 24), misses cached 7 days. |
| **C1/C2 (backend)** | — | Vehicle reads may be cached by the server, but `specs` must be read-your-writes: a `GET` straight after a successful `PUT` returns the new specs. |
| **C5 (optional)** | HTTP | `ETag` plus `Cache-Control: public, max-age=86400`. `GET /vehicle-catalog/version` must be cheap so the app can poll it at most once per day. |

---

## 7. Request and response examples

### 7.1 C1 — `PUT /api/vehicles/{id}/specs/`

**Request** (sent by the outbox; safe to repeat):

```http
PUT /api/vehicles/6b02ee4d2e55d25879378b67/specs/
Content-Type: application/json; charset=utf-8
Accept: application/json

{
  "specs": {
    "manufacturerId": "toyota",
    "modelId": "toyota/land-cruiser",
    "generationId": "toyota/land-cruiser/j200",
    "generation": "J200",
    "trim": "GXR",
    "engineId": "toyota/land-cruiser/j200/4_0-petrol-1gr-fe",
    "engineCode": "1GR-FE",
    "displacementL": 4.0,
    "cylinders": 6,
    "fuelType": "petrol",
    "transmission": "AT",
    "bodyType": "suv",
    "driveType": "4WD",
    "productionMarket": "gcc",
    "source": "vin",
    "vinDecodeSources": ["offline"],
    "catalogVersion": "2026.12.07",
    "updatedAt": "2026-12-07T10:15:00.000Z"
  }
}
```

**Response 200:**

```json
{
  "status": true,
  "data": {
    "vehicle": "6b02ee4d2e55d25879378b67",
    "specs": { "...": "the stored object, normalised" },
    "updatedAt": "2026-12-07T10:15:01.204Z"
  }
}
```

The app only needs `status: true` and a `data` object. It does not read the echoed fields back yet.

**Semantics:**
- **Full replace.** A field absent from `specs` is removed on the server, because that is how the user clears a wrong value.
- **Idempotent.** Repeating the same body gives the same result.
- **Last write wins on `updatedAt`.** If the stored `updatedAt` is newer than the request's, return 200 with the stored specs and do not overwrite them. The app may replay an older outbox item after a newer edit from another device.

### 7.2 C2 — `GET /api/vehicles/{id}/` (additive)

```json
{
  "status": true,
  "data": {
    "vehicle": {
      "_id": "6b02ee4d2e55d25879378b67",
      "vin": "JTMHV05J604123456",
      "vehicle_name": "لاندكروزر العائلة",
      "make": "Toyota",
      "model": "Land Cruiser",
      "year": 2015,
      "specs": { "generation": "J200", "fuelType": "petrol", "transmission": "AT", "updatedAt": "2026-12-07T10:15:00.000Z" },
      "createdAt": "2026-11-22T13:29:49.036Z",
      "updatedAt": "2026-12-07T10:15:01.204Z"
    },
    "latestTelemetry": null
  }
}
```

The same `specs` object should appear in every `GET /vehicles/search/` result item. Records without specs omit the field (or send `null`), and the app handles both.

### 7.3 C3 — `POST /api/vehicles/` (optional, future)

This is the existing body plus an optional `specs` object, with the same schema as §2.1. If you implement it, **ignore unknown keys inside `specs`** rather than rejecting the whole registration. The app will only start sending it after this is confirmed deployed.

---

## 8. Authentication, validation and errors

**Authentication and authorization.**
- Same as the other vehicle endpoints today: none. The vehicle API is public (see `BACKEND_API_REQUIREMENTS.md` §2).
- When accounts are introduced, C1 must require the caller to own the vehicle.
- The app sends only `Content-Type` and `Accept` to the vehicle API. No token is involved.

**Validation (C1):**
- the vehicle `{id}` must exist, otherwise 404 (see the special case in the error table);
- the body must be `{ "specs": { ... } }` and must be at most 4 KB;
- every field follows §2.1 and §2.2;
- unknown **top-level** keys inside `specs` give 400 with `messages[]` naming them;
- strings are trimmed and control characters stripped;
- `displacementL` is rounded to one decimal;
- `updatedAt` may be at most 24 h in the future, otherwise 400.

**Error envelope:** the same as the existing API, `{ "status": false, "message": "...", "messages": [{ "message": "..." }] }`.

How the app reacts to each response from C1 (`_sendVehicleSpecs` maps the status to the outbox error kind):

| HTTP | Meaning | App behaviour |
|---|---|---|
| 200 | stored | outbox item removed |
| 400 / 409 / 422 | invalid payload | item moved to the visible "failed" list (Sync status screen) and kept on the phone |
| 404 / 405 / 501 | endpoint not deployed (or unknown vehicle) | item kept and retried after 24 h. **This is the behaviour today.** |
| 5xx / timeout / offline | transient | retried with backoff |

> **404 on a deployed endpoint:** return 404 with `code: "VEHICLE_NOT_FOUND"` for an unknown vehicle. The app currently treats every 404 as "not deployed", so the item is retried daily but never lost. A distinct code lets a later app version drop it.

---

## 9. Optional: a centralised catalog service (C5 and C6)

These endpoints are **not required** and **not implemented in the app**. They are recommended if the catalog should be updated without an app release, or if third-party lookups should be centralised.

| Path | Purpose |
|---|---|
| `GET /vehicle-catalog/version` | `{ "version": "2026.12.20", "sha256": "...", "url": "..." }` |
| `GET /vehicle-catalog/catalog.json` | The same schema as `assets/vehicle_catalog/catalog.json` (schema 1). |
| `GET /vehicle-catalog/manufacturers?search&offset&limit` | Paged manufacturers (§5). |
| `GET /vehicle-catalog/manufacturers/{id}/models?year&search&offset&limit` | Paged models. |
| `GET /vehicle-catalog/vin/{vin}` | Server-side decode: an NHTSA proxy with a shared cache, returning the same fields as the app's `VinDecodeResult` (`make`, `model`, `modelYear`, `modelYearReliable`, `displacementL`, `engineCode`, `fuelType`, `transmission`, `bodyType`, `driveType`, `sources`). |

**Integration plan** if these are built: `VehicleCatalog.load()` would check `version` at most once a day. It would download a newer catalog and verify its `sha256`, and the bundled asset stays the offline fallback. The schema and the ids are already designed for this.

---

## 10. New backend dependencies

- **C1–C4:** none. They need an embedded field, a validator and one route.
- **C6 (optional):** outbound HTTPS to `vpic.nhtsa.dot.gov`. That is a public US government service with no key, and its data is public domain. It needs a server-side cache.
  - NHTSA asks for reasonable use and documents no fixed limit, so rate-limit outbound calls (for example ≤ 1 request/s).
- No AI or model dependency is added. The existing assistant should simply include `vehicle.specs` in its context (C4), and must say "unknown" for absent fields rather than guessing.

---

## 11. Implementation status (backend, 2026-12-07)

| # | Status | Where |
|---|---|---|
| C1 | **Implemented** | `PUT /vehicles/{id}/specs/` in `controllers/vehicles.ts`; validator in `helpers/vehicle-specs.ts` |
| C2 | **Implemented** | `specs` sub-document on the vehicle record (`models/vehicle.ts`), returned by `GET /vehicles/{id}/` and `GET /vehicles/search/` |
| C3 | **Implemented** | `POST /vehicles/` accepts an optional `specs` |
| C4 | **Implemented** | Assistant vehicle block, multi-session analysis prompt, `GET /health/vehicles/{id}/report-data` |
| C5, C6 | Not built | Optional (P3); no outbound NHTSA dependency added |

**Details the app should know:**
1. **`{id}`** accepts the Mongo `_id` or the public `veh_*` id, as the other vehicle routes do.
2. **The C1 response** is `{vehicle, specs, updatedAt, applied}`. The additive `applied: false` means a newer stored `specs.updatedAt` won, and `specs` is the stored object. A cleared or empty result is `specs: null`.
3. **Absent values:**
   - `null`, `""` (after trimming) and `[]` mean "unknown". They are not stored and not rejected, so a client that serialises absent fields as `null` clears them under the full-replace rule.
   - `{"specs": {}}` removes the specs.
4. **Last write wins** applies only when the request has `specs.updatedAt`. A request without it always replaces the stored specs; the app always sends it.
5. **Errors** use the existing envelope. The code is on each message, not at the top level:
   - **Unknown vehicle:** `404` with `messages[0].code = "VEHICLE_NOT_FOUND"`.
   - **Validation:** `400` with one `messages[]` entry per problem, each `{message, code: "VALIDATION", field}`. The `field` is, for example, `specs.colour` or `specs.fuelType`. Keys other than `specs` at the top level of the body are also `400`.
   - **Size:** a body over 4 KB is `413 PAYLOAD_TOO_LARGE`. §8 does not list 413; the app should treat it like 400 and not retry.
6. **C3** ignores unknown keys inside `specs`, but an invalid value of a known field, such as `fuelType: "gasoline"`, rejects the registration with `400`. Only send specs that pass §2.
7. **Ownership** is the same as `GET /vehicles/{id}/`: a vehicle owned by an account is not found for anonymous callers. The vehicle API itself still takes no token (§8).
8. **VIN:** `POST /vehicles/` keeps accepting any `^[A-HJ-NPR-Z0-9]{17}$` VIN with no check-digit test. The server never decodes VINs or changes `make`, `model`, `year` or `specs`.
9. **AI context (C4):**
   - Models receive only the descriptive fields: generation, trim, engine code, displacement, cylinders, power, fuel, transmission, body, drive and market. Absent ones are sent as `"unknown"`.
   - Catalog ids, provenance and timestamps are not sent.
   - The prompts tell the model not to guess specs from make, model or year.
   - LM3 reference ranges still use only make, model and year.
