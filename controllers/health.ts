// deno-lint-ignore-file no-explicit-any
import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRequestContext,
  type IRoute,
  parseQueryParams,
  Patch,
  Post,
  Put,
  RawResponse,
  Response,
} from "@Core/common/mod.ts";
import { type RouterContext, Status } from "oak";
import e from "validator";
import { VehicleModel } from "@Models/vehicle.ts";

import {
  DiagnosticScanModel,
  DtcObservationModel,
  DtcRecordModel,
  DtcStateSchema,
  HealthAssessmentModel,
  HealthPredictionModel,
  HealthReportModel,
  HealthTombstoneModel,
  InputDiagnosticScanSchema,
  MaintenanceRecordModel,
  PredictionFeedbackModel,
  RawUploadModel,
  ScanModeSchema,
  SensorReadingModel,
  VehicleProfileInputSchema,
  VehicleProfileModel,
  VinSchema,
} from "@Models/health.ts";
import {
  callerOf,
  grantOf,
  guard,
  requireBodyVehicle,
} from "@Helpers/access-guard.ts";
import {
  accountFilter,
  containsModifyingCommand,
  decodePathValue,
  DtcPattern,
  ensureProfile,
  fail,
  findProfile,
  getAccountId,
  isAccountAllowed,
  isDuplicateKeyError,
  normalizeDtcCodes,
  normalizeVehicleKey,
  ReadOnlyScanModes,
  scopeVehicleAccount,
  touchProfileScanTimes,
} from "@Helpers/health.ts";
import { recordEvent } from "@Helpers/auth.ts";
import {
  assertRecordedInTime,
  isFull,
  isLateUpload,
  isOwnRecord,
  may,
} from "@Helpers/member-rules.ts";
import { vehicleKeysOf } from "@Helpers/access.ts";
import { NotificationPreferencesModel } from "@Models/vehicle-monitoring.ts";
import { visibleVehicleIds } from "@Helpers/fleet-access.ts";
import {
  DtcClearEventModel,
  ExtendedVehicleModels,
  TripRoutePartModel,
} from "@Models/health-extended.ts";
import {
  backfillLegacyReads,
  type DtcReadEntry,
  DtcStates,
  presentDtcRecord,
  readFromScan,
  rebuildDtcLifecycle,
  recordDtcRead,
} from "@Helpers/dtc-lifecycle.ts";
import {
  assertRateLimit,
  validateAutomaticDetails,
} from "@Helpers/vehicle-monitoring.ts";
import {
  jsonByteLength,
  KB,
  MB,
  optionalTimestamp,
  parseIsoTimestamp,
  readJson,
  readJsonBody,
  reject,
  requireTimestamp,
} from "@Helpers/health-api.ts";

const ProfileListQuery = e.deepCast(e.object({
  search: e.optional(e.string().min(1).max(200)),
  vin: e.optional(e.string().min(1).max(17)),
  limit: e.optional(e.number().min(1).max(500)).default(50),
  offset: e.optional(e.number().min(0)).default(0),
}, { allowUnexpectedProps: true }));

const ScanListQuery = e.deepCast(e.object({
  mode: e.optional(ScanModeSchema),
  from: e.optional(e.date()),
  to: e.optional(e.date()),
  limit: e.optional(e.number().min(1).max(500)).default(100),
  offset: e.optional(e.number().min(0)).default(0),
}, { allowUnexpectedProps: true }));

const DtcListQuery = e.deepCast(e.object({
  active: e.optional(e.boolean()),
  state: e.optional(DtcStateSchema),
  from: e.optional(e.date()),
  to: e.optional(e.date()),
  limit: e.optional(e.number().min(1).max(500)).default(100),
  offset: e.optional(e.number().min(0)).default(0),
}, { allowUnexpectedProps: true }));

const HistoryQuery = e.deepCast(e.object({
  limit: e.optional(e.number().min(1).max(500)).default(100),
  offset: e.optional(e.number().min(0)).default(0),
}, { allowUnexpectedProps: true }));

const DtcObservationInputSchema = e.object({
  scanId: e.string().min(1).max(120),
  codes: e.array(e.string().min(1).max(16)).max(500),
  observedAt: e.date(),
  source: e.in(
    ["ecu", "adapter", "application", "user", "backend", "derived"] as const,
  ),
  ecu: e.optional(e.string().max(80)).default(""),
  protocol: e.optional(e.string().max(80)).default(""),
  raw: e.optional(e.string().max(65536)).default(""),
  freezeFrameCodes: e.optional(e.array(e.string().max(16)).max(500)).default(
    [],
  ),
  state: e.optional(DtcStateSchema).default("stored"),
  // Per-code state (Mode 03/07/0A/UDS) and reporting ECU; both optional.
  states: e.optional(e.or([e.null(), e.any()])),
  ecuByCode: e.optional(e.or([e.null(), e.any()])),
  odometerKm: e.optional(e.or([e.number().min(0).max(2000000), e.null()])),
}, { allowUnexpectedProps: true });

const ClearEventInputSchema = e.object({
  clearedAt: e.string().min(1).max(64),
  origin: e.in(["user_via_app", "workshop", "unknown"] as const),
}, { allowUnexpectedProps: true });

