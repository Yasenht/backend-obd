# CarImagesAPI — setup guide

Every step here is done by you, the owner. Nothing below has been done yet: no account was created, no key exists, and no plan was bought.

Read `CARIMAGES_API_BACKEND_REQUIREMENTS.md` for what the server must do. This guide is the checklist for turning it on.

---

## 1. Where things live

| Item | Where | Who |
|---|---|---|
| API key `ci_…` | Backend environment / secret manager | Backend only |
| API secret | Backend environment / secret manager | Backend only |
| Domain allowlist | CarImagesAPI dashboard | Not needed for a backend-only setup |
| Plan, usage, billing | CarImagesAPI dashboard | You |
| App switch `GARAGE_MODEL_API` | `--dart-define` in the app build | App build, not a secret |
| Allowed download host `GARAGE_CDN_HOST` | `--dart-define` in the app build | App build, not a secret |
| Variable names | `.env.example` (repository root) | Reference only, never real values |

**The key and the secret never go into the app.** Not into Dart, Kotlin, Swift, `Info.plist`, `AndroidManifest.xml`, `--dart-define`, or any asset. The app talks only to our backend. The provider's own terms forbid exposing keys publicly ([terms](https://carimagesapi.com/terms) §8), and anything inside an app can be extracted.

## 2. Create the account

1. Open https://carimagesapi.com/register and sign up with the project's email address. The free plan needs no card.
2. Confirm the email if asked.
3. Sign in at https://carimagesapi.com/login. The dashboard is at https://carimagesapi.com/dashboard.

## 3. Get the key and the secret

