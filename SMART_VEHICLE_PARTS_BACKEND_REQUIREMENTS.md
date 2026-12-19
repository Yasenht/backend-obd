# Smart Vehicle Parts — Backend Requirements

- **Status:** `PENDING_BACKEND`. The app side is implemented and tested against a mock server. None of the endpoints below exist on the live server (checked 2026-12-19: no `parts` routes in the app's known contract).
- **Created:** 2026-12-19.
- **Related documents:**
  - `AUTOMOTIVE_DATA_PROVIDERS_RESEARCH.md`: providers, licences, costs.
  - `SMART_VEHICLE_PARTS_IMPLEMENTATION_REPORT.md`: app-side report.
- **App client:** `lib/services/parts_api.dart` (`PartsApi`), on top of `HealthBackendApi.request`.

> **Owner's decision (2026-12-19): free sources only.** The backend must not call any paid provider (TecDoc, Olyslager, MOTOR, paid tiers). The free sources allowed are listed in `AUTOMOTIVE_DATA_PROVIDERS_RESEARCH.md` §21:
> - NHTSA vPIC, including its free offline database;
> - optionally, the NHTSA Recalls API;
> - optionally, the Fixaroo free tier (key on the server; the owner creates the account);
> - the ANKUSI wheel dataset, only after its terms are confirmed in writing.
>
> No free source gives verified fitment or OEM oil specs. So:
> - `parts/fluids/` will return `fluids: []`;
> - `parts/search/` will return parts only with the `user`/`retailer`/`aftermarket` data a free source actually provides.
>
> This is the correct, honest result, and the app already shows it. Paid-provider mentions below are kept only as the shape the contract would take if this decision changes.

This is a **request to the backend team, not an approved contract**. Field names below are exactly what the app sends and parses today. If the backend chooses different names, tell us and we will add a mapping instead of guessing.

---

## 1. Why the backend is required

The app may not:
- hold provider keys (TecDoc, Olyslager, MOTOR, Fixaroo, eBay);
- apply licence rules (caching, redistribution, attribution, AI restrictions);
- call Gemini directly.

So every provider call, licence decision, AI call and multi-tenant check belongs on the server. The app only:
- sends the selected vehicle's identity;
- shows what comes back with its source;
- classifies compatibility again from the fitment records it receives;
- stores the user's own records locally.

## 2. Existing APIs reused (no change needed)

| Existing | Used for |
|---|---|
| `POST auth/*`, session tokens (`SessionHttpClient`) | Authentication on every new endpoint |
| `PUT vehicles/{id}/specs/` | The server already receives the vehicle's engine code, displacement, transmission and so on. The parts service can read them from there |
| `health/vehicles/{vehicle:id}/maintenance…` (health record repository, `MaintenanceRecord` with `type: partReplacement`, `partsReplaced`) | Replacement history is linked to the existing maintenance record. The app creates that record through the existing path |
| `health/vehicles/{id}/assistant/*` | AI questions about parts are sent through the existing assistant with a prompt containing only verified facts |
| `fleets/*`, roles and permissions (`AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md`) | Fleet inventory authorization |
| vPIC (`vpic.nhtsa.dot.gov`) | VIN decoding stays in the app (`VinDecoder`) as before. The server may also use the vPIC offline database |

## 3. Conventions (same as the rest of the API)

- **Base URL:** `HEALTH_API_BASE_URL` (default `https://backend-obd.onrender.com/api`). HTTPS only.
- **Headers:** `Authorization: Bearer <access token>`, `Content-Type: application/json`, `Accept: application/json`. `Idempotency-Key` is sent on create operations.
- **Success envelope:** `{"status": true, "data": …}`.
- **Error envelope:** `{"status": false, "messages": [{"code": "…", "message": "…", "field": "…"}]}`.
- **404 without a `code`** means "route not deployed". The app shows "Parts catalog not active yet" and **no data**. A 404 **with** a code means "resource not found".
- **Dates:** ISO-8601 UTC.
- **Money:** `amount` (number) plus ISO-4217 `currency`. Never converted by the app.

## 4. Data contracts

### 4.1 `DataSource`, required on every part, fitment, price, fluid and spec

```json
{
  "id": "tecdoc",
  "name": "TecDoc",
  "kind": "licensed",
  "url": "https://…",
  "retrievedAt": "2026-12-19T10:00:00Z",
  "cacheAllowed": false,
  "cacheTtlSeconds": 0,
  "attribution": "Data © TecAlliance"
}
```

**`kind` values**

| Value | Meaning | Can make a part "Verified compatible" |
|---|---|---|
| `official` | Vehicle manufacturer data | Yes |
| `licensed` | Licensed catalog | Yes |
| `aftermarket` | The parts maker's own application catalog | Yes |
| `retailer` | Shop or listing data | No |
| `user` | Entered by the user | No |
| `ai` | AI explanation | No |
| `unverified` | Not verified | No |

**Rules**
- `url` must be `https://`. The app drops any other scheme.
- `cacheAllowed: true` lets the app keep the result locally for `cacheTtlSeconds`, or 7 days if unset.
- When `cacheAllowed` is omitted the app stores nothing, so the server decides according to each licence.
- Items without a valid `source` are discarded by the app.

### 4.2 `VehiclePart`

```json
{
  "id": "tecdoc:123456",
  "category": "oil_filter",
  "nameEn": "Oil filter",
  "nameAr": "فلتر الزيت",
  "brand": "MANN-FILTER",
  "numbers": [
    {"value": "…", "kind": "oem", "brand": "Volkswagen"},
    {"value": "…", "kind": "mpn", "brand": "MANN-FILTER"}
  ],
  "supersededNumbers": [{"value": "…", "kind": "oem"}],
  "description": "…",
  "function": "…",
  "specs": [{"label": "Thread", "value": "3/4-16 UNF"}],
  "dimensions": [{"label": "Height", "value": "79", "unit": "mm"}],
  "position": "front axle",
  "quantity": 1,
  "imageUrl": "https://…",
  "prices": [{"amount": 25.0, "currency": "EUR", "source": {…}, "observedAt": "…"}],
  "fitments": [ /* FitmentRecord */ ],
  "sources": [ /* DataSource, at least one */ ],
  "updatedAt": "2026-12-01T00:00:00Z",
  "replacementIntervalKm": 15000,
  "replacementIntervalMonths": 12
}
```

**Number kinds (`numbers[].kind`)**

| Value | Meaning |
|---|---|
| `oem` | Vehicle maker's number |
| `oe` | OE reference |
| `mpn` | Parts maker's number |
| `sku` | Retailer SKU |
| `gtin` | Barcode (EAN/UPC/GTIN) |
| `internal` | Catalog ID |

They must never be mixed.

**Categories (`category`)** — the app's `PartCategory` codes:

| Group | Codes |
|---|---|
| Engine | `spark_plug`, `ignition_coil`, `fuel_injector`, `oil_pump`, `timing_belt`, `timing_chain`, `timing_kit`, `engine_gasket`, `engine_mount`, `drive_belt`, `piston`, `engine_bearing`, `drain_plug_seal` |
| Filters | `oil_filter`, `air_filter`, `fuel_filter`, `cabin_filter`, `transmission_filter` |
| Cooling | `radiator`, `water_pump`, `thermostat`, `cooling_fan`, `expansion_tank`, `radiator_cap`, `coolant_hose` |
| Brakes | `brake_pads`, `brake_discs`, `abs_sensor`, `brake_caliper`, `master_cylinder`, `brake_hose` |
| Electrical | `battery`, `alternator`, `starter`, `fuse`, `relay`, `exterior_bulb`, `interior_bulb`, `switch` |
| Sensors | `o2_sensor`, `maf_sensor`, `map_sensor`, `crank_sensor`, `cam_sensor`, `tps_sensor`, `ect_sensor`, `iat_sensor`, `fuel_pressure_sensor`, `wheel_speed_sensor`, `knock_sensor`, `vss_sensor` |
| Transmission | `transmission_gasket`, `transmission_sensor`, `clutch`, `transmission_mount` |
| Suspension and steering | `shock_absorber`, `strut`, `control_arm`, `ball_joint`, `wheel_bearing`, `tie_rod`, `stabilizer_link`, `bushing` |
| Fuel and exhaust | `fuel_pump`, `fuel_pressure_regulator`, `egr_valve`, `catalytic_converter`, `dpf`, `evap_valve` |

An unknown code is kept as "other" with its original code, so the backend can add categories freely.

### 4.3 `FitmentRecord`, the only basis for compatibility

```json
{
  "make": "Volkswagen", "model": "Golf", "generation": "Golf IV",
  "engineCodes": ["AXP", "BCB"], "displacementL": 1.6, "fuelType": "petrol",
  "yearFrom": 1998, "yearTo": 2004,
  "productionFrom": "1997-08-01", "productionTo": "2004-06-30",
  "transmissionTypes": ["MT"], "transmissionCodes": ["02J"],
  "driveTypes": ["FWD"], "markets": ["eu"], "equipmentCodes": ["1KD"],
  "position": "front axle", "quantity": 1,
  "conditions": [{"ar": "…", "en": "…"}],
  "notCompatible": false,
  "source": { /* DataSource */ }
}
```

- A `null` or omitted constraint means "not constrained by the source". It does not mean "fits everything".
- `notCompatible: true` is an explicit negative record.
- **Return all fitment records relevant to the vehicle**, including negative ones from each source. The app detects conflicts between sources itself.

### 4.4 `FluidSpecification`

```json
{
  "kind": "engine_oil",
  "fluidType": "…",
  "viscosityGrades": ["5W-30"],
  "performanceStandards": ["ACEA C3"],
  "oemApprovals": ["VW 504 00"],
  "capacities": [
    {"liters": 4.5, "kind": "with_filter"},
    {"liters": 4.0, "kind": "without_filter"}
  ],
  "products": [{"brand": "…", "name": "…", "productNumber": "…", "viscosity": "5W-30",
                "claim": "approval", "isOriginal": false, "source": {…}}],
  "intervalKm": 15000, "intervalMonths": 12,
  "severeIntervalKm": 7500, "severeIntervalMonths": 6,
  "mixing": "50/50", "notes": ["…"],
  "filterPartNumber": {"value": "…", "kind": "oem"},
  "applicability": "Engine AXP",
  "source": { /* DataSource */ }
}
```

**`kind` values:** `engine_oil`, `atf`, `mtf`, `cvt`, `dct`, `coolant`, `brake_fluid`, `power_steering`, `differential`, `transfer_case`, `clutch_fluid`, `refrigerant`, `compressor_oil`, `adblue`.

**Capacity `kind` values:**

| Value | Meaning |
|---|---|
| `with_filter` | Engine oil, with filter change |
| `without_filter` | Engine oil, without filter change |
| `service_refill` | Normal transmission service |
| `total` | Dry fill |
| `system` | Whole system |

**Product `claim` values:**

| Value | Meaning | Shown as approved |
|---|---|---|
| `approval` | Official OEM approval, provable by the source | Yes, from `official`, `licensed` or `aftermarket` sources only |
| `meets` | Oil maker claims it meets the spec | No |
| `recommended` | Oil maker's general recommendation | No |

- Never send `approval` for a maker's own claim.
- Never derive approvals from viscosity.
- Never derive coolant type from colour.

### 4.5 `TechSpecEntry`

```json
{"group": "battery", "key": "battery.capacity_ah", "labelAr": "سعة البطارية", "labelEn": "Battery capacity",
 "value": "60", "unit": "Ah", "applicability": "…", "source": { /* DataSource */ }}
```

**Groups:** `engine`, `battery`, `wheels`, `ignition`, `bulbs`, `wipers`, `capacities`, `ac`, `torque`. Torque values come only from official technical references.

### 4.6 `ProviderStatusReport`

```json
{"providerId": "tecdoc", "state": "not_configured", "message": "…"}
```

**`state` values:** `ok`, `no_results`, `not_configured`, `rate_limited`, `timeout`, `error`. The app shows these under "Sources checked" and records them as unsuccessful attempts.

## 5. Required new endpoints

All require authentication. Vehicle-scoped calls must check that the caller owns the vehicle or has fleet access to it (`AccessPolicy`, same as `health/vehicles/{id}`).

### 5.1 `POST parts/search/` — parts for a vehicle

**Request**
```json
{
  "vehicle": {
    "vehicleId": "vehicle:42",
    "vin": "WVWZZZ1JZ2W000001",
    "make": "Volkswagen", "model": "Golf", "modelYear": 2002,
    "catalogManufacturerId": "volkswagen", "catalogModelId": "volkswagen/golf",
    "catalogGenerationId": "…", "generation": "Golf IV", "trim": "…",
    "catalogEngineId": "…", "engineCode": "AXP", "displacementL": 1.6,
    "cylinders": 4, "powerKw": 74, "fuelType": "petrol",
    "transmissionType": "MT", "bodyType": "hatchback", "driveType": "FWD",
    "market": "eu", "catalogVersion": "2026.12.07"
  },
  "category": "oil_filter",
  "query": "optional free text",
  "cursor": null,
  "limit": 20
}
```

**Validation**
- `vehicle.vehicleId` is required and must be accessible to the caller.
- At least `category` or `query` must be present.
- `limit` is 1–50 (default 20).
- `query` is at most 120 characters.
- `vin`, when present, matches `^[A-HJ-NPR-Z0-9]{17}$`.

**Response 200**
```json
{"status": true, "data": {
  "parts": [ /* VehiclePart */ ],
  "providers": [ /* ProviderStatusReport */ ],
  "nextCursor": null
}}
```

**Requirements**
- Match by catalog vehicle key (e.g. TecDoc KType), engine code, VIN or other means. **Never by make, model and year alone.**
- Send providers only what they need. The VIN goes only to a provider that needs it for decoding.
- An empty result is `200` with `parts: []` and an honest `providers` list.

**Errors**

| Status | Code | When |
|---|---|---|
| 422 | `VALIDATION_ERROR` | Invalid request (with `field`) |
| 403 | `VEHICLE_ACCESS_DENIED` | Caller cannot access the vehicle |
| 404 | `VEHICLE_NOT_FOUND` | Vehicle does not exist |
| 429 | `RATE_LIMITED` | Too many requests, plus `Retry-After` |
| 503 | `PROVIDER_NOT_CONFIGURED` | No licensed provider is active. The app shows "Not licensed yet" |
| 502 / 504 | — | Upstream provider failure or timeout |

### 5.2 `GET parts/lookup/?number=&kind=&vehicleId=` — part number lookup and cross-reference

- **`number`** is required, 2–40 characters. The server normalizes it the same way the app does: remove spaces, `-`, `.`, `/`, `_`, uppercase.
- **`kind`** is optional, one of `oem|oe|mpn|sku|gtin`.
- **`vehicleId`** is optional; with it, return fitment records relevant to that vehicle.
- **Response:** the same shape as 5.1 (`parts`, `providers`).
- **Cross-references:** each equivalent part is returned as its own `VehiclePart` with its own numbers and sources. Equivalence comes only from the provider's cross-reference data.
- **GTIN:** reject a bad check digit with `422 INVALID_GTIN`. The app already validates before sending.

### 5.3 `GET parts/{partId}/` — full part details

- **Response:** `{"status": true, "data": {"part": VehiclePart}}`.
- **Unknown id:** `404 PART_NOT_FOUND`.

### 5.4 `POST parts/fluids/` — Oil & Fluids Advisor

- **Request:** `{"vehicle": {…same as 5.1…}}`.
- **Response:** `{"status": true, "data": {"fluids": [FluidSpecification], "providers": [ProviderStatusReport]}}`.
- **Unverified items:** a fluid with no verified spec is **omitted**, not filled in. The app says "No verified spec".

### 5.5 `POST parts/specifications/` — Vehicle Technical Specifications

- **Request:** `{"vehicle": {…}}`.
- **Response:** `{"status": true, "data": {"specifications": [TechSpecEntry], "providers": […]}}`.

### 5.6 `POST parts/recognize/` — photo of a label, oil pack or filter box (Gemini on the server)

**Request**
```json
{"image": "<base64 JPEG/PNG>", "mimeType": "image/jpeg", "purpose": "part_label|oil_container|filter_box", "vehicleId": "vehicle:42"}
```

**Validation**
- Decoded image at most 4 MB (the app already sends at most 1600 px wide, 80% quality).
- `mimeType` is `image/jpeg` or `image/png`.
- `purpose` is from the list above.

**Response**
```json
{"status": true, "data": {"componentType": "oil_filter", "brand": "…", "partNumbers": ["…"], "barcodes": ["…"],
  "labelText": "…", "oilViscosity": "5W-30", "oilSpecifications": ["ACEA C3", "VW 504 00"]}}
```

**Requirements**
- Return only text actually read from the image. Never invent a number.
- Do not store the image after processing unless the user consented.
- The result is **not** proof of compatibility, authenticity or OEM status. The app always passes it through 5.2.

**Errors:** `413 IMAGE_TOO_LARGE`, `415 UNSUPPORTED_MEDIA_TYPE`, `429 RATE_LIMITED`.

### 5.7 Fleet parts inventory (`FleetPartsInventory`)

Inventory is per fleet, enforced by the server with fleet roles:
- **Read:** `viewMaintenance`.
- **Write:** `createMaintenance`. A new `manageInventory` permission is suggested for later.

| Method | Path | Purpose |
|---|---|---|
| GET | `fleets/{fleetId}/parts-inventory/?limit=&offset=&lowStock=true` | List items (page envelope as other fleet lists, with `totalCount`) |
| POST | `fleets/{fleetId}/parts-inventory/` | Create item (`Idempotency-Key`) |
| PATCH | `fleets/{fleetId}/parts-inventory/{itemId}/` | Edit item, with `version` for optimistic concurrency (409 `VERSION_CONFLICT`). *The app does not call this yet* |
| POST | `fleets/{fleetId}/parts-inventory/{itemId}/movements/` | Stock movement: `{"delta": -1, "reason": "…", "vehicleId": "…"}`. The server keeps the movement history and the balance |
| GET | `fleets/{fleetId}/parts-inventory/{itemId}/movements/` | Movement history. *Not used by the app yet* |

**Item schema** (what the app reads):
```json
{"id": "…", "fleetId": "…", "productName": "…", "partNumber": {"value": "…", "kind": "mpn"},
 "brand": "…", "category": "oil_filter", "stock": 12, "minimumStock": 4, "purchasePrice": 18.5,
 "currency": "LYD", "compatibleVehicleIds": ["vehicle:…"], "operations": ["oil_service"],
 "updatedAt": "…", "version": 3}
```

**Low-stock notifications:** server-side, as fleet alerts, when `stock <= minimumStock`.

## 6. Proposed for later (not called by the app yet)

These records are stored **locally** today (per account and vehicle, `VehiclePartsStore`). Server sync would make them follow the user across devices.

| Method | Path | Body |
|---|---|---|
| GET/PUT | `health/vehicles/{vehicle:id}/parts/favorites/` | `FavoritePart[]` (§ `lib/models/parts_records.dart`) |
| GET/POST/PATCH/DELETE | `health/vehicles/{vehicle:id}/parts/shopping-lists/` | `MaintenanceShoppingList` |
| GET/POST/PATCH/DELETE | `health/vehicles/{vehicle:id}/parts/replacements/` | `PartReplacementRecord`, linked by `maintenanceRecordId` to the existing `MaintenanceRecord` |
| POST | `…/parts/replacements/{id}/documents/` | Invoice upload (multipart). The app keeps invoices locally today |

- **Server warranty reminders:** optional. The app already raises `partWarrantyExpiring` locally (30 days or 1,000 km before the end).
- **AI attachment:** a new assistant attachment type `vehicleParts` (inline verified facts and sources) would replace today's prompt text. That is an assistant contract change.

## 7. Logical data model (server)

| Entity | Fields |
|---|---|
| `Provider` | id, name, kind, licence ref, caching rule, ttl, attribution text, AI-use allowed (bool), active |
| `ProviderCall` (usage monitoring) | provider, endpoint, vehicle key hash, status, latency, cost units, timestamp |
| `CatalogVehicle` | provider vehicle key (e.g. KType), make, model, generation, engine code(s), years, production dates, market |
| `VehicleCatalogLink` | DriveScope vehicle → `CatalogVehicle` (1-N). Chosen by VIN, engine code or user confirmation |
| `Part` | id, category, names, brand, numbers (kind, brand), superseded numbers, specs, images (licence), sources |
| `Fitment` | part ↔ `CatalogVehicle` with constraints and source (N-N) |
| `CrossReference` | part ↔ part, with source |
| `FluidSpec` and `FluidProduct` | Per `CatalogVehicle` / engine, with claim type and source |
| `FleetInventoryItem` and `InventoryMovement` | fleet-scoped |

**Relationships:**
- Vehicle 1-N `VehicleCatalogLink`.
- `CatalogVehicle` N-N `Part` through `Fitment`.
- `Part` N-N `Part` through `CrossReference` (OEM ↔ aftermarket).
- Fleet 1-N `FleetInventoryItem` 1-N `InventoryMovement`.

## 8. Caching, licensing and privacy

1. **Cache only what each licence allows.**
   - TecDoc: caching "is not a general right". Default `cacheAllowed: false`.
   - eBay: listing data at most 6 h old.
   - Expose the result to the app through `cacheAllowed` / `cacheTtlSeconds`.
2. **Never pass eBay content to Gemini or any AI** (licence §9.10 / §8.5.2). Mark `Provider.aiUseAllowed`.
3. **Attribution text**, when a licence requires it, goes in `source.attribution`. The app displays it.
4. **Send providers the minimum.** Prefer the catalog vehicle key; send the VIN only when needed; never send the account, email or name.
5. **Isolation.**
   - Per-account isolation for vehicle-scoped data.
   - Per-fleet isolation for inventory.
   - Resource-level checks on every call.
6. **Logs:** do not log full VINs (hash them) or tokens.
7. **Rate limits:**
   - Per account: e.g. 30 parts requests per minute.
   - Per provider: within the contract.
   - `429` with `Retry-After`. The app also limits itself (20 requests, refilling one every 3 s).
8. **Deduplication:** cache identical upstream requests server-side within the allowed TTL. The app already deduplicates in-flight requests.

## 9. Usage and cost management

- Record each provider call (`ProviderCall`) with cost units.
- Daily and monthly quota per provider; alert at 80%.
- Circuit breaker per provider: return `state: "error"` or `"timeout"` quickly instead of hanging. The app times a request out after 25 s.
- Expected costs: see `AUTOMOTIVE_DATA_PROVIDERS_RESEARCH.md` §19. Licensed data is quote-only, and nothing has been contracted.

## 10. Acceptance criteria

1. Every endpoint in §5 responds with the envelopes in §3, and a route that is not deployed is a 404 without a code.
2. Every part, fitment, fluid and spec carries a `source`. Items without one never leave the server.
3. Compatibility data is fitment records, never a pre-computed "compatible" flag and never a percentage.
4. A Golf IV 2002 with engine AXP and one with engine AKL get different oil filter or spark plug fitment results when the provider distinguishes them.
5. Calls for a vehicle the caller cannot access return 403 or 404. Fleet inventory is invisible across fleets.
6. Licence caching rules are reflected in `cacheAllowed` / `cacheTtlSeconds`.
7. `parts/recognize` never returns a number that is not on the image.

## 11. Open questions for the owner and the backend team

1. Which providers will be contracted (TecDoc? Olyslager? MOTOR?), and when?
2. Is caching on the device allowed by the chosen licences, and for how long?
3. Should favourites, shopping lists and replacement history sync to the server (§6)?
4. Should a dedicated `manageInventory` fleet permission be added?
5. Which currency should be the default for Libya (the app defaults new records to `LYD`)?

## 12. Backend implementation status (2026-12-19)

Implemented on the branch `feature/vehicle-parts` with the owner's decisions P1–P7 (free sources only). **Not deployed.** App-facing details: `SMART_VEHICLE_PARTS_FRONTEND_CHANGES.md`.

| Part | Status |
|---|---|
| §5.1, §5.2, §5.3 | Done. Parts come from the fleet stock and the vehicle's maintenance records, with source kind `user` and no fitment |
| §5.4 | Done: always `fluids: []` |
| §5.5 | Done from NHTSA vPIC, by the stored VIN, cached 30 days under a keyed hash |
| §5.6 | Done with Gemini, 10 photos per account and day. Images are not stored |
| §5.7 | Done, without the `manageInventory` permission and without low-stock alerts |
| §6 | Not built |
| §7 | Only stock, movements and the vPIC cache. No catalog tables |
| Fixaroo, ANKUSI | Not used: Fixaroo could not be found, ANKUSI's terms are not confirmed |

Differences: access is `404 VEHICLE_NOT_FOUND`, never `403 VEHICLE_ACCESS_DENIED`; `503 PROVIDER_NOT_CONFIGURED` is never sent, the `providers` list says it instead.

Answers to §11: (1) none, free sources only; (2) the stock and history allow 1 hour, vPIC 30 days; (3) not yet; (4) not added; (5) the server stores the currency it receives and has no default.
