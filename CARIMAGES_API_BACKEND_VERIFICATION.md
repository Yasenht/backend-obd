# Driving Mode 3D models — backend verification

For the backend developer. Written 2026-12-20 by the app side, after the owner tested Driving Mode and still saw the bundled body-type shapes instead of his car.

Read with `CARIMAGES_API_BACKEND_REQUIREMENTS.md` (the full contract). This file is the checklist that proves the flow works end to end, and tells us which side to fix.

---

## 1. What the app side observed

| Check (2026-12-20, from outside, no login) | Result | Meaning |
|---|---|---|
| `GET https://backend-obd.onrender.com/api/garage/models/?make=Volkswagen&model=Golf&year=1999` | `401 UNAUTHENTICATED` | Route exists and requires login ✔ |
| `GET …/api/garage/files/test-model/model.glb` | `403 FORBIDDEN` | Route exists; refuses without a valid token or signature |
| Route table in the server's startup log, 2026-12-20 14:48 | `garage.listModels GET /api/garage/models`, `garage.requestModel POST /api/garage/model-requests`, `garage.file GET /api/garage/files/:modelId/:file` | Deployed today |
| Render logs, last 30 days, any garage request | **None found** | Render keeps no request logs for this service, and the garage routes write no app log line. We cannot see what they return (§6 asks for logging) |
| The server's actual JSON reply | **Not seen** | Needs a signed-in account; the app side has none |

Fixed in the app on 2026-12-20 (before this, the app could not have shown a CarImagesAPI model):

1. The catalog request was **off** by default. It is now on.
2. Model files were downloaded **without** the user's token. Now the token is sent to the API host, so `/api/garage/files/…` gets `Authorization: Bearer …`.
3. Relative file links (`/api/garage/files/…`) used to be dropped. They are now completed with the API host.
4. A list in `data` (not only in `data.models`) is accepted.

So the next question is only what the server returns. §3–§5 say exactly what the app needs, and §7 gives a tool that checks it.

## 2. The request the app sends

```
GET /api/garage/models/?make=Volkswagen&model=Golf&year=1999&generationId=volkswagen%2Fgolf%2Fmk4&bodyType=hatchback
Accept: application/json
Authorization: Bearer <user access token>
```

- **Path:** has a trailing slash (`/garage/models/`). Your router already answers it; keep it that way.
- **Query:** `make`, `model`, `year`, `generationId`, `trim`, `bodyType`, `market`. Any of the last five may be missing. Never a VIN, vehicle id or user id.
- **When:** once when the selected vehicle opens in Driving Mode or changes, and once more only to renew an expired file link. Never per frame or reading.
- **Values:** `make` and `model` are exactly what the user's vehicle record holds (from our catalogue), for example `Volkswagen` / `Golf`, `Mercedes-Benz` / `C-Class`. `bodyType` is one of `sedan hatchback liftback wagon coupe convertible roadster suv crossover pickup van minivan truck bus`.

## 3. The reply the app needs

```json
{
  "status": true,
  "data": {
    "models": [
      {
        "id": "carimages-volkswagen-golf-mk4",
        "version": "2026-12-20",
        "format": "glb",
        "url": "https://backend-obd.onrender.com/api/garage/files/carimages-volkswagen-golf-mk4/model.glb",
        "sizeBytes": 1375620,
        "sha256": "<64 lowercase hex of the exact bytes that url serves>",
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
        "source": "CarImagesAPI",
        "license": { "name": "CarImagesAPI subscription" },
        "verification": "approved",
        "publication": "published",
        "provider": {
          "id": "carimagesapi",
          "generation": "MK4/A4/1J",
          "watermarked": true,
          "placeholder": false,
          "generatedFromImage": true
        }
      }
    ]
  }
}
```

**The app silently drops a record** (the user then sees the bundled shape) when any of these is true. They are checked in this order:

