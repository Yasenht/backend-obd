# 3D Garage Models — Changes Required in the App

Reply to `CARIMAGES_API_BACKEND_REQUIREMENTS.md` and `3D_VIRTUAL_GARAGE_BACKEND_REQUIREMENTS.md`. Paths, fields and codes follow those files. This file lists only what differs or what the app must know.

> **Not deployed yet.** Implemented and tested on a test machine, with a simulated CarImagesAPI. No real CarImagesAPI request has been made, because no account exists yet. Even after deployment the provider stays off until the owner sets `CARIMAGES_ENABLED=true` with a key.

## 1. Summary

| # | Subject | App work |
|---|---|---|
| 1 | `GET /garage/models/` and `POST /garage/model-requests/` exist | Build with `GARAGE_MODEL_API=true` once deployed |
| 2 | Model files are served from **our API host** | **No `GARAGE_CDN_HOST` needed** |
| 3 | `Cache-Control` is `private, max-age=390`, not `max-age=3600` | Check (section 3) |
| 4 | `coverage.generationId` only for generations checked by a person | None: the app then shows «تقريبي» |
| 5 | `lengthMetres`, `previewUrl`, `previewUrls` are never sent | None: the app uses its typical length |
| 6 | Our own model library is empty | None |
| 7 | Saved looks (§5 of the garage file) are not built | None: the app has no sync code |

## 2. A CarImagesAPI candidate

As in §3 of the CarImagesAPI file, with these values:

| Field | Value |
|---|---|
| `id` | `carimages-<make>-<model>-<generation>` from the provider's names, for example `carimages-volkswagen-golf-mk4-a4-1j` |
| `version` | `YYYY-MM-DD-<8 hex>`. A new value means new bytes |
| `url` | `https://<API host>/api/garage/files/<id>/<version>.glb?expires=…&sig=…` |
| `coverage` | `make` and `model` exactly as the app sent them (our catalogue's names, not the provider's). `kind`, `yearFrom`, `yearTo`, `bodyType` from the provider. No `trims` or `markets` |
| `coverage.generationId` | Only when a person has mapped our generation to the provider's. Otherwise absent |
| `verification`, `publication` | Always `approved` and `published` |
| `provider.watermarked` | `true` unless the provider says `false` |
| `provider.placeholder` | Always `false`: placeholders are never returned |
| `provider.urlExpiresAt` | Always present |
| `provider.cacheUntil` | Only while the owner has set an end date. Absent: keep no copy |

The provider decides the generation by the mapping, else by body and years. When nothing fits, the closest generation is returned with its real years.

## 3. List answer

- At most one CarImagesAPI candidate per vehicle. An unknown car is `200` with `models: []`.
- `ETag` is sent. With `If-None-Match` the answer is `304` with no body.
- `Cache-Control: private, max-age=390`. Links stay the same for half their 15-minute life, so a cached answer never holds an expired link. A longer `max-age` would.
- A provider problem (refused key, limit reached, outage, placeholder) is never an error: the candidate is just missing.

## 4. Errors

| Request | Answer | App |
|---|---|---|
| No token or an expired one | `401 UNAUTHENTICATED` | «فهرس المجسّمات يرفض الوصول» |
| Missing or wrong `make`, `model`, `year` and so on | `422 INVALID_REQUEST`, `field` names it | Bundled model |
| More than 30 lists in an hour | `429 RATE_LIMITED`, `Retry-After` | «بلغ فهرس المجسّمات حد الطلبات مؤقتاً» |
| File link expired or changed | `403 FORBIDDEN` | Renew once |
| File link valid, but the version was replaced or withdrawn | `410` | Renew once |

The file answer has `Content-Type: model/gltf-binary`, `Content-Length` equal to `sizeBytes`, `X-Content-Type-Options: nosniff`, and `ETag` with the SHA-256. There are no redirects.

## 5. Missing models

`POST /garage/model-requests/` with the query fields as text in the body. Answer `202 { "requestId": "…", "state": "received" }`.

- The same `Idempotency-Key` returns the same answer and counts once.
- Identical vehicles from different people share one `requestId` and are counted together. Who asked is not stored.
- At most 10 per account and day. The garage file says per device; every request now carries an account.

## 6. What the server checks before offering a file

GLB 2.0; at most 24 MB and 400,000 triangles; no external files; no Draco and no KTX2. A file that fails is not stored and not offered. The app should still run its own checks.
