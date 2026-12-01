// deno-lint-ignore-file no-explicit-any
/**
 * BACKEND_API_REQUIREMENTS.md §5 — data the app syncs through its outbox:
 *  N9–N10  maintenance plan       N11  odometer readings
 *  N12–N13 trips                  N14  live recordings
 *  N15–N16 notifications          N17  capability snapshots
 *  O1      report data (optional)
 */
import {
  BaseController,
  Controller,
  Get,
  type IRequestContext,
  type IRoute,
  Patch,
  Post,
  Put,
  Response,
} from "@Core/common/mod.ts";
import { type RouterContext, Status } from "oak";

import {
  DiagnosticScanModel,
  DtcRecordModel,
  MaintenanceRecordModel,
  VehicleProfileModel,
} from "@Models/health.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import {
  CapabilitySnapshotModel,
  HealthNotificationModel,
  HealthScoreModel,
  LiveRecordingModel,
  MaintenancePlanModel,
  MultiSessionAnalysisModel,
  OdometerReadingModel,
  TripModel,
} from "@Models/health-extended.ts";
import {
  decodePathValue,
  fail,
  getAccountId,
  isDuplicateKeyError,
  scopeVehicleAccount,
} from "@Helpers/health.ts";
import {
  assertSameVehicle,
  ensureVehicleProfile,
  hashBody,
  KB,
  MB,
  parseIsoTimestamp,
  publicDoc,
  queryParams,
  readJsonBody,
  readPage,
  reject,
  resolveIdempotencyKey,
  resolveVehicle,
  runIdempotent,
} from "@Helpers/health-api.ts";
import {
  mergeOdometerHistory,
  validateCapabilities,
  validateLiveRecording,
  validateMaintenancePlan,
  validateOdometerReading,
  validateTrip,
} from "@Helpers/health-validators.ts";
import { presentNotification } from "@Helpers/notifications.ts";
import { presentDtcRecord } from "@Helpers/dtc-lifecycle.ts";
import { presentScore } from "@Helpers/health-score.ts";
import { presentAnalysis } from "@Jobs/multi-session-analysis.service.ts";

const presentPlan = (doc: any) =>
  doc
    ? {
      schema: doc.schema,
      vehicleId: doc.vehicleId,
      generatedAt: doc.generatedAt
        ? new Date(doc.generatedAt).toISOString()
        : null,
      items: doc.items ?? [],
      odometerHistory: doc.odometerHistory ?? [],
      updatedAt: new Date(doc.updatedAt).toISOString(),
      version: doc.version,
    }
    : null;

const presentTrip = (doc: any) => ({
  ...doc.payload,
  received_at: new Date(doc.receivedAt).toISOString(),
});

const presentCapabilities = (doc: any) => ({
  ...doc.payload,
  vehicleId: doc.vehicleKey,
  reportedAt: new Date(doc.reportedAt).toISOString(),
  version: doc.version,
});

/** Trust order for the "last trusted reading" check (§6.11). */
const TrustedSources = ["ecu", "manual"];

@Controller("/health/", {
  name: "healthSync",
  middlewares: [scopeVehicleAccount()],
})
export default class HealthSyncController extends BaseController {
  /* ---------------------------------------------------------------------- */
  /* N9–N10 Maintenance plan                                                */
  /* ---------------------------------------------------------------------- */

  @Put("/vehicles/:vehicleId/maintenance-plan")
  public putMaintenancePlan(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 256 * KB);
        const Valid = validateMaintenancePlan(Raw);

        await assertSameVehicle(Raw.vehicleId, Vehicle, "vehicleId");

        for (const [Index, Item] of Valid.items.entries()) {
          await assertSameVehicle(
            (Item as any).vehicleId,
            Vehicle,
            `items[${Index}].vehicleId`,
          );
        }

