// deno-lint-ignore-file no-explicit-any
/**
 * Vehicle monitoring and live-data monitoring endpoints:
 *
 * VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md
 *  VM2  GET    /health/vehicles/{v}/notifications?since=&limit=
 *  VM3  POST   /health/vehicles/{v}/notifications
 *  VM4  PATCH  /health/vehicles/{v}/notifications/{id}
 *  VM5  PATCH  /health/vehicles/{v}/notifications
 *  VM6  GET    /health/vehicles/{v}/notification-preferences
 *  VM7  PUT    /health/vehicles/{v}/notification-preferences
 *  VM8  GET    /health/vehicles/{v}/alert-thresholds
 *  VM9  PUT    /health/vehicles/{v}/alert-thresholds
 *  VM10 PUT    /health/vehicles/{v}/image             (multipart)
 *  VM11 GET    /health/vehicles/{v}/image
 *  VM12 DELETE /health/vehicles/{v}/image
 *       GET    /health/vehicles/{v}/image/content     (signed download)
 *
 * LIVE_DATA_MONITORING_BACKEND_REQUIREMENTS.md
 *  LM1  PUT    /health/vehicles/{v}/sensor-anomalies/{anomalyId}
 *  LM2  GET    /health/vehicles/{v}/sensor-anomalies?since=&status=&limit=
 *  LM3  POST   /health/vehicles/{v}/sensor-reference/suggest
 *
 * VM1 (automatic scans) is the existing H3 route in controllers/health.ts.
 * Every route verifies vehicle ownership (R-AUTH-1) and applies the rate
 * limits of VM §7 / LM §10. Writes are audited without bodies.
 */
import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRequestContext,
  type IRoute,
  Patch,
  Post,
  Put,
  RawResponse,
  Response,
} from "@Core/common/mod.ts";
import type { RouterContext } from "oak";

import {
  HealthNotificationModel,
  LegacyNotificationIndexes,
  NotificationIndexes,
} from "@Models/health-extended.ts";
import {
  AlertThresholdsModel,
  ensureMonitoringIndexes,
  NotificationPreferencesModel,
  SensorAnomalyModel,
  VehicleImageModel,
} from "@Models/vehicle-monitoring.ts";
import {
  base64ToBytes,
  bytesToBase64,
  decodePathValue,
  ensureProfile,
  fail,
  isDuplicateKeyError,
  normalizeVehicleKey,
  sha256Bytes,
} from "@Helpers/health.ts";
import {
  isPlainObject,
  KB,
  parseIsoTimestamp,
  queryParams,
  readIntParam,
  readJsonBody,
  reject,
} from "@Helpers/health-api.ts";
import { callerOf, grantOf, guard } from "@Helpers/access-guard.ts";
import { assertRecordedInTime, isLateUpload } from "@Helpers/member-rules.ts";
import {
  applyAlertState,
  loadAlertStates,
  saveAlertState,
} from "@Helpers/alert-states.ts";
import {
  type AssistantAccess,
  authorizeVehicle,
} from "@Helpers/assistant-access.ts";
import { assertAnalysisQuota } from "@Helpers/ai-limits.ts";
import { presentNotification } from "@Helpers/notifications.ts";
import {
  anomalyStatusFilter,
  assertRateLimit,
  invalid,
  isSha256,
  isStatusRegression,
  mergeState,
  presentAnomaly,
  presentPreferences,
  presentThresholds,
  requireString,
  sanitizeSuggestion,
  validateAnomalyRecord,
  validateLocalNotification,
  validatePreferences,
  validateStateUpdate,
  validateSuggestRequest,
  validateThresholdsPut,
} from "@Helpers/vehicle-monitoring.ts";
import {
  hasJpegMagic,
  inspectJpeg,
  MaxImageBytes,
  parseImageMultipart,
  readLimitedBody,
  signImageUrl,
  verifyImageSignature,
} from "@Helpers/vehicle-image.ts";
import {
  requestSensorReference,
  SensorReferenceError,
} from "@Jobs/sensor-reference.service.ts";
import { Store } from "@Core/common/store.ts";

