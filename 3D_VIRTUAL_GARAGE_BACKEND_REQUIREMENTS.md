# 3D Virtual Garage — backend requirements

**Status:** none of these endpoints exists. The garage works without them, using the bundled models. The app's calls are written, tested with a simulated server, and switched off (`GARAGE_MODEL_API`).

Nothing on the server was changed. This document is a proposal for approval.

## 1. What exists and can be reused

| Existing | Use |
|---|---|
| Vehicle endpoints | Make, model, year, VIN. Unchanged |
| `PUT /vehicles/:id/specs/` (proposed in `VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md`) | Generation, trim and body type for matching |
| Response format `{ "status": true, "data": … }` and its error codes | Same here |
| Retry, `Idempotency-Key` and timeout rules of `HealthBackendApi` | Same here |
| Vehicle image upload | Same storage approach |
| Assistant, fault and maintenance endpoints | The garage uses them through the app; no change |

**There are no user accounts today.** Ownership checks for saved looks (§5) need authentication first.

## 2. Order of work

1. Model library: §3 and §4 — enough to show real-make models.
2. Missing-model requests: §6.
3. Saved looks: §5, after accounts exist.
4. AI generation: §7, after a cost decision.

## 3. Model library

### `GET /garage/models/`

Returns the candidates for one vehicle. The app decides between them.

| Query | Required | Example |
|---|---|---|
| `make`, `model` | yes | `Toyota`, `Camry` |
| `year` | no | `2023` |
| `generationId`, `trim`, `bodyType`, `market` | no | catalogue ids and codes |

The app never sends a VIN, vehicle id or user data here. Do not log more than the query.

```json
{
  "status": true,
  "data": {
    "models": [
      {
        "id": "toyota-camry-xv70-sedan",
        "version": "1.0.0",
        "format": "glb",
        "url": "https://cdn.example.com/garage/toyota-camry-xv70-sedan/1.0.0.glb",
        "thumbnailUrl": "https://…",
        "sizeBytes": 2810000,
        "sha256": "64 lowercase hex characters",
        "coverage": {
          "kind": "vehicle", "make": "Toyota", "model": "Camry",
          "generationId": "…", "yearFrom": 2018, "yearTo": 2024,
          "bodyType": "sedan", "trims": ["SE", "XSE"], "markets": ["na"]
        },
        "materialMapping": {},
        "source": "Vendor",
        "license": { "name": "…", "attribution": null, "redistributable": true },
        "verification": "approved",
        "publication": "published"
      }
    ]
  }
}
```

- Return published models, and those in `review` so the app can say one is coming. Never return rejected ones. A model in review needs no working `url` access.
- At most 20. No match: an empty list, not 404.
- Match make and model without regard to case, spaces or punctuation.
- Cache: `Cache-Control: max-age=3600` with an `ETag`.

`thumbnailUrl` is for the administration panel; the app ignores it today.

### Matching

The app's rules (`GarageModelMatcher`), for reference:

1. **Exact:** generation, year, body, trim and market are all known and equal.
2. **Generation:** same generation and body, with a small or unconfirmed difference.
3. **Approximate:** anything else of the same model, or a generic body. Needs the user's approval.
4. **Under review**, then **unavailable**.

The generation id is stronger than the year, because generations overlap between markets. Facelifts should be separate `generationId`s.

## 4. Files and CDN

- HTTPS on the API host or one fixed CDN host. The app refuses other hosts and all redirects.
- One path per version; never overwrite. `Cache-Control: public, max-age=31536000, immutable`.
- `Content-Length` must equal `sizeBytes`; the app stops a longer download.
- If a licence forbids public links, use signed links valid for a few minutes. Their host must not change.
- Limits and rules: `3D_VEHICLE_ASSET_SPECIFICATIONS.md`. Validate on upload as well.

**Versions.** A new file means a new `version`. The app then downloads it and deletes the old one. To withdraw a model, unpublish it; phones keep their cached copy until it is replaced, so a licence that ends needs a short `DELETE` list, which the app does not support yet.

## 5. Saved looks (needs accounts)

`GET` and `PUT /garage/vehicles/:vehicleId/settings/`

```json
{
  "revision": 4,
  "updatedAt": "2026-12-16T15:00:00Z",
  "look": {
    "paint": "#1F4E9E", "paintFinish": "pearl",
    "rim": "#15171A", "rimFinish": "matte", "rimDesign": 2, "wheelInches": 19,
    "glassOpacity": 0.7, "interior": null, "seat": "#6B3F25", "seatMaterial": "leather"
  },
  "environment": "black_studio",
  "actualInterior": "#1B1C1F",
  "actualWheelInches": 18,
  "accepted": ["generic-sedan"],
  "declined": []
}
```

- Same fields as `GarageStore` on the phone. Values: `GarageLook` in `lib/models/garage_model.dart`.
- `PUT` sends the `revision` it read. If the server has a newer one, answer `409` with it; the app keeps the newest `updatedAt`.
- **Never copy a look into the vehicle's details.** It is decoration.
- The vehicle must belong to the caller; otherwise `404`, not `403`, so ids cannot be probed.

The app stores these locally and has no sync code yet.

## 6. Missing models