        const IfMatch = ctx.router.request.headers.get("if-match")?.trim()
          .replace(/^W\//, "").replace(/^"|"$/g, "");

        if (IfMatch !== undefined && IfMatch !== "" && !/^\d+$/.test(IfMatch)) {
          return fail(
            Status.BadRequest,
            "INVALID_IF_MATCH",
            "If-Match must contain the plan version.",
          );
        }

        await ensureVehicleProfile(ctx, Vehicle);

        const Items = Valid.items.map(({ vehicleId: _v, ...item }: any) => ({
          ...item,
          vehicleId: Vehicle.key,
        }));

        for (let Attempt = 0; Attempt < 3; Attempt++) {
          const Existing = await MaintenancePlanModel.findOne({
            vehicleKey: Vehicle.key,
          });

          if (IfMatch && String(Existing?.version ?? 0) !== IfMatch) {
            return fail(
              Status.PreconditionFailed,
              "PLAN_VERSION_MISMATCH",
              "The maintenance plan has changed. Reload it before saving.",
            );
          }

          // Append/merge: server odometer history is never deleted because
          // the phone sent fewer readings.
          const History = mergeOdometerHistory(
            (Existing?.odometerHistory as any[]) ?? [],
            Valid.odometerHistory,
          );

          if (!Existing) {
            try {
              const Created = await MaintenancePlanModel.create({
                vehicleKey: Vehicle.key,
                ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
                schema: "maintenance_plan.v1",
                vehicleId: Vehicle.key,
                generatedAt: Valid.generatedAt,
                items: Items,
                odometerHistory: History,
                version: 1,
              });

              return Response.data(presentPlan(Created) as any);
            } catch (error) {
              if (!isDuplicateKeyError(error)) throw error;
              continue;
            }
          }

          const Unchanged = (await hashBody(Items)) ===
              (await hashBody(Existing.items ?? [])) &&
            History.length === (Existing.odometerHistory ?? []).length;

          // Replaying the same PUT does not create a new version.
          if (Unchanged) return Response.data(presentPlan(Existing) as any);

          const Result = await MaintenancePlanModel.updateOne(
            { _id: Existing._id, version: Existing.version },
            {
              $set: {
                generatedAt: Valid.generatedAt,
                items: Items,
                odometerHistory: History,
                version: Existing.version + 1,
              },
            },
          );

          if (Result.modifiedCount) {
            return Response.data(
              presentPlan(
                await MaintenancePlanModel.findOne({ _id: Existing._id }),
              ) as any,
            );
          }
        }

        return fail(
          Status.Conflict,
          "PLAN_CONFLICT",
          "The maintenance plan is being updated concurrently. Retry.",
        );
      },
    };
  }

  @Get("/vehicles/:vehicleId/maintenance-plan")
  public getMaintenancePlan(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Plan = await MaintenancePlanModel.findOne({
          vehicleKey: Vehicle.key,
        });

        return Response.data(presentPlan(Plan) as any);
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* N11 Odometer                                                           */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/odometer")
  public submitOdometer(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 16 * KB);
        const Valid = validateOdometerReading(Raw);
        const Key = resolveIdempotencyKey(ctx, null, "Idempotency-Key");

        return await runIdempotent(
          { vehicleKey: Vehicle.key, scope: "odometer", key: Key, body: Raw },
          async () => {
            const Filter = {
              vehicleKey: Vehicle.key,
              recordedAt: Valid.recordedAt,
              km: Valid.km,
              source: Valid.source,
            };

            // The same reading (time + km + source) is stored once; an ecu
            // reading is never overwritten by an estimated one.
            const Existing = await OdometerReadingModel.findOne(Filter);

            if (Existing) {
              return {
                status: Status.OK,
                data: {
                  accepted: true,
                  ...(Existing.warning ? { warning: Existing.warning } : {}),
                },
              };
            }

            const LastTrusted = await OdometerReadingModel.findOne({
              vehicleKey: Vehicle.key,
              source: { $in: TrustedSources as any },
              recordedAt: { $lt: Valid.recordedAt },
            }).sort({ recordedAt: -1 });

            const Warning = LastTrusted && Valid.km < LastTrusted.km
              ? "ODOMETER_DECREASED"
              : null;

            await ensureVehicleProfile(ctx, Vehicle);

            try {
              await OdometerReadingModel.create({
                ...Filter,
                ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
                note: Valid.note,
                warning: Warning,
              });
            } catch (error) {
              if (!isDuplicateKeyError(error)) throw error;
            }

            return {
              status: Status.Created,
              data: {
                accepted: true,
                ...(Warning ? { warning: Warning } : {}),
              },
            };
          },
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* N12–N13 Trips                                                          */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/trips")
  public submitTrip(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 512 * KB);
        const Valid = validateTrip(Raw);

        await assertSameVehicle(Raw.vehicle_id, Vehicle, "vehicle_id");

        const Key = resolveIdempotencyKey(ctx, Valid.tripId, "trip_id");

        return await runIdempotent(
          { vehicleKey: Vehicle.key, scope: "trip", key: Key, body: Raw },
          async () => {
            await ensureVehicleProfile(ctx, Vehicle);

            const Filter = { vehicleKey: Vehicle.key, tripId: Valid.tripId };
            const Existing = await TripModel.findOne(Filter);

            // trip_id is unique per vehicle: a resubmission is an upsert.
            // completeness is stored as sent and never upgraded.
            await TripModel.updateOne(
              Filter,
              {
                $set: {
                  ...Filter,
                  ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
                  startedAt: Valid.startedAt,
                  completeness: Valid.completeness,
                  payload: Raw,
                  receivedAt: new Date(),
                },
                $setOnInsert: { createdAt: new Date() },
              },
              { upsert: true },
            );

            return {
              status: Existing ? Status.OK : Status.Created,
              data: { tripId: Valid.tripId },
            };
          },
        );
      },
    };
  }

  @Get("/vehicles/:vehicleId/trips")
  public listTrips(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Page = readPage(ctx);
        const Filter = { vehicleKey: Vehicle.key };

        const [Results, Total] = await Promise.all([
          TripModel.find(Filter)
            .sort({ startedAt: -1, _id: -1 })
            .skip(Page.offset)
            .limit(Page.limit),
          TripModel.countDocuments(Filter),
        ]);

        return Response.data({
          results: Results.map(presentTrip),
          totalCount: Total,
        });
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* N14 Live recordings                                                    */
  /* ---------------------------------------------------------------------- */

  @Post("/vehicles/:vehicleId/live-recordings")
  public submitLiveRecording(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 5 * MB);
        const Valid = validateLiveRecording(Raw);

        await assertSameVehicle(Raw.vehicleId, Vehicle, "vehicleId");

        const Key = resolveIdempotencyKey(
          ctx,
          Valid.recordingId,
          "recordingId",
        );

        return await runIdempotent(
          {
            vehicleKey: Vehicle.key,
            scope: "live-recording",
            key: Key,
            body: Raw,
          },
          async () => {
            const Result = {
              recordingId: Valid.recordingId,
              sampleCount: Valid.sampleCount,
            };

            if (Valid.recordingId) {
              const Existing = await LiveRecordingModel.findOne({
                vehicleKey: Vehicle.key,
                recordingId: Valid.recordingId,
              });

              if (Existing) {
                if (
                  (await hashBody(Existing.payload)) !== (await hashBody(Raw))
                ) {
                  reject(
                    Status.Conflict,
                    "IDEMPOTENCY_KEY_REUSED",
                    "This recordingId was already submitted with different data.",
                    "recordingId",
                  );
                }

                return { status: Status.OK, data: Result };
              }
            }

            await ensureVehicleProfile(ctx, Vehicle);

            try {
              await LiveRecordingModel.create({
                vehicleKey: Vehicle.key,
                ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
                recordingId: Valid.recordingId,
                startedAt: Valid.startedAt,
                endedAt: Valid.endedAt,
                sampleCount: Valid.sampleCount,
                payload: Raw,
              });
            } catch (error) {
              if (!isDuplicateKeyError(error)) throw error;
              return { status: Status.OK, data: Result };
            }

            return { status: Status.Created, data: Result };
          },
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* N15–N16 Notifications                                                  */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/notifications")
  public listNotifications(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Since = queryParams(ctx).get("since");
        const Filter: Record<string, any> = { vehicleKey: Vehicle.key };

        if (Since) {
          const Parsed = parseIsoTimestamp(Since, {
            allowFutureSkewMinutes: null,
          });

          if (!Parsed.ok) {
            return fail(
              Status.BadRequest,
              Parsed.code,
              `since ${Parsed.message}.`,
              "since",
            );
          }

          Filter.createdAt = { $gt: Parsed.date };
        }

        const Docs = await HealthNotificationModel.find(Filter)
          .sort({ createdAt: -1 })
          .limit(Since ? 500 : 100);

        return Response.data(Docs.map(presentNotification) as any);
      },
    };
  }

  @Patch("/vehicles/:vehicleId/notifications/:notificationId")
  public markNotification(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 4 * KB);

        if (typeof Raw.read !== "boolean") {
          return fail(
            422,
            "INVALID_FIELD",
            "read must be a boolean.",
            "read",
          );
        }

        const Filter = {
          vehicleKey: Vehicle.key,
          notificationId: decodePathValue(ctx.router.params.notificationId),
        };

        const Existing = await HealthNotificationModel.findOne(Filter);

        if (!Existing) {
          return fail(Status.NotFound, "NOT_FOUND", "Notification not found.");
        }

        if (Existing.read !== Raw.read) {
          await HealthNotificationModel.updateOne(Filter, {
            $set: { read: Raw.read },
          });
        }

        return Response.data(
          presentNotification({ ...Existing, read: Raw.read }),
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* N17 Capabilities                                                       */
  /* ---------------------------------------------------------------------- */

  @Put("/vehicles/:vehicleId/capabilities")
  public putCapabilities(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Raw = await readJsonBody(ctx, 256 * KB);
        const Valid = validateCapabilities(Raw);

        await assertSameVehicle(Raw.vehicleId, Vehicle, "vehicleId");
        await ensureVehicleProfile(ctx, Vehicle);

        const BodyHash = await hashBody(Raw);

        for (let Attempt = 0; Attempt < 3; Attempt++) {
          const Latest = await CapabilitySnapshotModel.findOne({
            vehicleKey: Vehicle.key,
          }).sort({ version: -1 });

          // Replaying the same PUT returns the same snapshot.
          if (Latest && (await hashBody(Latest.payload)) === BodyHash) {
            return Response.data(presentCapabilities(Latest));
          }

          try {
            // Previous snapshots are kept as history.
            const Created = await CapabilitySnapshotModel.create({
              vehicleKey: Vehicle.key,
              ...(getAccountId(ctx) ? { account: getAccountId(ctx) } : {}),
              version: (Latest?.version ?? 0) + 1,
              reportedAt: Valid.reportedAt,
              scanId: Valid.scanId,
              payload: Raw,
            });

            return Response.data(presentCapabilities(Created));
          } catch (error) {
            if (!isDuplicateKeyError(error)) throw error;
          }
        }

        return fail(
          Status.Conflict,
          "CAPABILITIES_CONFLICT",
          "Capabilities are being updated concurrently. Retry.",
        );
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* O1 Report data (optional)                                              */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/report-data")
  public reportData(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const RawIds = queryParams(ctx).get("scanIds");
        const ScanIds = Array.from(
          new Set(
            (RawIds ?? "").split(",").map((id) => id.trim()).filter(Boolean),
          ),
        );

        if (ScanIds.length > 20) {
          return fail(
            Status.BadRequest,
            "INVALID_QUERY",
            "scanIds cannot contain more than 20 ids.",
            "scanIds",
          );
        }

        const Scans = ScanIds.length
          ? await DiagnosticScanModel.find({
            vehicleKey: Vehicle.key,
            scanId: { $in: ScanIds },
          }).sort({ startedAt: 1 })
          : await DiagnosticScanModel.find({ vehicleKey: Vehicle.key })
            .sort({ completedAt: -1, startedAt: -1 })
            .limit(1);

        if (ScanIds.length && Scans.length !== ScanIds.length) {
          return fail(
            Status.NotFound,
            "NOT_FOUND",
            "One or more scans were not found for this vehicle.",
            "scanIds",
          );
        }

        const [Profile, Registered, Dtcs, Score, Analyses, Maintenance] =
          await Promise.all([
            VehicleProfileModel.findOne({ key: Vehicle.key }),
            Vehicle.key.startsWith("vehicle:")
              ? VehicleModel.findOne({ id: Vehicle.key.slice(8) })
              : Promise.resolve(null),
            DtcRecordModel.find({ vehicleKey: Vehicle.key })
              .sort({ activeInLatestScan: -1, lastSeenAt: -1 })
              .limit(500),
            HealthScoreModel.findOne({ vehicleKey: Vehicle.key })
              .sort({ generatedAt: -1 }),
            MultiSessionAnalysisModel.find({
              vehicleKey: Vehicle.key,
              status: "completed",
            }).sort({ generatedAt: -1 }).limit(5),
            MaintenanceRecordModel.find({ vehicleKey: Vehicle.key })
              .sort({ performedAt: -1 })
              .limit(100),
          ]);

        if (!Profile && !Registered && !Scans.length) {
          return Response.data(null as any);
        }

        return Response.data({
          vehicle: {
            vehicleId: Vehicle.key,
            displayName: Profile?.displayName ??
              (Registered as any)?.vehicle_name ?? null,
            vin: Profile?.vin ?? (Registered as any)?.vin ?? null,
            make: Profile?.make ?? (Registered as any)?.make ?? null,
            model: Profile?.model ?? (Registered as any)?.model ?? null,
            year: Profile?.year ?? (Registered as any)?.year ?? null,
          },
          scans: Scans.map(publicDoc),
          dtcs: Dtcs.map(presentDtcRecord),
          healthScore: presentScore(Score),
          analyses: Analyses.map((doc: any) => presentAnalysis(doc)),
          maintenance: Maintenance.map(publicDoc),
          generatedAt: new Date().toISOString(),
        });
      },
    };
  }
}