const Minute = 60_000;
const Hour = 60 * Minute;
const Day = 24 * Hour;
const ImageRetentionMs = Day;
const SuggestionReuseMs = 30 * Day;

/* -------------------------------------------------------------------------- */
/* Shared                                                                     */
/* -------------------------------------------------------------------------- */

/** Audit line for writes: ids and outcome only, never bodies or bytes. */
const audit = (event: string, fields: Record<string, unknown>) =>
  console.info(JSON.stringify({ event: `monitoring.${event}`, ...fields }));

/** Body `vehicleId` must be present and equal the path vehicle (409). */
const assertBodyVehicle = async (value: unknown, access: AssistantAccess) => {
  const Value = requireString(value, "vehicleId", 300);
  if ((await normalizeVehicleKey(Value)) !== access.vehicleKey) {
    reject(
      409,
      "VEHICLE_ID_MISMATCH",
      "vehicleId does not match the vehicle in the URL.",
      "vehicleId",
    );
  }
};

/** Create the health profile only once a write has been validated. */
const ensureVehicleProfile = async (access: AssistantAccess) => {
  await ensureProfile(access.vehicleKey, undefined, access.account);
};

const ownerFields = (access: AssistantAccess) => ({
  vehicleKey: access.vehicleKey,
  ...(access.account ? { account: access.account } : {}),
});

const readSince = (ctx: any) => {
  const Since = queryParams(ctx).get("since");
  if (!Since) return null;

  const Parsed = parseIsoTimestamp(Since, { allowFutureSkewMinutes: null });
  if (!Parsed.ok) {
    return reject(
      400,
      "INVALID_SINCE",
      `since ${Parsed.message}.`,
      "since",
    );
  }
  return Parsed.date;
};

/** Required `Idempotency-Key` that must equal `expected`. */
const requireIdempotencyKey = (ctx: any, expected: string | null) => {
  const Key = ctx.router.request.headers.get("idempotency-key")?.trim();

  if (!Key) {
    return reject(
      400,
      "VALIDATION",
      "The Idempotency-Key header is required.",
      "Idempotency-Key",
    );
  }

  if (expected !== null && Key !== expected) {
    reject(
      422,
      "IDEMPOTENCY_KEY_MISMATCH",
      `Idempotency-Key must be "${expected}".`,
      "Idempotency-Key",
    );
  }

  return Key;
};

/**
 * Last-writer-wins upsert of a per-vehicle document. `isNewer` decides
 * whether the stored copy is replaced; older writes return it unchanged.
 */
/**
 * Preferences belong to an account and a vehicle (§4.2). The vehicle's owner
 * keeps the plain key; a member's copy has its own, so the unique index per
 * vehicle still holds.
 */
const preferenceKey = (ctx: any, access: AssistantAccess) =>
  grantOf(ctx)?.full === false
    ? `${access.vehicleKey}#${callerOf(ctx)!.account._id}`
    : access.vehicleKey;

const ownPreferences = (
  preferences: Record<string, unknown> | null,
  access: AssistantAccess,
) => preferences && { ...preferences, vehicleId: access.vehicleKey };

/**
 * `read` and `acknowledgedAt` are stored per account; `resolvedAt` is shared
 * and ignored from viewers (§4.2). Without an account nothing changes: all
 * state stays on the alert.
 */
const mergeForCaller = async (ctx: any, doc: any, update: any) => {
  const Caller = callerOf(ctx);
  if (!Caller) return mergeState(doc, update);

  const Changed = await saveAlertState(Caller, doc, update);
  const Shared = grantOf(ctx)?.role === "viewer"
    ? null
    : mergeState(doc, { resolvedAt: update.resolvedAt } as any);
  return Shared ?? (Changed ? { stateChangedAt: new Date() } : null);
};

const upsertLatest = async (
  model: any,
  access: AssistantAccess,
  isNewer: (existing: any) => boolean,
  set: Record<string, unknown>,
) => {
  for (let Attempt = 0; Attempt < 3; Attempt++) {
    const Existing = await model.findOne({ vehicleKey: access.vehicleKey });

    if (Existing) {
      if (!isNewer(Existing)) return Existing;
      await model.updateOne({ _id: Existing._id }, { $set: set });
      return await model.findOne({ _id: Existing._id });
    }

    try {
      return await model.create({ ...ownerFields(access), ...set });
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
    }
  }

  return reject(
    409,
    "CONFLICT",
    "The resource is being updated concurrently. Retry.",
  );
};