| # | Rule | Typical mistake |
|---|---|---|
| 1 | `format` must be `"glb"` | `"gltf"`, missing |
| 2 | `id` matches `[A-Za-z0-9_-]{1,80}` | contains `/` or `.` |
| 3 | `version` matches `[A-Za-z0-9_.-]{1,32}` | missing, or a number instead of a string |
| 4 | `coverage` has `make` + `model` (or `kind: "bodyType"` + `bodyType`) | `coverage` missing, or make/model only at the top level |
| 5 | `sizeBytes` > 0 (a number) | missing, or a string |
| 6 | `sha256` = 64 hex characters | missing, base64, or an MD5 |
| 7 | `license.name` present | `license` missing |
| 8 | `source` present | missing |
| 9 | `url` is `https://…`, or a path starting with `/` | `http://`, or a CarImagesAPI page URL |
| 10 | `provider.id` matches `[a-z0-9_-]` when `provider` is present | `"CarImagesAPI"` (capitals) |
| 11 | The file host is the API host, or one passed at build time in `GARAGE_CDN_HOST` | `cdn.carimagesapi.com` without telling the app |

**Then matching** decides whether it is shown and with what label:

- `coverage.make` and `coverage.model` must equal the query's `make` and `model` after normalising (case, accents, spaces and punctuation are ignored). `VW` ≠ `Volkswagen`, and `Golf IV` ≠ `Golf`. **Use our catalogue's names, not the provider's.**
- `coverage.generationId` should be **our** catalogue id (the one the app sends), not the provider's slug. Without it, the result is «تطابق الجيل» only if the year is inside `yearFrom…yearTo`; otherwise it is «تقريبي», which asks the user first.
- `verification: "approved"` and `publication: "published"` are required to be shown.
- `provider.placeholder: true` is never shown. Better not to return it at all.

## 4. The file download

The app requests `url` exactly like this:

```
GET /api/garage/files/carimages-volkswagen-golf-mk4/model.glb
Accept: model/gltf-binary,application/octet-stream
Authorization: Bearer <user access token>      ← only when the host is the API host
```

It needs:

- **`200` with the bytes.** No redirect: a `301/302` to the provider's CDN is refused. Stream the file yourself, or give a direct URL on an allowed host.
- **Exactly `sizeBytes` bytes**, whose SHA-256 equals `sha256`. Compute both from the stored file, not from the provider's metadata.
- **GLB 2.0**, ≤ 24 MB, ≤ 400,000 triangles, no external files, **no Draco or KTX2**.
- **How the app reads other answers:** `401` → «رُفض تنزيل المجسّم». `403` or `410` → treated as an expired link: the app asks `/garage/models/` once more, then shows «انتهت صلاحية رابط المجسّم». `429` → «بلغ المزوّد حد الطلبات». Anything else → «الخادم لم يقدّم المجسّم».

**Today `/api/garage/files/…` answers `403` without a token.** Please confirm it answers `200` **with** a normal user token. If it expects a signature instead (`?expires=…&sig=…`), put the full signed link in `url` and its expiry in `provider.urlExpiresAt`.

## 5. Backend → CarImagesAPI

Only the server calls `https://carimagesapi.com`, with `CARIMAGES_API_KEY` and `CARIMAGES_API_SECRET` from its environment. The calls and the matching steps are in `CARIMAGES_API_BACKEND_REQUIREMENTS.md` §5–§6. Two points are often missed:

1. The 3D route `GET /api/v1/vehicles/{make}/{model}/{gen}/model` needs **both** `api_key` and `api_secret`. Without the secret it fails, and the list comes back empty.
2. Its JSON field names for "watermarked" and "fallback" are **not documented**. Log one real reply (without credentials) and map them to `provider.watermarked` and `provider.placeholder`.

## 6. Logging we need, so both sides can see the flow

Add one structured log line per call, with no token, key, secret, signature or user id:

```json
{"event":"garage.models.list","make":"Volkswagen","model":"Golf","year":1999,"returned":1,"fromProvider":1,"ms":412}
{"event":"garage.models.provider","provider":"carimagesapi","step":"model","status":200,"ms":380,"cached":false}
{"event":"garage.file","modelId":"carimages-volkswagen-golf-mk4","status":200,"bytes":1375620}
```

With these, a test in the app shows up in Render's logs, and we can tell in a minute where it stops.

## 7. Verify with the check tool

`tool/garage/check_catalog.mjs` in the app repository makes the **same request as the app**, applies **every rule in §3 and §4**, downloads the file and photos, and prints what the app would show. It needs Node 18+ and no packages. The token comes from the environment and is never printed.

**1. Get a token** for a test user (not a real customer):

```bash
curl -sS -X POST https://backend-obd.onrender.com/api/auth/login -H 'Content-Type: application/json' -d '{"username":"<test user>","password":"<password>","remember":false,"deviceName":"catalog-check"}'
```

Take `data.accessToken` from the reply.

