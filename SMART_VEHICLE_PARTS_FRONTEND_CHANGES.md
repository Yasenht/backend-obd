# Smart Vehicle Parts — Changes Required in the App

Reply to `SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md`. Paths, bodies and field
names follow that document. This file lists only what differs or what the app
must know.

> **Not deployed yet.** Implemented and tested on a test machine. Keep "Parts
> catalog not active yet" until the backend team confirms the date: until then
> every parts route answers `404` without a code.

## 1. Summary

| # | Subject                                                                                               | App work                                                                      |
| - | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1 | All seven routes of §5 exist; only free sources are used                                              | Remove nothing; the "not licensed" states are now reached through `providers` |
| 2 | `503 PROVIDER_NOT_CONFIGURED` is **never** sent                                                       | **Required:** read `providers` instead (section 2)                            |
| 3 | A vehicle the account cannot reach answers `404 VEHICLE_NOT_FOUND`, never `403 VEHICLE_ACCESS_DENIED` | **Required**                                                                  |
| 4 | Parts come from the fleet stock and from maintenance records, never with fitment                      | Check how such parts are shown (section 3)                                    |
| 5 | `fluids` is always empty                                                                              | None: the app already says "No verified spec"                                 |
| 6 | Specifications come from NHTSA vPIC                                                                   | Show `source.attribution`                                                     |
| 7 | Photo reading: 10 a day per account                                                                   | **Required:** handle `429` (section 6)                                        |
| 8 | Fleet stock: `lowStock` on each item, no low-stock alert                                              | Optional                                                                      |

## 2. Providers

Every answer of `parts/search`, `parts/lookup`, `parts/fluids` and
`parts/specifications` ends with the same item:

```json
{
  "providerId": "licensed_catalog",
  "state": "not_configured",
  "message": "No licensed parts catalog is connected. Free sources give no verified fitment or fluid specifications."
}
```

Other `providerId` values: `fleet_inventory`, `maintenance_history`,
`nhtsa_vpic`. A provider that was not asked is not listed. For example,
`fleet_inventory` is missing when the car is in no fleet.

## 3. Parts

Each part has exactly one source. It is never `official`, `licensed` or
`aftermarket`, so the app can never show "Verified compatible".

|                     | Fleet stock                                             | Maintenance history                                  |
| ------------------- | ------------------------------------------------------- | ---------------------------------------------------- |
| `id`                | `inventory:<item id>`                                   | `history:<vehicle>.<line>.<record>`                  |
| `source.id`, `kind` | `fleet_inventory`, `user`                               | `maintenance_history`, `user`                        |
| `category`          | As entered, or `other`                                  | Always `other`: no category is guessed from the text |
| `nameEn`, `nameAr`  | Both hold the name as typed                             | Both hold one line of `partsReplaced`                |
| `numbers`           | The stored number, or `[]`                              | Always `[]`                                          |
| `prices`            | Purchase price, when both price and currency are stored | `[]`                                                 |
| `updatedAt`         | Last change of the item                                 | Date of the maintenance record                       |
| `fitments`          | Always `[]`                                             | Always `[]`                                          |

- `source` has **no `url`** for these two sources. `cacheAllowed` is `true` and
  `cacheTtlSeconds` is `3600`.
- `GET parts/{partId}/`: URL-encode the id. A part whose fleet or vehicle the
  account can no longer see answers `404 PART_NOT_FOUND`.
- Stock is visible to fleet members with `maintenance.view` (the app's
  `viewMaintenance`). History needs the same permission on the vehicle.

## 4. Search and lookup

| Request                             | Answer                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------ |
| `parts/search` with `category` only | Stock items of that category. History has no categories and is left out        |
| `parts/search` with `query`         | Stock and history. Matching ignores case, spaces, `-`, `.`, `/`, `_`           |
| `parts/lookup`                      | Stock items with that number, and history lines that contain it                |
| `parts/lookup` without `vehicleId`  | The stock of every fleet the account may read, and the history of its own cars |

- Only `vehicle.vehicleId` is used. The server reads everything else from the
  stored vehicle, so wrong fields sent by the phone change nothing. `vin` is
  still checked when sent.
- Stock items that someone listed for this vehicle come first.
- `cursor` is opaque text. `nextCursor` is `null` on the last page.

