// deno-lint-ignore-file no-explicit-any
/**
 * BACKEND_API_REQUIREMENTS.md §5 — data the app syncs through its outbox:
 *  N9–N10  maintenance plan       N11  odometer readings
 *  N12–N13 trips                  N14  live recordings
 *  N17     capability snapshots
 * ODOMETER_SYNCHRONIZATION_BACKEND_REQUIREMENTS.md:
 *  NO1     trip deletion          NO2–NO3 computed odometer and history
 *  (N15–N16 notifications: controllers/health-monitoring.ts)
 *  O1      report data (optional)
 */
import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRequestContext,
  type IRoute,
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
import { registeredVehicleFilter, VehicleModel } from "@Models/vehicle.ts";
import {
  CapabilitySnapshotModel,
  HealthScoreModel,
  LiveRecordingModel,
  MaintenancePlanModel,
  MultiSessionAnalysisModel,
  OdometerReadingModel,
  TripModel,
  TripRoutePartModel,
} from "@Models/health-extended.ts";
import { grantOf, guard } from "@Helpers/access-guard.ts";
import { notifyTripCompleted } from "@Jobs/fleet-alerts.service.ts";
import {
  assertRecordedInTime,
  isFull,
  isLateUpload,
  isOwnRecord,
  may,
  recordedBy,
  refuseForeignRecord,
  requirePermission,
  tripScope,
} from "@Helpers/member-rules.ts";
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
  publicDoc,
  queryParams,
  readJsonBody,
  readPage,
  readSinceParam,
  reject,
  resolveIdempotencyKey,
  resolveVehicle,
  runIdempotent,
} from "@Helpers/health-api.ts";
import {
  keepTripOdometerStart,
  mergeOdometerHistory,
  validateCapabilities,
  validateLiveRecording,
  validateMaintenancePlan,
  validateOdometerReading,
  validateTrip,
} from "@Helpers/health-validators.ts";
import {
  computeOdometer,
  ConfirmedOdometerSources,
  odometerDecreaseWarning,
  selectOdometerReference,
  toOdometerTrip,
} from "@Helpers/odometer.ts";
import { presentDtcRecord } from "@Helpers/dtc-lifecycle.ts";
import { presentScore } from "@Helpers/health-score.ts";
import { presentVehicleSpecs } from "@Helpers/vehicle-specs.ts";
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

const presentTrip = (doc: any) =>
  doc.deletedAt
    ? {
      trip_id: doc.tripId,
      deleted: true,
      received_at: new Date(doc.receivedAt).toISOString(),
    }
    : {
      ...doc.payload,
      received_at: new Date(doc.receivedAt).toISOString(),
    };

const presentOdometerReading = (doc: any) => ({
  km: doc.km,
  source: doc.source,
  recordedAt: new Date(doc.recordedAt).toISOString(),
  receivedAt: new Date(doc.createdAt).toISOString(),
  note: doc.note ?? null,
  warning: doc.warning ?? null,
});

const tripDeleted = (tripId: string) =>
  reject(
    Status.Conflict,
    "TRIP_DELETED",
    `Trip '${tripId}' was deleted and cannot be submitted again.`,
    "trip_id",
  );

const presentCapabilities = (doc: any) => ({
  ...doc.payload,
  vehicleId: doc.vehicleKey,
  reportedAt: new Date(doc.reportedAt).toISOString(),
  version: doc.version,
});

/** Readings that form the odometer reference (§6.11, NO2). */
const TrustedSources = [...ConfirmedOdometerSources];