/** Scan payloads may carry a full ComprehensiveScanResult (≤ 512 KB). */
const MaxScanDetailsBytes = 512 * KB;
const MaxScanBodyBytes = 5 * MB;

const MigrationBodySchema = e.object({
  fromVehicleId: e.string().min(1).max(300),
  targetProfile: e.optional(e.or([
    e.object({
      displayName: e.optional(e.string().min(1).max(200)),
      vin: e.optional(e.or([VinSchema, e.null()])),
      make: e.optional(e.or([e.string(), e.null()])),
      model: e.optional(e.or([e.string(), e.null()])),
      year: e.optional(e.or([e.number().int().min(1886).max(3000), e.null()])),
      notes: e.optional(e.string().max(10000)),
    }, { allowUnexpectedProps: true }),
    e.null(),
  ])),
}, { allowUnexpectedProps: true });

const moveRecords = async (
  model: any,
  fromKey: string,
  toKey: string,
) => {
  const Records = await model.find({ vehicleKey: fromKey });
  let Moved = 0;

  for (const Record of Records) {
    try {
      await model.updateOne(
        { _id: Record._id },
        { $set: { vehicleKey: toKey } },
      );
      Moved++;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;

      // The target already has the same uniquely-keyed record. The source
      // copy is therefore redundant.
      await model.deleteOne({ _id: Record._id });
      Moved++;
    }
  }

  return Moved;
};

@Controller("/health/", {
  name: "health",
  middlewares: [guard(), scopeVehicleAccount()],
})
export default class HealthController extends BaseController {
  /* ---------------------------------------------------------------------- */
  /* Vehicle profiles                                                       */
  /* ---------------------------------------------------------------------- */