Errors: `422 VALIDATION_ERROR` with `field` (for example `category` when neither
`category` nor `query` is sent), `422 INVALID_GTIN` (field `number`),
`429 RATE_LIMITED` with `Retry-After` after 30 parts requests in a minute.

## 5. Specifications

- Source: NHTSA vPIC, decoded from the **VIN stored for the vehicle**, never
  from the request. Without a stored VIN: `specifications: []` and `nhtsa_vpic`
  with state `no_results`.
- `source`:
  `{ "id": "nhtsa_vpic", "kind": "official", "url": "https://vpic.nhtsa.dot.gov/", "attribution": "Source: U.S. NHTSA vPIC", "cacheAllowed": true, "cacheTtlSeconds": 2592000 }`.
- Groups: only `engine`, `battery` (traction battery of electric cars) and
  `wheels`. Empty vPIC values are left out. Litres are rounded to one decimal.
- vPIC is mostly about cars sold in the United States. Other cars often return
  little or nothing.
- vPIC busy or down: still `200`, with `specifications: []` and the state
  `rate_limited`, `timeout` or `error`.

## 6. Reading a photo (`parts/recognize`)

| Situation                          | Answer                                       |
| ---------------------------------- | -------------------------------------------- |
| More than 10 photos today          | `429 RATE_LIMITED` with `Retry-After`        |
| Reading not set up on the server   | `503 SERVICE_UNAVAILABLE`                    |
| Reading failed or took too long    | `502 PROVIDER_ERROR`, `504 PROVIDER_TIMEOUT` |
| The file is not really JPEG or PNG | `415 UNSUPPORTED_MEDIA_TYPE`                 |
| Larger than 4 MB                   | `413 IMAGE_TOO_LARGE`                        |

- `labelText` is the text copied from the label. Part numbers, barcodes, brand,
  viscosity and oil specifications that are **not** in `labelText` are removed.
  Barcodes without a valid check digit are removed.
- `componentType` is one of `oil_filter`, `air_filter`, `fuel_filter`,
  `cabin_filter`, `spark_plug`, `brake_pads`, `brake_discs`, `battery`,
  `wiper_blade`, `engine_oil`, `coolant`, `brake_fluid`, `atf`, or `null`.
- The image is not stored. It is sent to Google Gemini. Tell users in the
  privacy text: on Google's free tier Google may use the images to improve its
  services.

## 7. Fleet stock (§5.7)

| Subject                | Server                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Permissions            | Read: `maintenance.view`. Change: `maintenance.create`. No `manageInventory`                                                        |
| Item                   | As in §5.7, plus `lowStock` (`stock <= minimumStock`)                                                                               |
| `compatibleVehicleIds` | Sent and returned as `vehicle:<id>`. Only vehicles the caller may see are returned; others are kept on edit                         |
| `partNumber.kind`      | `oem`, `oe`, `mpn`, `sku`, `gtin`, `internal`. A GTIN needs a valid check digit                                                     |
| `PATCH`                | Needs `version`. `stock` is refused: the balance changes only through movements                                                     |
| New item with stock    | Its history starts with a movement `reason: "initial stock"`                                                                        |
| Movement               | Answer `201 { "item": …, "movement": { id, itemId, delta, balance, reason, vehicleId, at } }`. Below zero: `409 INSUFFICIENT_STOCK` |
| Unknown item           | `404 NOT_FOUND`                                                                                                                     |
| Low-stock alerts       | **Not created.** Use `?lowStock=true`                                                                                               |

## 8. Not built

- Licensed catalogs, fitment, fluid specifications and torque values: no free
  source has them.
- §6 (favourites, shopping lists, replacement history, invoices on the server):
  stays on the phone.
- Recalls: no endpoint in the contract.

## 9. Suggested app tests

1. A car in a fleet with an oil filter in stock: `category: "oil_filter"`
   returns it, with "user" as source and no compatibility.
2. A private car: `parts: []` and a "not licensed" note.
3. Another person's car: `404`, not `403`.
4. Search by a number written with spaces or `/`: the history line is found.
5. A car without a VIN: specifications empty, no error.
6. The eleventh photo on one day: a clear "try again tomorrow".
7. Two phones use the last filter at the same time: one gets
   `409 INSUFFICIENT_STOCK`.
