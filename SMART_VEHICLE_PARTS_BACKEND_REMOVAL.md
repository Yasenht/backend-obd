# إزالة الباك إند الخاص بميزة «القطع والمواصفات» — Backend removal request

- **Date:** 2026-12-19
- **Status:** `PENDING_BACKEND` (removal request)

**ملخص:** ألغى المالك ميزة «القطع والمواصفات» (Smart Vehicle Parts, Fluids & Specifications) يوم 2026-12-19 لأنها لا تعمل كما يتوقع. حُذفت من التطبيق كل ملفاتها واستدعاءاتها. هذا الملف يطلب من فريق الباك إند حذف أي شيء أُنشئ لها على الخادم، أو عدم تنفيذه إن لم يُنفَّذ بعد.

**Summary:** the owner cancelled the Parts & Specifications feature on 2026-12-19. The app no longer contains any of its code and **calls none of the endpoints below**. Remove whatever was built for it on the server; if nothing was built, do not build it.

> The app side never saw these endpoints live: on 2026-12-19 they were still `PENDING_BACKEND`. **Before deleting, check what actually exists on the server.** Delete only what was created for this feature.

---

## 1. Endpoints to remove (or not build)

All paths are relative to the API base (`https://backend-obd.onrender.com/api`).

| Method | Path | Purpose (now cancelled) |
|---|---|---|
| POST | `parts/search/` | Parts search for a vehicle |
| GET | `parts/lookup/` | Part number lookup and cross-reference |
| GET | `parts/{partId}/` | Part details |
| POST | `parts/fluids/` | Oil and fluid specifications |
| POST | `parts/specifications/` | Vehicle technical specifications |
| POST | `parts/recognize/` | Photo reading (label, oil pack, filter box) via Gemini |
| GET, POST | `fleets/{fleetId}/parts-inventory/` | Fleet parts inventory list and create |
| PATCH | `fleets/{fleetId}/parts-inventory/{itemId}/` | Edit an inventory item |
| GET, POST | `fleets/{fleetId}/parts-inventory/{itemId}/movements/` | Stock movements |

These were only proposed, never requested for implementation. Remove them if they were started:

| Method | Path |
|---|---|
| GET, PUT | `health/vehicles/{vehicle:id}/parts/favorites/` |
| GET, POST, PATCH, DELETE | `health/vehicles/{vehicle:id}/parts/shopping-lists/` |
| GET, POST, PATCH, DELETE | `health/vehicles/{vehicle:id}/parts/replacements/` |
| POST | `health/vehicles/{vehicle:id}/parts/replacements/{id}/documents/` |

## 2. Data to remove

Tables, collections or models created for this feature only:

| Entity | Purpose |
|---|---|
| `Provider` | Parts and fluid data providers |
| `ProviderCall` | Provider usage and cost monitoring |
| `CatalogVehicle` | Provider vehicle keys, e.g. TecDoc KType |
| `VehicleCatalogLink` | DriveScope vehicle → catalog vehicle |
| `Part` | Parts |
| `Fitment` | Part ↔ vehicle fitment |
| `CrossReference` | Part ↔ part equivalence |
| `FluidSpec` and `FluidProduct` | Oils and fluids |
| `FleetInventoryItem` and `InventoryMovement` | Fleet inventory |
| Favourites, shopping lists and replacement-detail tables | Only if the proposed sync endpoints were started |

Also remove:
- any cache of provider results (parts, fluids, specs) and its scheduled clean-up jobs;
- stored images from `parts/recognize`, if any were kept.

## 3. Configuration and secrets to remove

- **API keys and secrets** for parts or fluid providers, if any were added: TecDoc/TecAlliance, Olyslager, MOTOR, Fixaroo, eBay, Kroon-Oil, Auto.dev, API Ninjas, Vehicle Finder.
  - Revoke them at the provider as well as deleting them from the server environment.
  - Under the owner's free-only decision, no paid account should exist. Confirm none was opened.
- **Environment variables, feature flags, quotas and rate-limit rules** for the routes in §1.
- **The Gemini prompt or route** used only for parts photo recognition. Keep the assistant's own Gemini integration.

## 4. Contract additions to undo (only if the server added them)