@Controller("/health/", {
  name: "healthSync",
  middlewares: [guard(), scopeVehicleAccount()],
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

        const Sent = Valid.items.map(({ vehicleId: _v, ...item }: any) => ({
          ...item,
          vehicleId: Vehicle.key,
        }));
        // Every phone that knows an odometer reading sends this request, also
        // one whose plan is still empty. Without `maintenance.create` the
        // items are ignored, not refused: the app would repeat a 403 for days
        // (AUTHENTICATION_AND_FLEET_MANAGEMENT §4.2).
        const MayEditItems = may(ctx, "maintenance.create");
        const MayEditOdometer = may(ctx, "odometer.update");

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
            MayEditOdometer ? Valid.odometerHistory : [],
          );
          // An empty list never erases a stored plan.
          const Items = MayEditItems && Sent.length
            ? Sent
            : (Existing?.items as any[]) ?? [];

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

        const Shown = presentPlan(Plan);
        // With only `odometer.update`: the readings, not the plan (§4.2).
        return Response.data(
          (Shown && !may(ctx, "maintenance.view")
            ? { ...Shown, items: [] }
            : Shown) as any,
        );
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
        // Trip distance arrives as an estimated reading (§4.2).
        if (Valid.source !== "estimated") {
          requirePermission(ctx, "odometer.update");
        }
        assertRecordedInTime(ctx, Valid.recordedAt);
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

            const Before = await OdometerReadingModel.find({
              vehicleKey: Vehicle.key,
              source: { $in: TrustedSources as any },
              recordedAt: { $lt: Valid.recordedAt },
            }).project({ km: 1, source: 1, recordedAt: 1, note: 1 });

            const Warning = odometerDecreaseWarning(Valid.km, Before as any[]);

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
                ...(Warning && !isLateUpload(ctx) ? { warning: Warning } : {}),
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
        assertRecordedInTime(ctx, Valid.startedAt);
        const Recorder = await recordedBy(ctx, Valid.startedAt);

        const Key = resolveIdempotencyKey(ctx, Valid.tripId, "trip_id");

        // The same trip_id with another body is an edit, not a reused key
        // (ODOMETER_SYNCHRONIZATION §6.1): the replay key covers the body, so
        // only an identical body replays the stored result.
        const ReplayKey = Key ? await hashBody([Key, Raw]) : null;

        return await runIdempotent(
          {
            vehicleKey: Vehicle.key,
            scope: "trip",
            key: ReplayKey,
            body: Raw,
          },
          async () => {
            await ensureVehicleProfile(ctx, Vehicle);

            const Filter = { vehicleKey: Vehicle.key, tripId: Valid.tripId };

            // trip_id is unique per vehicle: a resubmission is an upsert and
            // the newest one received wins. completeness is stored as sent and
            // never upgraded. The deletedAt condition keeps a deleted trip
            // deleted, even against a concurrent delete.
            const upsert = () =>
              TripModel.updateOne(
                { ...Filter, deletedAt: null },
                {
                  $set: {
                    ...Filter,
                    ...(getAccountId(ctx)
                      ? { account: getAccountId(ctx) }
                      : {}),
                    startedAt: Valid.startedAt,
                    completeness: Valid.completeness,
                    // The first saved odometer.start_km never changes (§3).
                    payload: keepTripOdometerStart(Existing?.payload, Raw),
                    receivedAt: new Date(),
                    // An edit by someone else does not change the recorder.
                    ...(!Existing || isOwnRecord(ctx, Existing)
                      ? Recorder
                      : {}),
                  },
                  $setOnInsert: { createdAt: new Date() },
                },
                { upsert: true },
              );

            let Existing = await TripModel.findOne(Filter);
            if (Existing && !isFull(ctx) && !isOwnRecord(ctx, Existing)) {
              refuseForeignRecord(ctx);
            }
            if (Existing?.deletedAt) return tripDeleted(Valid.tripId);

            try {
              await upsert();
            } catch (error) {
              // Deleted or inserted concurrently: look again.
              if (!isDuplicateKeyError(error)) throw error;

              Existing = await TripModel.findOne(Filter);
              if (Existing?.deletedAt) return tripDeleted(Valid.tripId);

              await upsert();
            }

            // Fleet vehicles only; the alert never delays or fails the trip.
            const Registered = grantOf(ctx)?.vehicle;
            if (!Existing && Registered) {
              const Km = Raw.distance?.km;
              await notifyTripCompleted(
                Registered,
                Vehicle.key,
                Valid.tripId,
                typeof Km === "number" ? Km : null,
              ).catch(() => null);
            }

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
        const Since = readSinceParam(ctx);

        // With `since` (incremental read by received_at, oldest first),
        // deletions are returned as tombstones. Without it the list keeps its
        // original shape and leaves deleted trips out, for older app versions.
        const Filter = Since
          ? {
            vehicleKey: Vehicle.key,
            receivedAt: { $gte: Since },
            ...tripScope(ctx),
          }
          : { vehicleKey: Vehicle.key, deletedAt: null, ...tripScope(ctx) };

        const [Results, Total] = await Promise.all([
          TripModel.find(Filter)
            .sort(
              Since ? { receivedAt: 1, _id: 1 } : { startedAt: -1, _id: -1 },
            )
            .skip(Page.offset)
            .limit(Page.limit),
          TripModel.countDocuments(Filter),
        ]);

        return Response.data({
          results: Results.map(presentTrip).map((trip: any) => {
            if (may(ctx, "fuel.view")) return trip;
            const { fuel: _fuel, ...Rest } = trip;
            return Rest;
          }),
          totalCount: Total,
        });
      },
    };
  }

  @Delete("/vehicles/:vehicleId/trips/:tripId")
  public deleteTrip(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const TripId = decodePathValue(ctx.router.params.tripId ?? "");

        if (!TripId || TripId.length > 200) {
          return fail(
            Status.BadRequest,
            "INVALID_FIELD",
            "tripId must be 1–200 characters.",
            "tripId",
          );
        }

        // Own trips only; the vehicle's owner may delete any (§4.2).
        if (!isFull(ctx)) {
          const Trip = await TripModel.findOne({
            vehicleKey: Vehicle.key,
            tripId: TripId,
          });
          if (Trip && !isOwnRecord(ctx, Trip)) refuseForeignRecord(ctx);
        }

        // Idempotent: only the first delete sets the tombstone. receivedAt
        // moves so that readers using `since` see the deletion. A trip the
        // server never received has nothing to delete, and still succeeds.
        const Now = new Date();

        await TripModel.updateOne(
          { vehicleKey: Vehicle.key, tripId: TripId, deletedAt: null },
          { $set: { deletedAt: Now, receivedAt: Now } },
        );

        // The route (location data) goes with the trip; the summary stays
        // as a tombstone (owner decision T4-A, TRIP_ROUTE §6.5).
        await TripRoutePartModel.deleteMany({
          vehicleKey: Vehicle.key,
          tripId: TripId,
        });

        return Response.data({ tripId: TripId, deleted: true });
      },
    };
  }

  /* ---------------------------------------------------------------------- */
  /* NO2–NO3 Server-computed odometer                                       */
  /* ---------------------------------------------------------------------- */

  @Get("/vehicles/:vehicleId/odometer")
  public getOdometer(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const VehicleKey = Vehicle.key;

        const [Readings, LastTrip] = await Promise.all([
          OdometerReadingModel.find({
            vehicleKey: VehicleKey,
            source: { $in: TrustedSources as any },
          }).project({
            km: 1,
            source: 1,
            recordedAt: 1,
            note: 1,
            createdAt: 1,
          }),
          TripModel.findOne({ vehicleKey: VehicleKey })
            .sort({ receivedAt: -1 })
            .project({ receivedAt: 1 }),
        ]);

        const Reference = selectOdometerReference(Readings as any[]);

        // Only trips from the reference on can contribute (D5a).
        const Trips = Reference
          ? await TripModel.find({
            vehicleKey: VehicleKey,
            deletedAt: null,
            startedAt: { $gte: Reference.recordedAt },
          }).project({
            tripId: 1,
            startedAt: 1,
            "payload.ended_at": 1,
            "payload.duration_s": 1,
            "payload.distance.km": 1,
          })
          : [];

        const Result = computeOdometer(
          Readings as any[],
          Trips.map(toOdometerTrip),
        );

        // Every write that can change the value (a reading, or a trip being
        // stored, edited or deleted) moves this time forward, so it doubles
        // as a monotonic version.
        const Version = Readings.reduce(
          (latest: number, doc: any) =>
            Math.max(latest, new Date(doc.createdAt).getTime()),
          LastTrip?.receivedAt ? new Date(LastTrip.receivedAt).getTime() : 0,
        );

        return Response.data({
          ...Result,
          reference: Result.reference
            ? {
              ...Result.reference,
              recordedAt: Result.reference.recordedAt.toISOString(),
            }
            : null,
          version: Version,
          updatedAt: Version ? new Date(Version).toISOString() : null,
        });
      },
    };
  }

  @Get("/vehicles/:vehicleId/odometer/history")
  public listOdometerHistory(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Vehicle = await resolveVehicle(ctx);
        const Page = readPage(ctx);
        const Filter = { vehicleKey: Vehicle.key };

        const [Results, Total] = await Promise.all([
          OdometerReadingModel.find(Filter)
            .sort({ recordedAt: -1, _id: -1 })
            .skip(Page.offset)
            .limit(Page.limit),
          OdometerReadingModel.countDocuments(Filter),
        ]);

        return Response.data({
          results: Results.map(presentOdometerReading),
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
        assertRecordedInTime(ctx, Valid.startedAt);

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

  // N15–N16 notifications moved to controllers/health-monitoring.ts
  // (VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md VM2–VM5).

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
              ? VehicleModel.findOne(
                registeredVehicleFilter(Vehicle.key.slice(8)),
              )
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
            specs: presentVehicleSpecs((Registered as any)?.specs),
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