/* -------------------------------------------------------------------------- */
/* Images                                                                     */
/* -------------------------------------------------------------------------- */

const ImageMetadataProjection = { bytes: 0 };

const currentImage = async (vehicleKey: string) =>
  (await VehicleImageModel.find({ vehicleKey, current: true })
    .project(ImageMetadataProjection)
    .limit(1))[0] ?? null;

const presentImage = async (ctx: any, doc: any) => {
  const Signed = await signImageUrl(ctx, doc.vehicleKey, doc.imageId);

  return {
    vehicleId: doc.vehicleKey,
    source: "custom",
    customImageUrl: Signed.url,
    urlExpiresAt: Signed.expiresAt.toISOString(),
    version: doc.version,
    sha256: doc.sha256,
    contentType: doc.contentType,
    sizeBytes: doc.sizeBytes,
    width: doc.width,
    height: doc.height,
    updatedAt: new Date(doc.updatedAt).toISOString(),
  };
};

const defaultImage = async (vehicleKey: string) => {
  const Latest = (await VehicleImageModel.find({ vehicleKey })
    .project({ updatedAt: 1 })
    .sort({ updatedAt: -1 })
    .limit(1))[0];

  return {
    vehicleId: vehicleKey,
    source: "default",
    customImageUrl: null,
    updatedAt: new Date(Latest?.updatedAt ?? Date.now()).toISOString(),
  };
};

const serveImage = (doc: any) =>
  RawResponse
    .body(base64ToBytes(doc.bytes), "image/jpeg")
    .header("Cache-Control", "private, max-age=900")
    .header("X-Content-Type-Options", "nosniff")
    .header("ETag", `"${doc.sha256}"`);

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