| Item | Note |
|---|---|
| Notification type `partWarrantyExpiring` and link kind `partReplacement` | The app no longer knows them. A server sending them would get an unknown type |
| Assistant attachment type `vehicleParts` | Was only proposed |
| Fleet permission `manageInventory` | Was only proposed |
| Error codes `PROVIDER_NOT_CONFIGURED`, `INVALID_GTIN`, `PART_NOT_FOUND`, `IMAGE_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `VEHICLE_ACCESS_DENIED` | Only where added for these routes |

## 5. Keep — these are not part of this feature

| Keep | Why |
|---|---|
| `PUT vehicles/{id}/specs/` and the vehicle specs data | Used by vehicle registration |
| `MaintenanceRecord` with `type: partReplacement` and `partsReplaced` | Existed before this feature and is still used by the maintenance log. Records created while the feature existed are ordinary maintenance records: keep them |
| Health, maintenance-plan, assistant, auth and fleet routes | Unrelated to this feature |
| NHTSA vPIC VIN decoding | Done in the app (`VinDecoder`) and existed before. The recalls lookup (`api.nhtsa.gov/recalls`) was called directly from the app and had no backend part |

## 6. On devices

No app build with this feature was released or installed by the team (it was never run on a device). If a development build was installed, it may have left orphan local keys. They are harmless and are not read by the app anymore:
- `vehicle_parts.v1.*`
- `parts_cache_v1:*`
- `parts_cache_v1.index`
- the `parts_invoices/` folder in the account directory

## 7. Acceptance

1. No route under `parts/` or `fleets/{id}/parts-inventory/` responds. A 404 without a code, like any route that does not exist, is acceptable.
2. No provider key from §3 remains in the server environment, and any that existed is revoked at the provider.
3. The feature's data from §2 is deleted, with a backup taken first if any real data exists.
4. Nothing in §5 is changed.

---

## 8. Backend status (2026-12-19)

The feature had been built on the branch `feature/vehicle-parts` and merged into `main` (pull request #5, commit `87045ed`). It is removed by reversing that one commit, which leaves the server exactly as it was before it.

| Item | Result |
|---|---|
| §1 routes | Removed: `parts/search`, `parts/lookup`, `parts/{partId}`, `parts/fluids`, `parts/specifications`, `parts/recognize` and the five `parts-inventory` routes. Each now answers `404` without a code. The proposed sync routes (favourites, shopping lists, replacements) were never built |
| §2 code | Removed: the models of the stock, its movements and the vPIC cache. No catalog, provider or fluid tables were ever created |
| §2 data | **The owner must delete it** on the live database (section 9). The code cannot do it |
| §3 settings | `PARTS_RECOGNIZE_PER_DAY` and `GEMINI_VISION_MODEL` removed from `.sample.env`. No provider key was ever created; the Gemini key stays for the assistant |
| §3 Gemini | The photo-reading prompt and route are removed. The assistant's Gemini integration is unchanged |
| §4 | `partWarrantyExpiring`, `vehicleParts`, `manageInventory`, `PROVIDER_NOT_CONFIGURED` and `VEHICLE_ACCESS_DENIED` were never added. The messages for `INVALID_GTIN`, `PART_NOT_FOUND`, `VALIDATION_ERROR`, `INSUFFICIENT_STOCK`, `PROVIDER_ERROR` and `PROVIDER_TIMEOUT` are removed. `IMAGE_TOO_LARGE` and `UNSUPPORTED_MEDIA_TYPE` stay: the vehicle image routes used them before this feature |
| §5 | Unchanged |
| Documents | `SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md` and `SMART_VEHICLE_PARTS_FRONTEND_CHANGES.md` are removed with the code. This file stays as the record |

## 9. Data on the live database (owner)

The server created three collections the first time a parts route was called: `fleetPartItems`, `fleetPartMovements` and `vpicDecodes`. They may not exist at all.

1. In MongoDB Atlas, open the database and look for these three collections.
2. If one has documents, export it first (Atlas: Collection → Export, or `mongoexport`) and keep the file.
3. Drop the three collections.

Attempt counters named `parts:…` in `rateCounters` delete themselves within a day. Photos were never stored.