1. In the dashboard, open the API keys section. The key starts with `ci_`.
2. In the same place, find the API secret ("Find your API secret in the dashboard", [docs](https://carimagesapi.com/docs)).
3. Copy both straight into the backend's secret settings (§4). Do not paste them into chat, email, tickets, or this repository.
4. Leave the domain allowlist empty for now. It only checks browser requests (Referer/Origin), and a request carrying the secret bypasses it.

## 4. Configure the backend

Set these in the backend host's environment or secret manager. The names match `.env.example`.

```env
CARIMAGES_ENABLED=false            # turn on in step 6
CARIMAGES_API_BASE_URL=https://carimagesapi.com
CARIMAGES_CDN_HOST=cdn.carimagesapi.com
CARIMAGES_API_KEY=<from the dashboard>        # secret
CARIMAGES_API_SECRET=<from the dashboard>     # secret
CARIMAGES_PLAN=free
CARIMAGES_RATE_LIMIT_PER_MINUTE=50
CARIMAGES_MONTHLY_BUDGET=4500
CARIMAGES_SIGNED_URL_TTL_SECONDS=900
CARIMAGES_CACHE_UNTIL=
```

- If the backend runs locally, put them in a `.env` file next to the backend code. `.env` and `.env.*` are now in `.gitignore`; only `.env.example` is tracked.
- On a hosting service, use its "Environment" or "Secrets" page and mark the key and secret as secret.
- Never print them in logs. Check that error reports and request logs strip the `api_key`, `api_secret`, `sig` and `X-Api-Secret` values.

## 5. Test the connection (backend)

Run these from the backend machine, with the values coming from the environment, not typed into a shared shell history:

```bash
curl -sS -H "X-Api-Secret: $CARIMAGES_API_SECRET" "$CARIMAGES_API_BASE_URL/api/v1/makes?api_key=$CARIMAGES_API_KEY" | head -c 300
```

Expected: JSON with `"data"` and `"total"`. A 401 means a wrong key, and a 403 a wrong secret or a plan without that access.

```bash
curl -sS -H "X-Api-Secret: $CARIMAGES_API_SECRET" "$CARIMAGES_API_BASE_URL/api/v1/makes/volkswagen/models/golf?api_key=$CARIMAGES_API_KEY" | head -c 600
```

Expected: the Golf's generations with years. Each call uses one request from the 5,000 a month.

Then run the integration tests in `CARIMAGES_API_BACKEND_REQUIREMENTS.md` §15. The most important is the 3D flags test: the docs do not name the JSON fields for the watermark and fallback, so record them from a real reply.

## 6. Turn it on

1. Backend: set `CARIMAGES_ENABLED=true` and deploy.
2. Check `GET /garage/models/?make=Volkswagen&model=Golf&year=1999&bodyType=hatchback` as a signed-in user. It should return a record with `"provider": {"id": "carimagesapi", …}`.
3. App: build with the switch, and the file host if the files are not on the API host:

```bash
flutter run --dart-define=GARAGE_MODEL_API=true --dart-define=GARAGE_CDN_HOST=cdn.drivescope.example
```

Several hosts are separated by commas. Use `cdn.carimagesapi.com` only if the backend hands out the provider's own URLs (not recommended, see the backend file §7).

4. Open «وضع القيادة». The match chip should say «تطابق الجيل», with a note that the shape was rebuilt from a photo and, on the free plan, that the watermark is part of the model.

To turn it off again, set `CARIMAGES_ENABLED=false`. Phones fall back to the bundled models at once, with no app update.

## 7. Rotate or replace the credentials

1. In the dashboard, create a new key (or regenerate the secret).
2. Put the new values in the backend's secret settings and restart the backend.
3. Run §5 again.
4. Revoke the old key in the dashboard.

The app does not change and needs no new build.

## 8. Plans and limits

From https://carimagesapi.com/pricing on 2026-12-20 (prices exclude VAT):

| Plan | Price | Requests | What matters for Driving Mode |
|---|---|---|---|
| Free | $0 | 5,000/month, 60/minute | 3D works, but **the watermark is baked into the model** (sides, roof, underside). WebP photos only, watermarked |
| Pro Cars | $490/year, or $49 monthly (the plan card shows $41) | 25,000/month, no rate limit | Clean 3D and photos, transparent PNG, domain lock |
| Pro Combined | $828/year, or $83 monthly | 25,000/month | Adds motorcycles |
| Business | $1,490/year, or $149 monthly | Unlimited | Priority support |
| Enterprise | On request | — | SLA, custom paints |

- The site shows two different monthly prices for the same plan. Confirm the price on the checkout page before paying.
- Overage billing is not documented.
- When requests run out, the photo endpoint serves a generic placeholder and the REST endpoints return 429.
- **Do not upgrade without deciding first.** The app shows the free plan's watermark honestly. Nothing breaks on the free plan.

Estimated use for DriveScope: about 4 provider requests the first time a car generation is seen, then almost none, thanks to the backend cache. The free plan covers about 1,000 new generations a month.

## 9. Licence: check before a store release

- The licence is revocable, for use in your own applications, and only while a subscription is active ([terms](https://carimagesapi.com/terms)). When it ends, delete cached copies: set `CARIMAGES_CACHE_UNTIL` to the end date, and phones delete theirs on the next open.
- Do not remove, cover or crop the watermark.
- The terms say nothing about 3D models in mobile apps, attribution, or recolouring. Ask the provider in writing before publishing. Suggested questions:
  1. May a mobile app show your GLB models, downloaded through our server and kept on the phone until the subscription ends?
  2. May our server keep copies of the GLB files while the subscription is active?
  3. Do you require a visible credit?
  4. Do your 3D models of real cars carry any rights from the manufacturers?
- Earlier note (`driving-mode-assets`, 2026-12-16): models that look like real cars may need a trademark or design check before release. That applies here too.

## 10. Troubleshooting

| What you see | Likely cause | Fix |
|---|---|---|
| The app always shows «شكل تقريبي» | `GARAGE_MODEL_API` not set, or the backend returns no provider record | Build with the flag; check §6 step 2 |
| «فهرس المجسّمات يرفض الوصول» | Our endpoint returns 401 or 403 | The user is not signed in, or the backend refused them |
| «بلغ فهرس المجسّمات حد الطلبات مؤقتاً» | Our endpoint returns 429 | Per-user limit; wait |
| «الخادم لم يقدّم المجسّم» | File host error or a host not allowed in the app | Check `GARAGE_CDN_HOST` matches the host in `url` exactly |
| «ملف المجسّم غير سليم ولم يُعرض» | `sizeBytes` or `sha256` differ from the bytes served, or the GLB uses Draco/KTX2 | Recompute them from the stored file; refuse compressed files |
| «انتهت صلاحية رابط المجسّم» after a retry | The link expired twice | Raise `CARIMAGES_SIGNED_URL_TTL_SECONDS`, check the server clock |
| The car is tiny or huge | `lengthMetres` missing or wrong | Send the real length; the app falls back to a typical length for the body type |
| Backend gets 401 from the provider | Wrong or revoked key | §7 |
| Backend gets 403 from the provider | Wrong secret, expired signature, or plan without 3D | Check the secret; check the plan |
| Backend gets 429 | Free plan's 60/minute or 5,000/month | Lower `CARIMAGES_RATE_LIMIT_PER_MINUTE`; check usage in the dashboard |

## 11. Production checklist

- [ ] Account created, key and secret only in the backend's secret manager.
- [ ] §5 tests pass; 3D flag field names recorded in the backend file §6.
- [ ] Rate limit and monthly budget enforced across all server instances.
- [ ] Logs strip credentials.
- [ ] `CARIMAGES_CACHE_UNTIL` set or empty on purpose.
- [ ] Provider's written answer on mobile 3D use (§9).
- [ ] Plan decision recorded (free with watermark, or a paid plan approved by you).
- [ ] App built with `GARAGE_MODEL_API=true` and the right `GARAGE_CDN_HOST`.

---

## 12. Backend notes (2026-12-20)

- In this backend the variable names are in `.sample.env`, not `.env.example`.
- One more setting: `CARIMAGES_STORAGE_LIMIT_MB` (default 200), the space models may use in MongoDB. Atlas's free plan has 512 MB for all data.
- The server stores the model files and serves them from its own address. Step 6.3 therefore needs no `GARAGE_CDN_HOST`:

```bash
flutter run --dart-define=GARAGE_MODEL_API=true
```

- After the first real test of §5, open the server log. A line `carimages.no_model` with `"reason":"url"` means that the provider's 3D reply has another shape than expected. Send that line (it contains no key) to the backend team.
- For a mapping such as «Golf IV» → `golf`, add a document to the `providerModelMaps` collection in Atlas: `provider: "carimagesapi"`, `ourMakeKey: "volkswagen"`, `ourModelKey: "golfiv"`, `ourGenerationId` (our id or `null`), `providerMake`, `providerModel`, `providerGeneration` (or `null`), `reviewedBy`, `reviewedAt`. The keys are the names in lower case, without spaces or punctuation.