@Controller("/health/", {
  name: "healthMonitoring",
  middlewares: [
    // Uniqueness (one notification id per vehicle, one current image, one
    // anomaly per id) relies on these indexes; the legacy global
    // notification id index is replaced by a per-vehicle one.
    async (_ctx: unknown, next: () => Promise<unknown>) => {
      await ensureMonitoringIndexes(
        [[HealthNotificationModel, NotificationIndexes]],
        LegacyNotificationIndexes.map((
          name,
        ) => [HealthNotificationModel, name]),
      );
      await next();
    },
    guard(),
  ],
})
export default class HealthMonitoringController extends BaseController {
  /* ---------------------------------------------------------------------- */
  /* VM2 Notification history                                               */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/notifications")
  public listNotifications(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm2", 30, Minute);

        const Since = readSince(ctx);
        const Limit = readIntParam(queryParams(ctx), "limit", {
          min: 1,
          max: 200,
          fallback: 100,
        });

        // Items created after `since`, or whose state changed after it.
        const Filter: Record<string, any> = { vehicleKey: Access.vehicleKey };
        if (Since) {
          Filter.$or = [
            { createdAt: { $gt: Since } },
            { stateChangedAt: { $gt: Since } },
          ];
        }

        const Docs = await HealthNotificationModel.find(Filter)
          .sort({ createdAt: -1 })
          .limit(Limit);

        const States = await loadAlertStates(callerOf(ctx), Docs);
        return Response.data(
          Docs.map((doc: any) =>
            presentNotification(applyAlertState(doc, States))
          ) as any,
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* VM3 Store a locally detected alert                                     */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/notifications")
  public createNotification(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm3", 60, Minute);

        const Raw = await readJsonBody(ctx, 16 * KB);
        const Valid = validateLocalNotification(Raw);
        await assertBodyVehicle(Raw.vehicleId, Access);
        requireIdempotencyKey(ctx, `notification:${Valid.id}`);
        assertRecordedInTime(ctx, new Date((Valid.doc as any).createdAt));
        // After the assignment ended: the id only, no data (§10.10).
        const present = (doc: any) =>
          isLateUpload(ctx) ? { id: Valid.id } : presentNotification(doc);

        const Filter = {
          vehicleKey: Access.vehicleKey,
          notificationId: Valid.id,
        };

        // The same (vehicleId, id) is stored once: 200 with no change.
        const Existing = await HealthNotificationModel.findOne(Filter);
        if (Existing) return Response.data(present(Existing));

        await ensureVehicleProfile(Access);

        try {
          const Created = await HealthNotificationModel.create({
            ...ownerFields(Access),
            ...Valid.doc,
          } as any);

          // `read` is the state of the person who sent it, not of the vehicle.
          await saveAlertState(callerOf(ctx), Created, {
            read: !!(Valid.doc as any).read,
            acknowledgedAt: (Valid.doc as any).acknowledgedAt ?? null,
          });

          audit("notification.created", {
            vehicleId: Access.vehicleKey,
            id: Valid.id,
            result: 201,
          });

          return Response.statusCode(201).data(present(Created));
        } catch (error) {
          if (!isDuplicateKeyError(error)) throw error;
          const Stored = await HealthNotificationModel.findOne(Filter);
          return Response.data(present(Stored));
        }
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* VM5 Bulk notification state                                            */
  /* ---------------------------------------------------------------------- */

  @Patch("/vehicles/:vehicleId/notifications")
  public updateNotificationStates(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm45", 60, Minute);

        const Raw = await readJsonBody(ctx, 64 * KB);

        if (!Array.isArray(Raw.updates)) invalid("updates", "must be an array");
        if (!Raw.updates.length || Raw.updates.length > 200) {
          invalid("updates", "must contain 1–200 items");
        }

        const Updates = (Raw.updates as unknown[]).map((item, index) => {
          if (!isPlainObject(item)) {
            invalid(`updates[${index}]`, "must be an object");
          }
          return {
            id: requireString((item as any).id, `updates[${index}].id`, 200),
            update: validateStateUpdate(item as any, `updates[${index}]`),
          };
        });

        const Docs = await HealthNotificationModel.find({
          vehicleKey: Access.vehicleKey,
          notificationId: {
            $in: Array.from(new Set(Updates.map((u) => u.id))),
          },
        });
        const ById = new Map(Docs.map((doc: any) => [doc.notificationId, doc]));

        let Updated = 0;
        const Skipped: string[] = [];

        for (const Item of Updates) {
          const Doc = ById.get(Item.id);

          // Unknown ids are skipped: the VM3 POST may not have arrived yet.
          if (!Doc) {
            if (!Skipped.includes(Item.id)) Skipped.push(Item.id);
            continue;
          }

          const Set = await mergeForCaller(ctx, Doc, Item.update);
          if (Set) {
            await HealthNotificationModel.updateOne({ _id: Doc._id }, {
              $set: Set,
            });
            Object.assign(Doc, Set);
          }
          Updated++;
        }

        audit("notification.states", {
          vehicleId: Access.vehicleKey,
          updated: Updated,
          skipped: Skipped.length,
          result: 200,
        });

        return Response.data({ updated: Updated, skipped: Skipped });
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* VM4 Single notification state                                          */
  /* ---------------------------------------------------------------------- */

  @Patch("/vehicles/:vehicleId/notifications/:notificationId")
  public updateNotificationState(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm45", 60, Minute);

        const Raw = await readJsonBody(ctx, 4 * KB);
        const Update = validateStateUpdate(Raw);
        const Filter = {
          vehicleKey: Access.vehicleKey,
          notificationId: decodePathValue(ctx.router.params.notificationId),
        };

        const Existing = await HealthNotificationModel.findOne(Filter);
        if (!Existing) {
          return reject(404, "NOT_FOUND", "Notification not found.");
        }

        const Set = await mergeForCaller(ctx, Existing, Update);
        if (Set) {
          await HealthNotificationModel.updateOne({ _id: Existing._id }, {
            $set: Set,
          });
        }

        audit("notification.state", {
          vehicleId: Access.vehicleKey,
          id: Filter.notificationId,
          changed: !!Set,
          result: 200,
        });

        const Shown = { ...Existing, ...(Set ?? {}) };
        return Response.data(
          presentNotification(
            applyAlertState(
              Shown,
              await loadAlertStates(callerOf(ctx), [Shown]),
            ),
          ),
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* VM6/VM7 Notification preferences                                       */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/notification-preferences")
  public getPreferences(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm67", 10, Minute);

        const Doc = await NotificationPreferencesModel.findOne({
          vehicleKey: preferenceKey(ctx, Access),
        });

        return Response.data(
          ownPreferences(presentPreferences(Doc), Access) as any,
        );
      },
    };
  }

  @Put("/vehicles/:vehicleId/notification-preferences")
  public putPreferences(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm67", 10, Minute);

        const Raw = await readJsonBody(ctx, 16 * KB);
        const Valid = validatePreferences(Raw);
        await assertBodyVehicle(Raw.vehicleId, Access);
        await ensureVehicleProfile(Access);

        // Last-writer-wins by the client's updatedAt; an older write returns
        // the stored copy unchanged.
        const Stored = await upsertLatest(
          NotificationPreferencesModel,
          { ...Access, vehicleKey: preferenceKey(ctx, Access) },
          (existing) =>
            new Date(existing.clientUpdatedAt).getTime() <=
              Valid.updatedAt.getTime(),
          {
            preferences: Valid.preferences,
            clientUpdatedAt: Valid.updatedAt,
          },
        );

        audit("preferences.put", { vehicleId: Access.vehicleKey, result: 200 });

        return Response.data(
          ownPreferences(presentPreferences(Stored), Access) as any,
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* VM8/VM9 Alert thresholds                                               */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/alert-thresholds")
  public getThresholds(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm89", 10, Minute);

        const Doc = await AlertThresholdsModel.findOne({
          vehicleKey: Access.vehicleKey,
        });

        return Response.data(presentThresholds(Doc) as any);
      },
    };
  }

  @Put("/vehicles/:vehicleId/alert-thresholds")
  public putThresholds(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm89", 10, Minute);

        const Raw = await readJsonBody(ctx, 16 * KB);
        const Valid = validateThresholdsPut(Raw);
        await assertBodyVehicle(Raw.vehicleId, Access);
        await ensureVehicleProfile(Access);

        const Stored = await upsertLatest(
          AlertThresholdsModel,
          Access,
          (existing) =>
            !existing.userUpdatedAt ||
            new Date(existing.userUpdatedAt).getTime() <=
              Valid.updatedAt.getTime(),
          {
            userThresholds: Valid.userThresholds,
            userUpdatedAt: Valid.updatedAt,
          },
        );

        audit("thresholds.put", { vehicleId: Access.vehicleKey, result: 200 });

        return Response.data(presentThresholds(Stored) as any);
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* VM10 Upload or replace the custom image                                */
  /* ---------------------------------------------------------------------- */

  @Put("/vehicles/:vehicleId/image")
  public putImage(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm10", 10, Hour);

        const Key = requireIdempotencyKey(ctx, null);
        const ContentType = ctx.router.request.headers.get("content-type") ??
          "";

        if (!/^multipart\/form-data\s*;/i.test(ContentType)) {
          return reject(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "The image must be sent as multipart/form-data.",
          );
        }

        const Upload = await parseImageMultipart(
          await readLimitedBody(ctx),
          ContentType,
        );

        if (!Upload.image?.byteLength) invalid("image", "is required");
        if (!isSha256(Upload.sha256)) {
          invalid("sha256", "must be 64 lowercase hexadecimal characters");
        }

        const Image = Upload.image!;
        const Sha = Upload.sha256!;

        if (Key !== `vehicle-image:${Access.vehicleKey}:${Sha}`) {
          reject(
            422,
            "IDEMPOTENCY_KEY_MISMATCH",
            `Idempotency-Key must be "vehicle-image:${Access.vehicleKey}:<sha256>".`,
            "Idempotency-Key",
          );
        }

        if (Image.byteLength > MaxImageBytes) {
          reject(
            413,
            "IMAGE_TOO_LARGE",
            "لا يمكن أن يتجاوز حجم الصورة 2 ميغابايت.",
            "image",
          );
        }

        // JPEG by magic bytes, never by the declared type or file name.
        if (!hasJpegMagic(Image)) {
          reject(
            415,
            "UNSUPPORTED_MEDIA_TYPE",
            "صيغة الصورة غير مدعومة. يجب أن تكون JPEG.",
            "image",
          );
        }

        if ((await sha256Bytes(Image)) !== Sha) {
          reject(
            422,
            "HASH_MISMATCH",
            "sha256 does not match the uploaded bytes.",
            "sha256",
          );
        }

        const Inspection = inspectJpeg(Image);
        if (!Inspection.ok) {
          return reject(
            422,
            Inspection.code,
            Inspection.code === "IMAGE_DIMENSIONS"
              ? "أبعاد الصورة غير مقبولة."
              : "تعذّرت قراءة الصورة.",
            "image",
          );
        }

        // Same key and same bytes as the current image: no new version.
        const Current = await currentImage(Access.vehicleKey);
        if (Current && Current.uploadKey === Key) {
          return Response.data(await presentImage(ctx, Current));
        }

        await ensureVehicleProfile(Access);

        const Now = new Date();
        const Created = await VehicleImageModel.create({
          ...ownerFields(Access),
          imageId: `img_${crypto.randomUUID().replaceAll("-", "")}`,
          current: false,
          version: String(
            Math.max(Now.getTime(), Number(Current?.version ?? 0) + 1),
          ),
          sha256: await sha256Bytes(Inspection.stripped),
          contentType: "image/jpeg",
          sizeBytes: Inspection.stripped.byteLength,
          width: Inspection.width,
          height: Inspection.height,
          bytes: bytesToBase64(Inspection.stripped),
          uploadKey: Key,
          replacedAt: null,
          deletedAt: null,
          // Until promoted, an orphan from a failed request expires.
          expiresAt: new Date(Now.getTime() + ImageRetentionMs),
        });

        // Demote the previous image (kept 24 h), then promote the new one.
        // The partial unique index allows one current image per vehicle.
        let Promoted = false;
        for (let Attempt = 0; Attempt < 3 && !Promoted; Attempt++) {
          await VehicleImageModel.updateMany(
            {
              vehicleKey: Access.vehicleKey,
              current: true,
              imageId: { $ne: Created.imageId },
            },
            {
              $set: {
                current: false,
                replacedAt: new Date(),
                expiresAt: new Date(Date.now() + ImageRetentionMs),
              },
            },
          );

          try {
            await VehicleImageModel.updateOne({ _id: Created._id }, {
              $set: { current: true, expiresAt: null },
            });
            Promoted = true;
          } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
          }
        }

        if (!Promoted) {
          return reject(
            409,
            "CONFLICT",
            "The image is being replaced concurrently. Retry.",
          );
        }

        audit("image.put", {
          vehicleId: Access.vehicleKey,
          version: Created.version,
          result: 200,
        });

        return Response.data(
          await presentImage(ctx, { ...Created, current: true }),
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* VM11 Image metadata + short-lived URL                                  */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/image")
  public getImage(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm11", 30, Hour);

        const Current = await currentImage(Access.vehicleKey);

        return Response.data(
          Current
            ? await presentImage(ctx, Current)
            : await defaultImage(Access.vehicleKey),
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Image download (the URL returned by VM10/VM11)                         */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/image/content")
  public getImageContent(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Params = queryParams(ctx);
        const Signature = Params.get("signature");

        let VehicleKey: string;
        let Filter: Record<string, unknown>;

        if (Signature) {
          // The signature authorises this one object for ≤ 15 minutes.
          VehicleKey = (await normalizeVehicleKey(
            ctx.router.params.vehicleId ?? "",
          )) ?? "";
          const ImageId = Params.get("id") ?? "";

          if (
            !VehicleKey || !ImageId ||
            !(await verifyImageSignature(
              VehicleKey,
              ImageId,
              Params.get("expires") ?? "",
              Signature,
            ))
          ) {
            return reject(
              403,
              "FORBIDDEN",
              "The image link is invalid or has expired.",
            );
          }

          // Replaced or deleted images are no longer served.
          Filter = { vehicleKey: VehicleKey, imageId: ImageId, current: true };
        } else {
          const Access = await authorizeVehicle(ctx);
          VehicleKey = Access.vehicleKey;
          Filter = { vehicleKey: VehicleKey, current: true };
        }

        await assertRateLimit(ctx, VehicleKey, "image-content", 60, Minute);

        const Doc = await VehicleImageModel.findOne(Filter);
        if (!Doc) return reject(404, "NOT_FOUND", "Image not found.");

        return serveImage(Doc);
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* VM12 Restore the default image                                         */
  /* ---------------------------------------------------------------------- */

  @Delete("/vehicles/:vehicleId/image")
  public deleteImage(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "vm12", 10, Hour);

        // Soft delete: the bytes are removed by the TTL index after 24 h, and
        // signed URLs stop working immediately (only `current` is served).
        await VehicleImageModel.updateMany(
          { vehicleKey: Access.vehicleKey, current: true },
          {
            $set: {
              current: false,
              deletedAt: new Date(),
              expiresAt: new Date(Date.now() + ImageRetentionMs),
            },
          },
        );

        audit("image.delete", { vehicleId: Access.vehicleKey, result: 200 });

        return Response.data(null as any);
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* LM1 Record or update an anomaly episode                                */
  /* ---------------------------------------------------------------------- */

  @Put("/vehicles/:vehicleId/sensor-anomalies/:anomalyId")
  public putAnomaly(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "lm1", 60, Minute);

        const Raw = await readJsonBody(ctx, 16 * KB);
        const Valid = validateAnomalyRecord(Raw, Access.vehicleKey);
        await assertBodyVehicle(Raw.vehicleId, Access);

        const PathId = decodePathValue(ctx.router.params.anomalyId ?? "");
        if (Valid.record.id !== PathId) {
          reject(
            409,
            "ID_MISMATCH",
            "id does not match the anomaly id in the URL.",
            "id",
          );
        }

        const Filter = {
          vehicleKey: Access.vehicleKey,
          anomalyId: Valid.record.id,
        };
        const Set = {
          status: Valid.record.status,
          sensorKey: Valid.record.sensorKey,
          anomalyType: Valid.record.anomalyType,
          severity: Valid.record.severity,
          maxSeverity: Valid.record.maxSeverity,
          firstDetectedAt: Valid.dates.first,
          lastDetectedAt: Valid.dates.last,
          recoveredAt: Valid.dates.recovered,
          record: Valid.record,
        } as any;

        let Result: "created" | "updated" | null = null;

        for (let Attempt = 0; Attempt < 3 && !Result; Attempt++) {
          const Existing = await SensorAnomalyModel.findOne(Filter);

          if (Existing) {
            // Status only moves forward; the stored copy is kept on 409.
            if (isStatusRegression(Existing.status, Valid.record.status)) {
              audit("anomaly.put", {
                vehicleId: Access.vehicleKey,
                id: Valid.record.id,
                status: Valid.record.status,
                result: 409,
              });
              return reject(
                409,
                "STATUS_REGRESSION",
                `status cannot change from ${Existing.status} to ${Valid.record.status}.`,
                "status",
              );
            }

            // Conditional on the status read, so a concurrent transition is
            // re-checked instead of overwritten.
            const Updated = await SensorAnomalyModel.updateOne(
              { _id: Existing._id, status: Existing.status },
              { $set: Set },
            );
            if (Updated.matchedCount) Result = "updated";
            continue;
          }

          await ensureVehicleProfile(Access);

          try {
            await SensorAnomalyModel.create({
              ...ownerFields(Access),
              anomalyId: Valid.record.id,
              ...Set,
            });
            Result = "created";
          } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
          }
        }

        if (!Result) {
          return reject(
            409,
            "CONFLICT",
            "The anomaly is being updated concurrently. Retry.",
          );
        }

        audit("anomaly.put", {
          vehicleId: Access.vehicleKey,
          id: Valid.record.id,
          status: Valid.record.status,
          result: 200,
        });

        return Response.data(
          presentAnomaly(await SensorAnomalyModel.findOne(Filter)),
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* LM2 Anomaly history                                                    */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/sensor-anomalies")
  public listAnomalies(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "lm2", 30, Minute);

        const Params = queryParams(ctx);
        const Since = readSince(ctx);
        const Limit = readIntParam(Params, "limit", {
          min: 1,
          max: 500,
          fallback: 100,
        });

        const Docs = await SensorAnomalyModel.find({
          vehicleKey: Access.vehicleKey,
          ...(Since ? { lastDetectedAt: { $gte: Since } } : {}),
          ...anomalyStatusFilter(Params.get("status")),
        })
          .sort({ firstDetectedAt: -1 })
          .limit(Limit);

        return Response.data(Docs.map(presentAnomaly) as any);
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* LM3 AI-suggested reference ranges                                      */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/sensor-reference/suggest")
  public suggestReference(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await authorizeVehicle(ctx);
        await assertRateLimit(ctx, Access.vehicleKey, "lm3", 5, Day);

        const Raw = await readJsonBody(ctx, 16 * KB);
        const Valid = validateSuggestRequest(Raw);
        await assertBodyVehicle(Raw.vehicleId, Access);

        const Header = ctx.router.request.headers.get("idempotency-key")
          ?.trim();
        if (Header && Header !== `sensor-reference:${Access.vehicleKey}`) {
          reject(
            422,
            "IDEMPOTENCY_KEY_MISMATCH",
            `Idempotency-Key must be "sensor-reference:${Access.vehicleKey}".`,
            "Idempotency-Key",
          );
        }

        // A stored suggestion is reused (repeats, other devices): no second
        // model call within 30 days.
        const Stored = await AlertThresholdsModel.findOne({
          vehicleKey: Access.vehicleKey,
        });
        const StoredAt = Stored?.aiSuggested?.generatedAt
          ? new Date(Stored.aiSuggested.generatedAt).getTime()
          : 0;

        if (Stored?.aiSuggested && Date.now() - StoredAt < SuggestionReuseMs) {
          return Response.data(Stored.aiSuggested);
        }

        await assertAnalysisQuota(ctx);

        // One model call per vehicle at a time.
        const LockKey = `monitoring:lm3:lock:${Access.vehicleKey}`;
        if (await Store.incr(LockKey, { expiresInMs: 2 * Minute }) > 1) {
          return reject(
            429,
            "REQUEST_IN_PROGRESS",
            "A suggestion for this vehicle is already being prepared.",
          );
        }

        try {
          let Result;
          try {
            Result = await requestSensorReference({
              vehicle: {
                make: Access.vehicle.make,
                model: Access.vehicle.model,
                year: Access.vehicle.year,
              },
              supportedSensors: Valid.supportedSensors,
              protocol: Valid.protocol,
            });
          } catch (error) {
            const Code = error instanceof SensorReferenceError
              ? error.code
              : "AI_UNAVAILABLE";

            audit("reference.suggest", {
              vehicleId: Access.vehicleKey,
              result: Code,
            });

            // Not configured: nothing reliable can be suggested (data: null);
            // the app keeps its generic values.
            if (Code === "AI_NOT_CONFIGURED") return Response.data(null as any);

            throw fail(
              503,
              "AI_UNAVAILABLE",
              "خدمة الاقتراح غير متاحة حالياً. حاول لاحقاً.",
            ).header("Retry-After", "600");
          }

          const Suggestion = sanitizeSuggestion(Result.output, {
            vehicleKey: Access.vehicleKey,
            supportedSensors: Valid.supportedSensors,
            model: Result.modelName,
            generatedAt: new Date(),
          });

          audit("reference.suggest", {
            vehicleId: Access.vehicleKey,
            result: Suggestion ? 200 : "empty",
            ranges: Suggestion?.ranges.length ?? 0,
          });

          if (!Suggestion) return Response.data(null as any);

          await ensureVehicleProfile(Access);
          await upsertLatest(AlertThresholdsModel, Access, () => true, {
            aiSuggested: Suggestion,
          });

          return Response.data(Suggestion);
        } finally {
          await Store.del(LockKey).catch(() => {});
        }
      },
    };
  }
}