### `POST /garage/model-requests/`

Body: the query fields of §3 as text. Header: `Idempotency-Key`, equal for equal vehicles.

Answer `202` with `{ "status": true, "data": { "requestId": "…", "state": "received" } }`.

- Count identical requests together; show administrators the count, not who asked.
- Limit: 10 per device per day, then `429` with `Retry-After`.

## 7. AI generation

Only on the server, only after the owner approves a budget. The app never calls a provider.

1. An administrator starts a job from a request, with photos that may be used for this purpose.
2. The server calls the provider, waits, and **copies the result at once** (Meshy keeps files 3 days).
3. The server reduces the mesh, checks it, and splits and names its parts. A generated car is usually one piece, so doors will not open.
4. It enters the library as `review`.
5. A person compares it with photos, checks rights, and approves or rejects it.

Controls: a monthly limit in money, a limit per administrator, a job log with cost, and a stop switch. User photos must not go to a provider without clear consent.

## 8. Data

```
garage_models         id, version, coverage…, size_bytes, sha256, storage_key,
                      material_mapping, source, license_id, verification,
                      publication, created_by, reviewed_by, reviewed_at
                      unique (id, version); index (make_key, model_key)
garage_licenses       id, name, text, source_url, attribution, purchased_at,
                      expires_at, redistributable, document_key
garage_requests       id, make, model, year, generation_id, trim, body_type,
                      market, count, state, model_id
garage_jobs           id, request_id, provider, state, cost, started_by, error
garage_settings       user_id, vehicle_id, revision, updated_at, data
garage_audit          actor, action, target, at
```

Keep five things apart: vehicle details, models, users' looks, matching and review, and download counts.

## 9. Access

| Action | Who |
|---|---|
| Read published models | App |
| Send a request | App, rate limited |
| Read and write looks | The vehicle's owner |
| Upload, edit, review | Garage administrator |
| Publish | An administrator other than the uploader |
| Start AI jobs | Administrator with budget permission |

## 10. Errors

| Code | Meaning | App |
|---|---|---|
| 400, 422 | Bad request | Uses the bundled model |
| 401, 403 | Not allowed | Same |
| 404 | Endpoint or file missing | Same; for a file, «الخادم لم يقدّم المجسّم» |
| 409 | Newer look on the server | Keeps the newest (planned) |
| 429 | Too many | Waits for `Retry-After` |
| 5xx | Server fault | Retries, then the bundled model |

A failure of the list never blocks the garage.

## 11. Administration panel

None exists in this project. It should allow:

- Upload a model; see the result of the automatic checks, its size and its parts.
- Preview it with the app's own engine (`assets/virtual_garage/engine.html`).
- Set make, model, generation, years, trims, markets, body type and material mapping.
- See what the file supports: parts, materials, animations, markers.
- Keep licences, with a warning 60 days before one ends.
- Review: approve, reject with a reason, publish, unpublish, versions.
- See requests for missing models, most wanted first.
- Start and follow AI jobs; see spending against the limit.
- Manage scenes (`environments.json` has the format). The app reads scenes from its own files today.
- See downloads and traffic per model.

## 12. Security

- Provider keys only on the server, in its secret store.
- Treat every uploaded file as hostile: check it in a separate process with memory and time limits.
- Re-check size and checksum on the server; do not trust the uploader's values.
- Serve files with `Content-Type: model/gltf-binary` and `X-Content-Type-Options: nosniff`.
- Do not store the VIN in garage tables. Delete a vehicle's garage settings with the vehicle.

## 13. Costs

Prices seen on the providers' pages on 2026-12-16. Confirm them before any decision.

| Item | Cost |
|---|---|
| Storage and traffic | Small: a 3 MB model downloaded 10,000 times is 30 GB. Price depends on the host |
| Car Image | From $59/month, plus $5 per vehicle and colour |
| Meshy | API needs a plan from $20/month (1,000 credits); 20–35 credits per model |
| Tripo | $0.20–$1.10 per model, plus extras |
| Licensed models | About $93–$195 per car at one specialist store (from search results, not confirmed) |
| Review work | The larger cost: preparing and checking each model by hand |

## 14. Configuration

Server: storage and CDN credentials, provider keys, monthly limit, administrator roles.
App: `GARAGE_MODEL_API=true`, and `GARAGE_CDN_HOST` if files are not on the API host. No secrets.

---

## 15. Backend implementation status (2026-12-20)

Built on the branch `feature/garage-models` with the owner's decisions G1–G7. **Not deployed.**

| Part | Status |
|---|---|
| §3 | Done. Our own library is empty; CarImagesAPI adds candidates when switched on |
| §4 | Files are served from our API host through signed links; no separate CDN |
| §5 | Not built: the app has no sync code yet |
| §6 | Done, 10 per account and day (not per device: every request is signed in) |
| §7, §11 | Not built: AI generation needs a budget, and there is no admin panel |
| §8 | `garageModels`, `garageModelChunks` and `garageModelRequests`. `garage_licenses`, `garage_jobs`, `garage_settings` and `garage_audit` are not created |
| §12 | Every stored file is checked first: GLB 2.0, ≤ 24 MB, ≤ 400,000 triangles, no external files, no Draco or KTX2 |