  // Lists across vehicles need a signed-in account: without one this returned
  // every profile (AUTHENTICATION_AND_FLEET_MANAGEMENT §24 phase 0).
  @Get("/vehicles/profiles")
  public listProfiles(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Query = await ProfileListQuery.validate(
          parseQueryParams(ctx.router.request.url.search),
          { name: "health.profiles.query" },
        );

        // The caller's own profiles and those of reachable fleet vehicles.
        const Shared = await VehicleModel.find({
          _id: { $in: await visibleVehicleIds(callerOf(ctx)!) },
        } as any);
        const Visible = {
          $or: [
            accountFilter(ctx, {}),
            {
              key: { $in: Shared.flatMap((item: any) => vehicleKeysOf(item)) },
            },
          ],
        };
        const Filter: Record<string, any> = { $and: [Visible] };

        // TASK-009: the profile of a vehicle being deleted is not listed.
        const Deleting: any[] = await VehicleModel.collection.find(
          {
            account: callerOf(ctx)!.account._id,
            deletionStartedAt: { $type: "date" },
          } as any,
          { projection: { _id: 1, id: 1 } },
        ).toArray();
        if (Deleting.length) {
          Filter.$and.push({
            key: { $nin: Deleting.flatMap((item) => vehicleKeysOf(item)) },
          });
        }

        if (Query.vin) Filter.vin = Query.vin.trim().toUpperCase();

        if (Query.search) {
          const Pattern = new RegExp(
            Query.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
            "i",
          );

          Filter.$or = [
            { displayName: Pattern },
            { vin: Pattern },
            { key: Pattern },
          ];
        }

        const Results = await VehicleProfileModel.find(Filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip(Query.offset)
          .limit(Query.limit);

        return Response.data({
          totalCount: await VehicleProfileModel.countDocuments(Filter),
          results: Results,
        });
      },
    };
  }

  @Get("/vehicles/:vehicleId/profile")
  public getProfile(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Profile = await findProfile(ctx.router.params.vehicleId);

        if (!Profile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Vehicle profile not found.",
          );
        }

        return Response.data(Profile);
      },
    };
  }

  @Put("/vehicles/:vehicleId/profile")
  public putProfile(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Body = await VehicleProfileInputSchema.validate(
          await readJson(ctx),
          { name: "health.profile.body" },
        );

        const Key = await normalizeVehicleKey(ctx.router.params.vehicleId);

        if (!Key) {
          return fail(
            Status.BadRequest,
            "INVALID_VEHICLE_ID",
            "A valid vehicle id is required.",
            "vehicleId",
          );
        }

        const Vin = Body.vin ? Body.vin.trim().toUpperCase() : null;

        if (Vin) {
          const VinOwner = await VehicleProfileModel.findOne({
            vin: Vin,
            key: { $ne: Key },
            ...accountFilter(ctx),
          });

          if (VinOwner) {
            return fail(
              Status.Conflict,
              "VIN_ALREADY_REGISTERED",
              "This VIN is already linked to another vehicle profile.",
              "vin",
            );
          }
        }

        const Existing = await VehicleProfileModel.findOne({ key: Key });
        const Account = getAccountId(ctx);

        if (Existing) {
          const Changes = {
            displayName: Body.displayName.trim(),
            vin: Vin,
            make: Body.make ?? null,
            model: Body.model ?? null,
            year: Body.year ?? null,
            notes: Body.notes ?? "",
          };

          await VehicleProfileModel.updateOne(
            { _id: Existing._id },
            { $set: Changes },
          );

          const Updated = await VehicleProfileModel.findOne({
            _id: Existing._id,
          });

          return Response.data((Updated ?? {}) as Record<string, any>);
        }

        const Created = await VehicleProfileModel.create({
          key: Key,
          id: Key,
          ...(Account ? { account: Account } : {}),
          displayName: Body.displayName.trim(),
          vin: Vin,
          make: Body.make ?? null,
          model: Body.model ?? null,
          year: Body.year ?? null,
          notes: Body.notes ?? "",
          firstScanAt: null,
          lastScanAt: null,
        });

        return Response.statusCode(Status.OK).data(Created);
      },
    };
  }

  @Post("/vehicles/:vehicleId/migrate")
  public migrateVehicle(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Body = await MigrationBodySchema.validate(
          await readJson(ctx),
          { name: "health.migrate.body" },
        );

        // The path vehicle was checked by the guard; this one is in the body.
        await requireBodyVehicle(ctx, Body.fromVehicleId, "owner");

        const FromKey = await normalizeVehicleKey(Body.fromVehicleId);
        const ToKey = await normalizeVehicleKey(ctx.router.params.vehicleId);

        if (!FromKey || !ToKey) {
          return fail(
            Status.BadRequest,
            "INVALID_VEHICLE_ID",
            "Both source and target vehicle ids are required.",
            "vehicleId",
          );
        }

        if (FromKey === ToKey) {
          return fail(
            Status.BadRequest,
            "INVALID_MIGRATION",
            "Source and target vehicle ids must be different.",
            "fromVehicleId",
          );
        }

        const Target = await ensureProfile(
          ToKey,
          Body.targetProfile ?? undefined,
          getAccountId(ctx),
        );

        if (!Target) {
          return fail(
            Status.BadRequest,
            "INVALID_TARGET_VEHICLE",
            "The target vehicle profile could not be created.",
            "targetProfile",
          );
        }

        const FromProfile = await VehicleProfileModel.findOne({
          key: FromKey,
        });

        if (!FromProfile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Source vehicle profile not found.",
            "fromVehicleId",
          );
        }

        if (!isAccountAllowed(ctx, FromProfile)) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Source vehicle profile not found.",
            "fromVehicleId",
          );
        }

        const Moved: Record<string, number> = {};

        Moved.scans = await moveRecords(DiagnosticScanModel, FromKey, ToKey);
        Moved.observations = await moveRecords(
          DtcObservationModel,
          FromKey,
          ToKey,
        );
        Moved.readings = await moveRecords(SensorReadingModel, FromKey, ToKey);
        Moved.maintenance = await moveRecords(
          MaintenanceRecordModel,
          FromKey,
          ToKey,
        );
        Moved.assessments = await moveRecords(
          HealthAssessmentModel,
          FromKey,
          ToKey,
        );
        Moved.reports = await moveRecords(HealthReportModel, FromKey, ToKey);
        Moved.rawUploads = await moveRecords(RawUploadModel, FromKey, ToKey);
        Moved.predictions = await moveRecords(
          HealthPredictionModel,
          FromKey,
          ToKey,
        );
        Moved.predictionFeedback = await moveRecords(
          PredictionFeedbackModel,
          FromKey,
          ToKey,
        );
        Moved.tombstones = await moveRecords(
          HealthTombstoneModel,
          FromKey,
          ToKey,
        );

        for (const Model of ExtendedVehicleModels) {
          Moved[(Model as any).name ?? "extended"] = await moveRecords(
            Model,
            FromKey,
            ToKey,
          );
        }

        const RebuiltDtcs = await rebuildDtcLifecycle(ToKey);

        const SourceDtcs = await DtcRecordModel.find({ vehicleKey: FromKey });

        if (SourceDtcs.length) {
          await DtcRecordModel.deleteMany({ vehicleKey: FromKey });
          Moved.dtcs = RebuiltDtcs;
        } else {
          Moved.dtcs = RebuiltDtcs;
        }

        await VehicleProfileModel.updateOne(
          { key: FromKey },
          { $set: { migratedTo: ToKey } },
        );

        return Response.data({
          fromVehicleId: FromKey,
          toVehicleId: ToKey,
          migrated: Moved,
          profile: await VehicleProfileModel.findOne({ key: ToKey }),
        });
      },
    };
  }

  @Delete("/vehicles/:vehicleId")
  public deleteVehicle(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Key = await normalizeVehicleKey(ctx.router.params.vehicleId);
        const Profile = Key
          ? await VehicleProfileModel.findOne({ key: Key })
          : null;

        if (!Key || !Profile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Vehicle profile not found.",
          );
        }

        await Promise.all([
          DiagnosticScanModel.deleteMany({ vehicleKey: Key }),
          DtcObservationModel.deleteMany({ vehicleKey: Key }),
          DtcRecordModel.deleteMany({ vehicleKey: Key }),
          SensorReadingModel.deleteMany({ vehicleKey: Key }),
          MaintenanceRecordModel.deleteMany({ vehicleKey: Key }),
          HealthAssessmentModel.deleteMany({ vehicleKey: Key }),
          HealthReportModel.deleteMany({ vehicleKey: Key }),
          RawUploadModel.deleteMany({ vehicleKey: Key }),
          HealthPredictionModel.deleteMany({ vehicleKey: Key }),
          PredictionFeedbackModel.deleteMany({ vehicleKey: Key }),
          // Resources of BACKEND_API_REQUIREMENTS.md §5 (analyses, scores,
          // baselines, trips, notifications, plan, odometer, capabilities…).
          ...ExtendedVehicleModels.map((Model: any) =>
            Model.deleteMany({ vehicleKey: Key })
          ),
          // Members' own preferences are stored under `<key>#<account>`.
          NotificationPreferencesModel.collection.deleteMany({
            vehicleKey: { $gte: `${Key}#`, $lt: `${Key}$` },
          }),
          // Routes are not in ExtendedVehicleModels (never migrated), but
          // they go with the vehicle (TRIP_ROUTE_AND_TELEMETRY §6.5).
          TripRoutePartModel.deleteMany({ vehicleKey: Key }),
        ]);

        await recordEvent(ctx, "vehicle.health_deleted", {
          accountId: callerOf(ctx)?.account._id,
          targetType: "vehicle",
          targetId: Key,
        });

        await HealthTombstoneModel.create({
          entity: "vehicle",
          entityId: Key,
          vehicleKey: Key,
          ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
          deletedAt: new Date(),
        });

        await VehicleProfileModel.deleteOne({ key: Key });

        return RawResponse.statusCode(Status.NoContent);
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Diagnostic scans                                                       */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/scans")
  public createScan(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const RawBody = await readJsonBody(ctx, MaxScanBodyBytes);

        // §2.9: timestamps must carry an explicit offset; never guess.
        const StartedAt = requireTimestamp(RawBody.startedAt, "startedAt");
        assertRecordedInTime(ctx, StartedAt);
        const CompletedAt = optionalTimestamp(
          RawBody.completedAt,
          "completedAt",
        );

        for (
          const [Field, Items] of [
            ["rawRecords", RawBody.rawRecords],
            ["sensorReadings", RawBody.sensorReadings],
          ] as const
        ) {
          if (!Array.isArray(Items)) continue;

          Items.forEach((item: any, index: number) => {
            if (item?.recordedAt === undefined || item?.recordedAt === null) {
              return;
            }

            const Result = parseIsoTimestamp(item.recordedAt, {
              allowFutureSkewMinutes: null,
            });

            if (!Result.ok) {
              reject(
                422,
                Result.code,
                `${Field}[${index}].recordedAt ${Result.message}.`,
                `${Field}[${index}].recordedAt`,
              );
            }
          });
        }

        if (
          RawBody.details !== undefined && RawBody.details !== null &&
          (typeof RawBody.details !== "object" ||
            Array.isArray(RawBody.details))
        ) {
          return fail(
            Status.BadRequest,
            "INVALID_FIELD",
            "details must be an object or null.",
            "details",
          );
        }

        if (
          RawBody.details && jsonByteLength(RawBody.details) >
            MaxScanDetailsBytes
        ) {
          return fail(
            Status.RequestEntityTooLarge,
            "DETAILS_TOO_LARGE",
            "details cannot exceed 512 KB.",
            "details",
          );
        }

        const Body = await InputDiagnosticScanSchema.validate(
          RawBody,
          { name: "health.scan.body" },
        );

        const PathVehicle = decodePathValue(ctx.router.params.vehicleId)
          .replace(/^vehicle:/, "");
        if (PathVehicle.startsWith("veh_")) {
          const Vehicle = await VehicleModel.findOne({ id: PathVehicle });
          if (!Vehicle) {
            return fail(
              Status.NotFound,
              "VEHICLE_NOT_FOUND",
              "Vehicle not found.",
            );
          }
          if (
            (Body.vin &&
              Body.vin.toUpperCase() !== Vehicle.vin.toUpperCase()) ||
            (Body.vehicleSnapshot?.vin &&
              Body.vehicleSnapshot.vin.toUpperCase() !==
                Vehicle.vin.toUpperCase())
          ) {
            return fail(
              Status.Conflict,
              "VIN_MISMATCH",
              "The VIN does not match the selected vehicle.",
              "vin",
            );
          }
        }

        if (CompletedAt && CompletedAt < StartedAt) {
          return fail(
            Status.BadRequest,
            "INVALID_SCAN_TIMES",
            "completedAt cannot be before startedAt.",
            "completedAt",
          );
        }

        if (
          Body.vehicleId &&
          (await normalizeVehicleKey(Body.vehicleId)) !==
            (await normalizeVehicleKey(ctx.router.params.vehicleId))
        ) {
          return fail(
            Status.Conflict,
            "VEHICLE_ID_MISMATCH",
            "The vehicle id in the body does not match the URL.",
            "vehicleId",
          );
        }

        if (Body.readOnly !== true && ReadOnlyScanModes.has(Body.mode)) {
          return fail(
            Status.BadRequest,
            "READ_ONLY_VIOLATION",
            "Diagnostic scans must be readOnly=true.",
            "readOnly",
          );
        }

        const ModifyingRecord = Body.rawRecords.find((record) =>
          containsModifyingCommand(record.command)
        );

        if (ModifyingRecord) {
          return fail(
            422,
            "NOT_READ_ONLY",
            "A scan cannot contain a clearing, modifying or ECU-configuration command.",
            "rawRecords",
          );
        }

        // VM1: automatic sessions (VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md)
        // carry a structured `details` and are limited to 2 per minute.
        const Automatic = RawBody.details?.trigger === "automatic";

        if (Automatic) {
          validateAutomaticDetails(RawBody.details);

          const LimitKey = await normalizeVehicleKey(
            ctx.router.params.vehicleId,
          );
          if (LimitKey) {
            await assertRateLimit(ctx, LimitKey, "vm1", 2, 60_000);
          }
        }

        const PathScanId = ctx.router.params.scanId
          ? decodePathValue(ctx.router.params.scanId)
          : undefined;

        if (PathScanId && Body.id.trim() !== PathScanId) {
          return fail(
            Status.Conflict,
            "SCAN_ID_MISMATCH",
            "The scan id in the body does not match the URL.",
            "id",
          );
        }

        // Validation is complete; only now may the request write anything.
        const Profile = await ensureProfile(
          ctx.router.params.vehicleId,
          undefined,
          getAccountId(ctx),
        );

        if (!Profile) {
          return fail(
            Status.BadRequest,
            "INVALID_VEHICLE_ID",
            "A valid vehicle id is required.",
            "vehicleId",
          );
        }

        const ScanId = PathScanId ?? Body.id.trim();

        const {
          _id: _ignoredId,
          account: _ignoredAccount,
          createdAt: _ignoredCreatedAt,
          updatedAt: _ignoredUpdatedAt,
          vehicleKey: _ignoredVehicleKey,
          scanId: _ignoredScanId,
          ...ScanFields
        } = Body as typeof Body & Record<string, any>;
        const Doc = {
          ...ScanFields,
          vehicleKey: Profile.key,
          scanId: ScanId,
          startedAt: StartedAt,
          completedAt: CompletedAt,
          // §2.11: missing / null means unknown and is stored as null.
          milOn: typeof RawBody.milOn === "boolean" ? RawBody.milOn : null,
          dtcCount: typeof Body.dtcCount === "number" ? Body.dtcCount : null,
          ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
          vin: Body.vin ? Body.vin.trim().toUpperCase() : null,
          dtcCodes: normalizeDtcCodes(Body.dtcCodes),
          freezeFrameCodes: normalizeDtcCodes(Body.freezeFrameCodes),
          pendingCodes: normalizeDtcCodes(Body.pendingCodes ?? []),
          permanentCodes: normalizeDtcCodes(Body.permanentCodes ?? []),
          firmwareVersion: Body.firmwareVersion ?? null,
          odometerKm: Body.odometerKm ?? null,
          odometerSource: Body.odometerSource ?? null,
          userNotes: Body.userNotes ?? null,
          details: RawBody.details ?? null,
          // Echoed exactly; the client verifies id, vehicleId and vin.
          vehicleId: Body.vehicleId?.trim() || Profile.key,
        };
        // Who recorded it: such a person may read it back without
        // `diagnostics.history` (AUTHENTICATION_AND_FLEET_MANAGEMENT §4.2).
        const Recorder = callerOf(ctx)
          ? { recordedByAccountId: callerOf(ctx)!.account._id }
          : {};

        const Existing = await DiagnosticScanModel.findOne({
          vehicleKey: Profile.key,
          scanId: ScanId,
        });

        if (Existing) {
          if (
            (!isFull(ctx) && !isOwnRecord(ctx, Existing)) ||
            new Date(Existing.startedAt).getTime() !== StartedAt.getTime() ||
            (Existing.vin && Body.vin &&
              Existing.vin !== Body.vin.toUpperCase())
          ) {
            return fail(
              Status.Conflict,
              "SCAN_CONFLICT",
              "This scan id belongs to a different session.",
              "id",
            );
          }
          await DiagnosticScanModel.updateOne(
            { _id: Existing._id },
            {
              $set: {
                ...Doc,
                updatedAt: new Date(
                  Math.max(
                    Date.now(),
                    new Date(Existing.updatedAt).getTime() + 1,
                  ),
                ),
              },
            },
          );
        } else {
          try {
            await DiagnosticScanModel.create({ ...Doc, ...Recorder });
          } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
            return fail(
              Status.Conflict,
              "SCAN_CONFLICT",
              "A scan with this id already exists. Retrieve it before retrying.",
              "id",
            );
          }
        }

        await touchProfileScanTimes(Profile.key, StartedAt, CompletedAt);

        const Saved = await DiagnosticScanModel.findOne({
          vehicleKey: Profile.key,
          scanId: ScanId,
        });

        // H3 item 5: the DTC lifecycle is updated from dtcCodes, pendingCodes
        // and permanentCodes. An explicit H9 observation for the same scan
        // takes precedence over this derived read.
        if (Saved) {
          await recordDtcRead(readFromScan(Saved));
          await rebuildDtcLifecycle(Profile.key);
        }

        // After the assignment ended: the id only, no data (§10.10).
        if (isLateUpload(ctx)) {
          return Response
            .statusCode(Existing ? Status.OK : Status.Created)
            .data({ id: ScanId });
        }

        return Response
          .statusCode(Existing ? Status.OK : Status.Created)
          .data((Saved ?? {}) as Record<string, any>);
      },
    };
  }

  /**
   * Preferred idempotent contract for clients. POST remains available for
   * backwards compatibility and uses the same upsert implementation.
   */
  @Put("/vehicles/:vehicleId/scans/:scanId")
  public putScan(route: IRoute) {
    return this.createScan(route);
  }

  @Patch("/vehicles/:vehicleId/scans/:scanId/analysis")
  public updateScanAnalysis(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Profile = await findProfile(ctx.router.params.vehicleId);
        if (!Profile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Vehicle profile not found.",
          );
        }
        const Scan = await DiagnosticScanModel.findOne({
          vehicleKey: Profile.key,
          scanId: decodePathValue(ctx.router.params.scanId),
        });
        if (!Scan) {
          return fail(
            Status.NotFound,
            "SCAN_NOT_FOUND",
            "Diagnostic scan not found.",
          );
        }

        const Match = ctx.router.request.headers.get("if-match")?.trim()
          .replace(/^"|"$/g, "");
        if (!Match || !Number.isFinite(Date.parse(Match))) {
          return fail(
            Status.BadRequest,
            "INVALID_IF_MATCH",
            "If-Match must contain the scan's updatedAt timestamp.",
          );
        }
        const Body = await readJson(ctx);
        if (
          !Body || typeof Body !== "object" || Array.isArray(Body) ||
          !Object.hasOwn(Body, "dtcAnalysis") ||
          (Body.dtcAnalysis !== null &&
            (typeof Body.dtcAnalysis !== "object" ||
              Array.isArray(Body.dtcAnalysis)))
        ) {
          return fail(
            Status.BadRequest,
            "INVALID_ANALYSIS",
            "dtcAnalysis must be an object or null.",
            "dtcAnalysis",
          );
        }
        if (JSON.stringify(Body.dtcAnalysis).length > 262144) {
          return fail(
            Status.BadRequest,
            "ANALYSIS_TOO_LARGE",
            "dtcAnalysis is too large.",
            "dtcAnalysis",
          );
        }
        const Result = await DiagnosticScanModel.updateOne(
          { _id: Scan._id, updatedAt: new Date(Match) },
          {
            $set: {
              dtcAnalysis: Body.dtcAnalysis,
              updatedAt: new Date(Math.max(Date.now(), Date.parse(Match) + 1)),
            },
          },
        );
        if (!Result.matchedCount) {
          return fail(
            Status.PreconditionFailed,
            "SCAN_VERSION_MISMATCH",
            "The scan has changed. Reload it before saving analysis.",
          );
        }
        const UpdatedScan = await DiagnosticScanModel.findOne({
          _id: Scan._id,
        });
        if (!UpdatedScan) {
          return fail(
            Status.NotFound,
            "SCAN_NOT_FOUND",
            "Diagnostic scan not found.",
          );
        }
        return Response.data(UpdatedScan);
      },
    };
  }

  @Get("/vehicles/:vehicleId/scans")
  public listScans(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Profile = await findProfile(ctx.router.params.vehicleId);

        if (!Profile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Vehicle profile not found.",
          );
        }

        const Query = await ScanListQuery.validate(
          parseQueryParams(ctx.router.request.url.search),
          { name: "health.scans.query" },
        );

        const Filter: Record<string, any> = { vehicleKey: Profile.key };

        if (Query.mode) Filter.mode = Query.mode;

        if (Query.from || Query.to) {
          Filter.completedAt = {
            ...(Query.from ? { $gte: Query.from } : {}),
            ...(Query.to ? { $lte: Query.to } : {}),
          };
        }

        const Results = await DiagnosticScanModel.find(Filter)
          .sort({ completedAt: -1, startedAt: -1, _id: -1 })
          .skip(Query.offset)
          .limit(Query.limit);

        const Count = await DiagnosticScanModel.countDocuments(Filter);

        return Response.data({
          count: Count,
          totalCount: Count,
          scans: Results,
          results: Results,
        });
      },
    };
  }

  @Get("/vehicles/:vehicleId/scans/:scanId")
  public getScan(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Profile = await findProfile(ctx.router.params.vehicleId);

        if (!Profile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Vehicle profile not found.",
          );
        }

        const Scan = await DiagnosticScanModel.findOne({
          vehicleKey: Profile.key,
          scanId: decodePathValue(ctx.router.params.scanId),
        });

        // With only `diagnostics.run`: the caller's own scans. Anything else
        // is unknown, not forbidden: the app reads a scan before saving it.
        if (
          !Scan ||
          (!may(ctx, "diagnostics.history") && !isOwnRecord(ctx, Scan))
        ) {
          return fail(
            Status.NotFound,
            "SCAN_NOT_FOUND",
            "Diagnostic scan not found.",
          );
        }

        return Response.data(Scan);
      },
    };
  }

  @Get("/vehicles/:vehicleId/scans/:scanId/freeze-frame")
  public getFreezeFrame(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Profile = await findProfile(ctx.router.params.vehicleId);

        if (!Profile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Vehicle profile not found.",
          );
        }

        const Scan = await DiagnosticScanModel.findOne({
          vehicleKey: Profile.key,
          scanId: decodePathValue(ctx.router.params.scanId),
        });

        // With only `diagnostics.run`: the caller's own scans. Anything else
        // is unknown, not forbidden: the app reads a scan before saving it.
        if (
          !Scan ||
          (!may(ctx, "diagnostics.history") && !isOwnRecord(ctx, Scan))
        ) {
          return fail(
            Status.NotFound,
            "SCAN_NOT_FOUND",
            "Diagnostic scan not found.",
          );
        }

        const FreezeFrameCodes = normalizeDtcCodes(Scan.freezeFrameCodes ?? []);

        const normalizeHex = (value: string | undefined) =>
          (value ?? "").replace(/\s+/g, "").toUpperCase();

        const FreezeFrameHex = FreezeFrameCodes.map((code) =>
          normalizeHex(code.slice(1))
        );

        return Response.data({
          scanId: Scan.scanId,
          freezeFrameCodes: FreezeFrameCodes,
          rawRecords: (Scan.rawRecords ?? []).filter((record: any) => {
            const Command = normalizeHex(record.command);
            const ResponseText = normalizeHex(record.rawResponse);

            return FreezeFrameCodes.includes(record.command) ||
              Command.startsWith("02") ||
              /freeze/i.test(record.decodedSummary ?? "") ||
              FreezeFrameHex.some((hex) =>
                Command.includes(hex) || ResponseText.includes(hex)
              );
          }),
          available: FreezeFrameCodes.length > 0,
          unavailable: FreezeFrameCodes.length ? [] : [{
            feature: "Freeze frame",
            reason: "The ECU did not report freeze-frame data in this scan.",
            source: "application",
          }],
        });
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* DTCs                                                                   */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/dtcs/observations")
  public observeDtcs(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const RawBody = await readJsonBody(ctx, 1024 * KB);
        const ObservedAt = requireTimestamp(RawBody.observedAt, "observedAt");
        const Body = await DtcObservationInputSchema.validate(
          RawBody,
          { name: "health.dtcs.body" },
        );

        const InvalidCode = Body.codes
          .map((code) => code.trim().toUpperCase())
          .find((code) => !DtcPattern.test(code));

        if (InvalidCode) {
          return fail(
            Status.BadRequest,
            "INVALID_DTC_CODE",
            `'${InvalidCode}' is not a valid OBD-II diagnostic trouble code.`,
            "codes",
          );
        }

        const States: Record<string, string> = {};
        const EcuByCode: Record<string, string> = {};

        for (
          const [Field, Target, Check] of [
            [
              "states",
              States,
              (value: unknown) =>
                typeof value === "string" &&
                (DtcStates as readonly string[]).includes(value),
            ],
            [
              "ecuByCode",
              EcuByCode,
              (value: unknown) =>
                typeof value === "string" && value.length <= 80,
            ],
          ] as const
        ) {
          const Value = (Body as any)[Field];

          if (Value === undefined || Value === null) continue;

          if (typeof Value !== "object" || Array.isArray(Value)) {
            return fail(
              422,
              "INVALID_FIELD",
              `${Field} must be an object of {code: value}.`,
              Field,
            );
          }

          for (const [Code, Item] of Object.entries(Value)) {
            if (!Check(Item)) {
              return fail(
                422,
                "INVALID_FIELD",
                `${Field}.${Code} has an unsupported value.`,
                `${Field}.${Code}`,
              );
            }

            Target[Code.trim().toUpperCase()] = Item as string;
          }
        }

        const Profile = await findProfile(ctx.router.params.vehicleId);
        const ScanId = Body.scanId.trim();
        const Scan = Profile
          ? await DiagnosticScanModel.findOne({
            vehicleKey: Profile.key,
            scanId: ScanId,
          })
          : null;

        if (!Profile || !Scan) {
          return fail(
            Status.Conflict,
            "SCAN_NOT_FOUND_FOR_VEHICLE",
            "The referenced diagnostic scan does not exist for this vehicle.",
            "scanId",
          );
        }

        const FreezeFrameCodes = normalizeDtcCodes(Body.freezeFrameCodes ?? []);
        const DefaultState = Body.state ?? "stored";

        const Entries: DtcReadEntry[] = normalizeDtcCodes(Body.codes).map((
          code,
        ) => ({
          code,
          state: States[code] ?? DefaultState,
          ecu: EcuByCode[code] ?? "",
          freezeFrame: FreezeFrameCodes.includes(code),
        }));

        // Unique per (vehicle, scanId): a replay replaces the same read and
        // never increments counters twice.
        await recordDtcRead({
          vehicleKey: Profile.key,
          ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
          scanId: ScanId,
          observedAt: ObservedAt,
          codesObserved: Scan.status !== "failed",
          entries: Entries,
          source: Body.source,
          ecu: Body.ecu ?? "",
          protocol: Body.protocol ?? "",
          raw: Body.raw ?? "",
          odometerKm: Body.odometerKm ??
            (typeof Scan.odometerKm === "number" ? Scan.odometerKm : null),
          origin: "observation",
        });

        await rebuildDtcLifecycle(Profile.key);

        const Records = await DtcRecordModel.find({
          vehicleKey: Profile.key,
        }).sort({ activeInLatestScan: -1, lastSeenAt: -1 });

        return Response.data(Records.map(presentDtcRecord));
      },
    };
  }

  @Post("/vehicles/:vehicleId/dtcs/clear-events")
  public recordClearEvent(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const RawBody = await readJsonBody(ctx, 16 * KB);
        const ClearedAt = requireTimestamp(RawBody.clearedAt, "clearedAt");
        const Body = await ClearEventInputSchema.validate(
          RawBody,
          { name: "health.dtcs.clear.body" },
        );

        const Key = await normalizeVehicleKey(ctx.router.params.vehicleId);
        const Known = Key
          ? (await VehicleProfileModel.exists({ key: Key })) ||
            (Key.startsWith("vehicle:") &&
              await VehicleModel.exists({ id: Key.slice(8) }))
          : false;

        if (!Key || !Known) {
          return fail(Status.NotFound, "NOT_FOUND", "Vehicle not found.");
        }

        const Profile = await ensureProfile(Key, undefined, getAccountId(ctx));

        if (!Profile) {
          return fail(
            Status.BadRequest,
            "INVALID_VEHICLE_ID",
            "A valid vehicle id is required.",
            "vehicleId",
          );
        }

        // Legacy history must be converted before the clear is replayed.
        await backfillLegacyReads(Profile.key);

        const Filter = {
          vehicleKey: Profile.key,
          clearedAt: ClearedAt,
          origin: Body.origin,
        };

        let Event = await DtcClearEventModel.findOne(Filter);
        let Created = false;

        if (!Event) {
          try {
            Event = await DtcClearEventModel.create({
              ...Filter,
              eventId: `clr_${crypto.randomUUID().replaceAll("-", "")}`,
              ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
            });
            Created = true;
          } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
            Event = await DtcClearEventModel.findOne(Filter);
          }
        }

        await rebuildDtcLifecycle(Profile.key);

        await recordEvent(ctx, "dtc.cleared", {
          accountId: callerOf(ctx)?.account._id,
          targetType: "vehicle",
          targetId: grantOf(ctx)?.key,
        });

        return Response
          .statusCode(Created ? Status.Created : Status.OK)
          .data({
            id: Event?.eventId,
            clearedAt: ClearedAt.toISOString(),
            origin: Body.origin,
          });
      },
    };
  }

  @Get("/vehicles/:vehicleId/dtcs")
  public listDtcs(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Profile = await findProfile(ctx.router.params.vehicleId);

        if (!Profile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Vehicle profile not found.",
          );
        }

        const Query = await DtcListQuery.validate(
          parseQueryParams(ctx.router.request.url.search),
          { name: "health.dtcs.query" },
        );

        const Filter: Record<string, any> = { vehicleKey: Profile.key };

        if (typeof Query.active === "boolean") {
          Filter.activeInLatestScan = Query.active;
        }

        if (Query.state) Filter.status = Query.state;

        if (Query.from || Query.to) {
          Filter.lastSeenAt = {
            ...(Query.from ? { $gte: Query.from } : {}),
            ...(Query.to ? { $lte: Query.to } : {}),
          };
        }

        const Results = await DtcRecordModel.find(Filter)
          .sort({ activeInLatestScan: -1, lastSeenAt: -1, _id: -1 })
          .skip(Query.offset)
          .limit(Query.limit);

        const Count = await DtcRecordModel.countDocuments(Filter);

        const Presented = Results.map(presentDtcRecord);

        return Response.data({
          count: Count,
          totalCount: Count,
          dtcs: Presented,
          results: Presented,
        });
      },
    };
  }

  @Get("/vehicles/:vehicleId/dtcs/:code/history")
  public dtcHistory(_route: IRoute) {
    return {
      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Profile = await findProfile(ctx.router.params.vehicleId);

        if (!Profile) {
          return fail(
            Status.NotFound,
            "VEHICLE_NOT_FOUND",
            "Vehicle profile not found.",
          );
        }

        const Query = await HistoryQuery.validate(
          parseQueryParams(ctx.router.request.url.search),
          { name: "health.dtc-history.query" },
        );

        const Code = decodePathValue(ctx.router.params.code).toUpperCase();

        const Filter = { vehicleKey: Profile.key, code: Code };

        const Observations = await DtcObservationModel.find(Filter)
          .sort({ observedAt: -1, _id: -1 })
          .skip(Query.offset)
          .limit(Query.limit);

        return Response.data({
          code: Code,
          totalCount: await DtcObservationModel.countDocuments(Filter),
          observations: Observations,
        });
      },
    };
  }
}
