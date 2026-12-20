# CarImagesAPI — backend requirements

From `DRIVING_MODE_3D_REDESIGN_CARIMAGES_API.md` §14. Written 2026-12-20.

**Status: none of this exists on the server yet.** The app side is written and tested against a simulated server. It stays off until the server is ready and the app is built with `GARAGE_MODEL_API=true`. Until then, Driving Mode keeps using the bundled models and makes no request.

The app never talks to CarImagesAPI directly and never holds its key or secret. Only the backend calls the provider.

Provider facts below come from the official pages, read on 2026-12-20: [docs](https://carimagesapi.com/docs), [3D](https://carimagesapi.com/cars-3d), [pricing](https://carimagesapi.com/pricing), [terms](https://carimagesapi.com/terms). Anything marked **(not documented)** must be confirmed with a real key before release.

---

## 1. What to reuse

| Existing | Use here |
|---|---|
| `GET /garage/models/` (proposed in `3D_VIRTUAL_GARAGE_BACKEND_REQUIREMENTS.md` §3) | **Extended**, not duplicated. CarImagesAPI candidates are added to its `models` list |
| `POST /garage/model-requests/` (same file §6) | Unchanged. Still records missing models |
| `garage_models` table (same file §8) | Gains the provider columns in §8 below |
| Envelope `{ "status": true, "data": … }`, error codes, `Retry-After` | Same |
| Accounts and sign-in (live since 2026-12-17) | Every call needs the signed-in user's token, so the provider cannot be used anonymously through us |
| Vehicle specs (`generationId`, `bodyType`, `trim`) | Matching input, already sent by the app |

**No new endpoint is needed for the app.** One optional endpoint is listed in §4 for the 2D photo, and it may stay unbuilt.

## 2. Responsibilities

The backend:

- Calls CarImagesAPI with the key and secret, which live only in its environment (§9).
- Resolves make, model and generation (§6), and never returns the provider's generic placeholder as a match.
- Gets the GLB, checks it, stores a copy while the subscription allows it, and gives the app a URL on our host or a fixed CDN host.
- Signs or renews the URLs it hands out, and says when they expire.
- Enforces the provider's rate limit and our own monthly budget, deduplicates identical lookups, and caches results.
- Records usage per day, for cost and quota (§12).
- Tells the app how long it may keep a copy on the phone (`cacheUntil`), and shortens it when the subscription ends.

The app:

- Matches candidates with its own rules and says honestly how close they are.
- Downloads only over HTTPS from allowed hosts, with no redirects, then checks size, SHA-256 and GLB structure.
- Keeps a copy only until `cacheUntil`, and deletes it on first read after that.
- Never removes or hides a watermark.

## 3. `GET /garage/models/` — added fields

The query is unchanged: `make`, `model`, `year`, `generationId`, `trim`, `bodyType`, `market`. It carries no VIN, vehicle id or user data.

**Auth:** `Authorization: Bearer <user token>`. 401 without it.

A CarImagesAPI candidate in `data.models[]`:

```json
{
  "id": "carimages-volkswagen-golf-mk4-a4-1j",
  "version": "2026-12-20",
  "format": "glb",
  "url": "https://cdn.drivescope.example/garage/carimages/volkswagen/golf/mk4-a4-1j/2026-12-20.glb",
  "sizeBytes": 1375620,
  "sha256": "64 lowercase hex characters, of the exact bytes served",
  "lengthMetres": 4.15,
  "coverage": {
    "kind": "vehicle",
    "make": "Volkswagen",
    "model": "Golf",
    "generationId": "volkswagen/golf/mk4",
    "yearFrom": 1997,
    "yearTo": 2006,
    "bodyType": "hatchback"
  },
  "materialMapping": {},
  "source": "CarImagesAPI",
  "license": { "name": "CarImagesAPI subscription", "attribution": null, "redistributable": false },
  "verification": "approved",
  "publication": "published",
  "provider": {
    "id": "carimagesapi",
    "generation": "MK4/A4/1J",
    "watermarked": true,
    "placeholder": false,
    "generatedFromImage": true,
    "urlExpiresAt": "2026-12-20T15:15:00Z",
    "cacheUntil": "2027-01-19T00:00:00Z",
    "previewUrl": "https://cdn.drivescope.example/garage/carimages/volkswagen/golf/mk4-a4-1j/front34.webp",
    "previewUrls": {
      "silver": "https://…/front34-silver.webp",
      "black": "https://…/front34-black.webp"
    }
  }
}
```

| Field | Required | Rule |
|---|---|---|
| `id` | yes | `[A-Za-z0-9_-]{1,80}`, stable per provider generation |
| `version` | yes | Changes whenever the bytes change. The app deletes old versions |
| `url` | yes | HTTPS, our API host or a host in the app's `GARAGE_CDN_HOST` list. No redirects |
| `sizeBytes`, `sha256` | yes | Of the exact bytes served. The app rejects any difference |
| `lengthMetres` | recommended | Real length, 2–20 m. Provider files have no real units (about 1 long). Without it the app uses a typical length for the body type |
| `coverage.generationId` | yes for an exact or generation match | Our catalogue id, **not** the provider's slug. Without it the app can at best say «تطابق الجيل» |
| `coverage.yearFrom/yearTo` | yes | The provider generation's years |
| `provider.id` | yes | `carimagesapi` |
| `provider.generation` | no | The provider's name for the generation, for display |
| `provider.watermarked` | yes | `true` on the free plan. The app shows a note |
| `provider.placeholder` | yes | `true` if the provider fell back to a generic model. **Better: do not return it at all.** The app drops it either way |
| `provider.generatedFromImage` | yes | `true` for CarImagesAPI 3D. The app then never says «تطابق تام» and treats the model as one piece |
| `provider.urlExpiresAt` | if signed | ISO 8601 UTC. The app asks again after this instead of downloading |
| `provider.cacheUntil` | no | ISO 8601 UTC. While it is in the future the app may keep a copy. Omit it, and the app keeps nothing |
| `provider.previewUrl` | no | 2D photo, original paint, same allowed hosts |
| `provider.previewUrls` | no | Keys only from `silver, black, grey, blue, red, white`. Photos only: the GLB is never recoloured |

A malformed `provider` object makes the app drop the whole candidate.

## 4. Optional: 2D photo only

If you prefer not to put photo URLs in the model list, add:

`GET /garage/models/{id}/preview?color=silver` → `302` to our CDN, or `{ "status": true, "data": { "url": "…", "expiresAt": "…" } }`.

The app does not call this today. Build it only if §3 becomes too heavy.

## 5. Provider calls the backend makes

Base `https://carimagesapi.com`, CDN `cdn.carimagesapi.com`. Every REST call counts as one request against the plan.

| Purpose | Call | Auth |
|---|---|---|
| Makes | `GET /api/v1/makes` | `?api_key=` + header `X-Api-Secret` |
| Make check | `GET /api/v1/makes/{slug}` (404 if unknown) | same |
| Models of a make | `GET /api/v1/makes/{make}/models` → `year_start`, `year_end`, `generation_count` | same |
| Generations | `GET /api/v1/makes/{make}/models/{model}` → `generations[]` with `slug`, `name`, `year_start`, `year_end`, `body_type`, `views`, `images` | same |
| 2D photo of a generation | `GET /api/v1/vehicles/{make}/{model}/{gen}/image?view=&size=` (400 bad view, 404 view not generated) | same |
| 3D model of a generation | `GET /api/v1/vehicles/{make}/{model}/{gen}/model?redirect=0` → JSON with the model URL and watermark/fallback flags **(field names not documented)** | `api_key` + `api_secret`, both required |
| Signed photo URL | `GET /api/v1/signed-url` or `POST /api/v1/signed-urls` (up to 50) | `api_key` + secret |

**Do not use** `GET /api/v1/search/vehicles` or `POST /api/v1/signed-model-urls`. They appear only in the site's own page and loader code, not in the documentation.

Signing, when you build URLs yourself (`/image`): take all query parameters except `sig`, sort by key, URL-encode as `k=v&…` (RFC 3986), `sig = HMAC-SHA256(api_secret, canonical)` in lowercase hex, `expires` is a Unix time. The documented example uses 300 s.

## 6. Matching workflow

1. **Normalise our vehicle:** make, model, year, our `generationId`, body type.
2. **Make:** look up the slug in a cached copy of `GET /api/v1/makes` (refresh weekly). Unknown → no provider candidate.
3. **Model:** from a cached `GET /api/v1/makes/{make}/models`. Compare with our catalogue's model names, **not** with fuzzy search alone. Keep a reviewed mapping table (`provider_model_map`) for names that differ (for example «Golf IV» vs «Golf»).
4. **Generation:** from `GET /api/v1/makes/{make}/models/{model}`:
   - our `generationId` is mapped to a provider slug → use it;
   - otherwise the generation whose `year_start…year_end` contains the year, and whose `body_type` agrees;
   - several fit, or none → return the closest one with its real years. The app will mark it «تقريبي» and ask the user.
   - Never let the provider "pick the closest" silently and present the result as the asked generation.
5. **Model file:** `…/{gen}/model?redirect=0`. If the flags say fallback or placeholder, return nothing. If the flags cannot be read, treat it as a fallback.
6. **Verify:** download it, compute SHA-256 and size, and check it with the app's rules (`3D_VEHICLE_ASSET_SPECIFICATIONS.md`: GLB 2.0, no external URIs, ≤ 24 MB, ≤ 400 k triangles). Refuse Draco or KTX2.
7. **Store and serve** (§7), then return the record (§3).
8. **Cache the lookup** (§10).

The app then compares years, generation and body. «تطابق تام» is impossible for these models by design, because `generatedFromImage` always adds a difference.

## 7. Files, signed URLs, expiry

- Store the GLB on our storage while the plan allows it ([pricing FAQ](https://carimagesapi.com/pricing): caching on your servers is allowed and recommended while the subscription is active). Serve it from our CDN with `Content-Length` equal to `sizeBytes`.
- One path per `version`; never overwrite.
- If our CDN links are public, `urlExpiresAt` may be omitted. If they are signed, sign with our own CDN key for `CARIMAGES_SIGNED_URL_TTL_SECONDS` (default 900 s) and set `urlExpiresAt`.
- The app treats `403` and `410` from the file host as «expired», asks `GET /garage/models/` again once, and then shows «انتهت صلاحية رابط المجسّم».
- Serving the provider's CDN URL directly is possible: add `cdn.carimagesapi.com` to the app's `GARAGE_CDN_HOST`. It is not recommended, because the provider's URL and its watermark state may change without a version change.

## 8. Data

```
garage_models        + provider, provider_make, provider_model, provider_generation,
                       watermarked, generated_from_image, fetched_at, cache_until
provider_model_map   provider, our_make, our_model, our_generation_id,
                     provider_make, provider_model, provider_generation, reviewed_by, reviewed_at
provider_usage       provider, day, endpoint, requests, errors_429, errors_4xx, errors_5xx
provider_lookups     provider, query_hash, result_json, fetched_at, expires_at
```

Store no VIN and no user id in these tables.

## 9. Configuration and credentials

Backend environment only. The names are in `.env.example`.

| Variable | Secret | Purpose |
|---|---|---|
| `CARIMAGES_ENABLED` | no | Master switch. `false` → `GET /garage/models/` returns only our own models |
| `CARIMAGES_API_BASE_URL` | no | `https://carimagesapi.com` |
| `CARIMAGES_CDN_HOST` | no | `cdn.carimagesapi.com`, for outbound allow-listing |
| `CARIMAGES_API_KEY` | **yes** (keep it server-side; the provider's terms §8 forbid exposing keys publicly) | `ci_…` from the dashboard |
| `CARIMAGES_API_SECRET` | **yes** | HMAC signing and REST/3D access |
| `CARIMAGES_PLAN` | no | `free`, `pro_cars`, `pro_combined`, `business`. Decides `watermarked` and formats |
| `CARIMAGES_RATE_LIMIT_PER_MINUTE` | no | Default 50 (free plan limit is 60/min) |
| `CARIMAGES_MONTHLY_BUDGET` | no | Default 4,500 (free plan: 5,000/month) |
| `CARIMAGES_SIGNED_URL_TTL_SECONDS` | no | Default 900 |
| `CARIMAGES_CACHE_UNTIL` | no | Last day of the paid period. Empty = phones keep nothing |

- Read the secret from the host's secret manager. Never log it, never return it, and never put it in an error message.
- Rotation: create a new key in the dashboard, update the two variables, restart, then revoke the old one. The app needs no change and no new build.
- Outbound requests go to `carimagesapi.com` and `cdn.carimagesapi.com` only.

## 10. Rate limits, deduplication, caching

| Rule | Value |
|---|---|
| Our limit towards the provider | `CARIMAGES_RATE_LIMIT_PER_MINUTE`, shared by all server instances (Redis or the database) |
| Monthly budget | Stop calling at `CARIMAGES_MONTHLY_BUDGET`; serve cached results only |
| Same lookup in flight | One provider call, others wait for it |
| Lookup cache (make/model/generation lists) | 7 days |
| Result per vehicle query | 24 hours, `Cache-Control: max-age=3600` + `ETag` to the app |
| Stored GLB and photos | Until `CARIMAGES_CACHE_UNTIL`; delete when the plan ends (terms §10) |
| Provider 429 | Back off for its `Retry-After`, or 60 s; return the cached result or none, never an error to the app |
| Per user towards us | 30 `GET /garage/models/` per hour; 429 + `Retry-After` above that |

The app sends one `GET /garage/models/` when the selected vehicle changes, and again only to renew an expired link. It never sends one per frame, per reading or per camera move.

## 11. Errors

| Situation | Backend | App shows |
|---|---|---|
| Provider has no such make or model | Empty provider candidates | Bundled body-type model, «شكل تقريبي» |
| Only a placeholder model | Omit it | Same |
| Different generation only | Return it with its real years | «تقريبي»: asks the user first |
| Provider 401/403 (bad key, plan) | Log, alert the owner, return our models only | Nothing breaks |
| Provider 429 or budget reached | Cached result or none | Same |
| Provider 5xx or timeout (10 s) | Cached result or none | Same |
| Our endpoint 401 | — | «فهرس المجسّمات يرفض الوصول» and the bundled model |
| Our endpoint 429 | `Retry-After` | «بلغ فهرس المجسّمات حد الطلبات مؤقتاً» |
| File host 401 | — | «رُفض تنزيل المجسّم» |
| File host 403/410, or `urlExpiresAt` passed | — | Renews once, then «انتهت صلاحية رابط المجسّم» |
| File host 429 | — | «بلغ المزوّد حد الطلبات» |
| No internet | — | Allowed cached copy, else the bundled model and «فهرس المجسّمات غير متاح بلا إنترنت» |

## 12. Monitoring and cost

- Count provider requests per day and endpoint (`provider_usage`). Alert at 80 % of the monthly budget.
- Expected request use: about 4 provider calls the first time a vehicle generation is seen (models, generations, model, one photo), and close to 0 afterwards thanks to caching. 5,000 requests a month covers roughly 1,000 new generations.

| Plan (pricing page, 2026-12-20, excl. VAT) | Price | Requests | 3D |
|---|---|---|---|
| Free | $0, no card | 5,000/month, 60/min | Watermark baked into the model, WebP only |
| Pro Cars | $490/year, or $49 monthly (the plan card shows $41) | 25,000/month | Clean 2D and 3D, PNG/JPG/WebP, transparent PNG |
| Pro Combined | $828/year, or $83 monthly | 25,000/month | Cars, motorcycles, 3D |
| Business | $1,490/year, or $149 monthly | Unlimited | Same, priority support |
| Enterprise | On request | — | SLA, custom paints |

Overage billing is not documented. **No plan is to be bought without the owner's approval.**

## 13. Licence compliance

From the [terms](https://carimagesapi.com/terms) (last updated 6 May 2026):

- The licence is non-exclusive, non-transferable, revocable, for use in our own applications, and only while a subscription is active.
- Do not redistribute the assets as a library or dataset, resell or sublicense them, bulk-download beyond normal use, or build a competing product.
- Delete cached copies when the subscription ends: set `CARIMAGES_CACHE_UNTIL` to the end date, so phones delete theirs too.
- Free-plan 3D models have the watermark in the mesh. Do not remove, cover or crop it. The app does not touch textures.
- The terms do not mention 3D models, mobile apps, attribution or recolouring. Ask the provider in writing before a store release (see `CARIMAGES_API_SETUP_GUIDE.md` §9).
- The terms are under French law (Grenoble courts).

## 14. Security

- Key and secret only in the backend environment.
- `GET /garage/models/` requires the user's token, and is rate limited per user.
- Outbound calls only to the provider's two hosts, with a 10 s timeout and a 30 MB response limit.
- Validate every file before storing it. Store only what passed.
- Return no provider error text to the app.

## 15. Integration testing

| Test | How | Expected |
|---|---|---|
| Key works | `GET /api/v1/makes?api_key=…` with `X-Api-Secret` | 200 and `total` around 200 |
| Wrong secret | same with a wrong secret | 401 or 403, logged without the secret |
| Coverage | `GET /api/v1/makes/{make}/models/{model}` for Hyundai Sonata, Kia Sportage, Toyota Camry, Volkswagen Golf, BMW 3 Series, Mercedes-Benz C-Class | Generations with years. Record which have 3D |
| 3D flags | `…/{gen}/model?redirect=0` for the Golf Mk4 | Document the real field names for the URL, watermark and fallback, then update §6 step 5 |
| Placeholder | `…/model` for a car the provider does not have | Flag detected; nothing returned to the app |
| Our endpoint | `GET /garage/models/?make=Volkswagen&model=Golf&year=1999&bodyType=hatchback` as a signed-in user | A record as in §3, `sha256` equal to the stored file |
| Expiry | Set TTL to 30 s, wait, download | 403 or 410; the app renews once |
| Rate limit | 70 calls in a minute | The backend stops at its own limit; no provider 429 |
| Plan end | Set `CARIMAGES_CACHE_UNTIL` to yesterday | `cacheUntil` in the past; phones delete their copies on next open |
| App | Build with `--dart-define=GARAGE_MODEL_API=true --dart-define=GARAGE_CDN_HOST=<cdn host>` and open «وضع القيادة» | Match chip «تطابق الجيل», provider note, watermark note |

These need a real key, so they were not run.

---

## 16. Backend implementation status (2026-12-20)

Built on the branch `feature/garage-models` with the owner's decisions G1–G7. **Not deployed, and off** until `CARIMAGES_ENABLED=true` and a key are set. App-facing details: `GARAGE_MODELS_FRONTEND_CHANGES.md`.

| Part | Status |
|---|---|
| §3 | Done. Not sent: `lengthMetres`, `previewUrl`, `previewUrls` |
| §4 | Not built |
| §5 | Done for makes, models, generations and the 3D model. The secret goes in `X-Api-Secret`, and also as `api_secret` on the 3D call. Signed photo URLs are not used |
| §6 | Done. The provider's docs name the flags `watermarked` and `fallback`, but not the URL field. The server takes the model only if the reply has exactly one https link on the provider's hosts, and `fallback` is `false`. Confirm with the §15 "3D flags" test |
| §7 | Files are stored in MongoDB and served from our API host, with links signed for `CARIMAGES_SIGNED_URL_TTL_SECONDS`. A replaced version answers `410` |
| §8 | Collections `garageModels`, `garageModelChunks`, `providerModelMaps`, `providerUsages`, `providerLookups`. No VIN, no user id |
| §9 | All settings in `.sample.env`, plus `CARIMAGES_STORAGE_LIMIT_MB` (default 200). `CARIMAGES_API_BASE_URL` may only point to `https://carimagesapi.com` |
| §10 | Done. `Cache-Control` is `private, max-age=390`, not 3600, so a cached list never holds an expired link. The 80 % alert is a server log line (`carimages.budget_warning`) |
| §11 | Done |
| §12 | Usage per day and endpoint. File downloads are counted apart and not against the budget |
| §13 | `CARIMAGES_CACHE_UNTIL` in the past deletes every stored copy on the server |
| §15 | Not run: there is no key |

`provider_model_map` is filled by hand in MongoDB Atlas, one document per mapping, until an admin panel exists.