**2. Run the check for one car**, with the values that car has in the app:

```bash
GARAGE_TOKEN='<accessToken>' node tool/garage/check_catalog.mjs --make Volkswagen --model Golf --year 1999 --bodyType hatchback --generationId volkswagen/golf/mk4
```

If the files are on another host, add `GARAGE_CDN_HOST=<host>` (the same value the app is built with).

**3. Repeat for the six test cars:** Hyundai Sonata, Kia Sportage, Toyota Camry, Volkswagen Golf Mk4, BMW 3 Series, Mercedes-Benz C-Class.

**Done means** for each car:

- `Result: 0 FAIL`
- section 3 says `1 CarImagesAPI model(s) pass every check and can reach the screen`
- `app match` says `generation` (or `approximate`, if the car's generation really differs)

Example of a passing record:

```
2.1 Record carimages-volkswagen-golf-mk4 — provider carimagesapi
  PASS  the app reads the record
        app match: generation — differences: trimUnknown, generatedFromPhoto
  PASS  file answers 200 with the user's token
  PASS  size 1375620 = sizeBytes
  PASS  sha256 matches
  PASS  GLB 2.0, 10812 triangles, 1 mesh(es), 2 node(s)
```

**What the common FAIL lines mean:**

| FAIL line | Fix on the server |
|---|---|
| `answered HTTP 401` | Token missing or expired |
| `empty list` | CarImagesAPI was not called or returned nothing: keys, `CARIMAGES_ENABLED`, make/model mapping |
| `the app drops this record: …` | The field named (§3 table) |
| `not a candidate: make/model … ≠ …` | Return our catalogue's make/model names |
| `file host … is not allowed` | Serve files from the API host, or tell us the CDN host |
| `answered 302 redirect` | Stream the bytes; no redirects |
| `file answered HTTP 403` with the token | The file route rejects user tokens: allow them, or return a signed `url` |
| `size …` / `sha256 …` | Compute both from the stored bytes |
| `uses KHR_draco_mesh_compression` | Store an uncompressed GLB |

## 8. Check it in the app

In a **development (debug) build**, open «وضع القيادة», then tap the match chip at the top. The bottom of the sheet shows one line:

```
Catalog: الفهرس أعاد 1، قُبل 1 (من المزوّد 1)
```

- If something was rejected: `رُفض: <id>: <reason>`. The reasons are the same words as §3.
- If the request failed: `الفهرس لم يُجب (unauthorized, HTTP 401)`.

The same line is printed in the run log as `GarageModelRemote: …`. Release builds don't show it.

## 9. Please send back

1. The tool's output for the six cars (it contains no token).
2. One real record from `GET /garage/models/`, as returned. The `url` may stay, since it is our own host.
3. One real reply from CarImagesAPI's `…/model?redirect=0` with the key, secret and signatures removed, so we can confirm the watermark and fallback field names.

---

## 10. Backend answer (2026-12-21)

**What the live server did.** Render's logs from 2026-12-20 show the key and secret work: makes, models and generations were read, and no `auth_failed` line appears. Every 3D reply was then refused with `{"event":"carimages.no_model","reason":"fallback"}`. So the empty list came from the server's reading of CarImagesAPI's 3D reply, not from the app. Whether the provider really sent its placeholder, or put the flags elsewhere, is not known yet: the old log line did not say.

**Fixed on branch `fix/garage-catalog`:**

| # | Change | Your section |
|---|---|---|
| G8 | `coverage.make` and `coverage.model` are now exactly the `make` and `model` the app sent | §3 matching |
| G9 | The 3D flags, the model link and the generations are read at the top level or inside `data` | §5 |
| G10 | The three log lines of §6, plus `skipped` and `cached` on the list line. A refused 3D reply now logs its field names and the values of `fallback` and `watermarked`, never its links | §6 |
| G11 | A provider error (timeout, 5xx, 401/403, 429, budget) is no longer remembered as "no model" for 24 hours; the next request asks again. Answers kept before this change are ignored | — |

**Log lines** (no token, key, secret, signature, link or user id):

```json
{"event":"garage.models.list","make":"Volkswagen","model":"Golf","year":1999,"returned":1,"fromProvider":1,"ms":412,"skipped":null,"cached":false}
{"event":"garage.models.provider","provider":"carimagesapi","step":"model","status":200,"ms":380,"cached":false}
{"event":"garage.file","modelId":"carimages-volkswagen-golf-mk4-a4-1j","status":200,"bytes":1375620}
```

- `step` is `makes`, `models`, `generations`, `model` or `file`. A step not asked has `"skipped"` instead of a status: `paused`, `budget`, `minute`, `disabled`, `no_key` or `no_secret`.
- `skipped` on the list line: `disabled`, `no_key`, `no_secret`, `bad_base_url`, `subscription_ended`, `provider_unavailable`, or `null`.
- A refused 3D reply: `{"event":"carimages.no_model","reason":"fallback","status":200,"fields":[…],"dataFields":[…],"fallback":true,"watermarked":true,"links":1}`.

**Your §4 question.** `/api/garage/files/…` does not use the user's token. `url` is a full signed link (`?expires=…&sig=…`), and `provider.urlExpiresAt` gives its expiry. A token sent with it is ignored, not refused. Without a valid signature the answer is 403; for a replaced version, 410.

**Checked with your tool.** `check_catalog.mjs` was run unchanged against the server behind local HTTPS, with a stand-in CarImagesAPI. With the flags at the top level, inside `data`, with the generations inside `data`, and with the provider spelling the make "Mercedes": `Result: 0 FAIL` and `app match: generation`. The two WARN lines are expected: `lengthMetres` is never sent (the provider does not give it), and `coverage.generationId` is sent only for generations a person has mapped.

**Still open (§9):** the tool's output for the six cars, and one real 3D reply. After this branch is deployed, one test in the app is enough: the `carimages.no_model` line, if any, shows the real field names.

## 11. The real 3D reply (2026-12-21)

The first tests in the app after §10 was deployed (BMW 3 Series 2022, Hyundai Accent 2020) were still refused, and the new log line showed why: the reply has only `vehicle` and `model` at the top level. One request for the Hyundai Accent (generation `hc-yc-2017-2022`), printed without links or keys, gave this shape:

```text
{
  "vehicle": { "make": {slug, name}, "model": {slug, name},
               "generation": {slug, "name": null, "year_start": 2017, "year_end": 2022, "body_type": null} },
  "model":   { "glb": <link on carimagesapi.com>, "format", "mime", "watermarked": true, "fallback": false }
}
```

- The flags are inside `model`. Since branch `fix/garage-model-flags` the server reads them there (also inside `data` or `vehicle`). The rule is unchanged: only `fallback: false` is offered.
- The model link is `model.glb`, on `carimagesapi.com` itself; the server downloads it and serves it from our host as before.
- Generations may have no `name` and no `body_type`. Then `provider.generation` is the slug and `coverage.bodyType` is `null`. The app's matcher then says `bodyTypeUnknown`, which is not a reason to drop the record.
- Answers kept before this fix are ignored, so the cars already tested are asked again.
- A refused reply now also logs `modelFields` and `vehicleFields`. A download that leaves the provider's hosts logs `carimages.download_refused` with the host only.

## 12. The model file (2026-12-21)

After §11 was deployed, the Hyundai Accent's model was accepted, but its download answered `401`. `model.glb` is not a file on the CDN: it is the 3D route itself (`…/model?redirect=1`) on `carimagesapi.com`. A check without links or keys in its output showed:

| Request | Answer |
|---|---|
| The link, no credentials | `401` |
| The link with `api_key` and the `X-Api-Secret` header | `302` to `cdn.carimagesapi.com`, signed (`expires`, `sig`) |
| That CDN link, no credentials | `200`, `model/gltf-binary`, 1.67 MB, glTF 2.0, about 9,000 triangles, no Draco or KTX2, no external files |

Since branch `fix/garage-model-download` the server sends the key and secret on that first hop only, never to the CDN. It counts the hop against the monthly budget (`step: "file_link"` in the log); the CDN download does not. One new car generation therefore costs about 5 provider requests the first time (makes, models, generations, model, file link), and almost none afterwards.

**Nothing changes for the app.** The record keeps the §3 shape, and the file still comes from our own host. Two values the app will see for CarImagesAPI cars:

- `provider.generation` may be the provider's slug, for example `hc-yc-2017-2022`, because the catalogue has no display name for some generations. If the app shows it as a label, it may prefer its own generation name.
- `coverage.bodyType` may be `null`, because the catalogue has no body type for some generations. Your matcher then notes `bodyTypeUnknown` and still says «تطابق الجيل» when the year is in range.
