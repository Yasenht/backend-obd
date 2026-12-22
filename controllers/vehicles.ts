import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRequestContext,
  type IRoute,
  parseQueryParams,
  Post,
  Put,
  RawResponse,
  Response,
  Versioned,
} from "@Core/common/mod.ts";
import { queryValidator, responseValidator } from "@Core/common/validators.ts";
import { type RouterContext, Status } from "oak";
import e from "validator";
import { ObjectId } from "mongo";

import {
  InputVehicleSchema,
  normalizeVehicleFields,
  VehicleModel,
} from "@Models/vehicle.ts";
import {
  InputVehicleTelemetrySchema,
  VehicleTelemetryModel,
} from "@Models/vehicle-telemetry.ts";
import { callerOf, grantOf, guard } from "@Helpers/access-guard.ts";
import { eraseVehicle } from "@Helpers/account-deletion.ts";
import { deleteVehicle as removeVehicle } from "@Helpers/vehicle-deletion.ts";
import { reachedVehicleLimit } from "@Helpers/vehicle-limit.ts";
import { may } from "@Helpers/member-rules.ts";
import { fleetContext, visibleVehicleIds } from "@Helpers/fleet-access.ts";
import { recordEvent } from "@Helpers/auth.ts";
import { claimVehicle } from "@Helpers/vehicle-claims.ts";
import { ensureProfile, fail, getAccountId } from "@Helpers/health.ts";
import { answer, problem, problemBody } from "@Helpers/envelope.ts";
import { isPlainObject, readJson, readJsonBody } from "@Helpers/health-api.ts";
import {
  normalizeVehicleSpecs,
  parseVehicleSpecs,
  presentVehicleSpecs,
  specsValidationError,
  VehicleSpecsMaxBytes,
} from "@Helpers/vehicle-specs.ts";

const ParamsSchema = e.object({
  id: e.string().min(1).max(80),
});

const SearchQuerySchema = e.deepCast(e.object(
  {
    search: e.optional(e.string().min(1).max(120)).describe(
      "Partial vehicle name or VIN search term",
    ),
    q: e.optional(e.string().min(1).max(120)).describe(
      "Alias of the search parameter",
    ),
    query: e.optional(e.string().min(1).max(120)).describe(
      "Alias of the search parameter",
    ),
    vin: e.optional(e.string().min(1).max(17)).describe(
      "Exact VIN to search for",
    ),
    vehicle_name: e.optional(e.string().min(1).max(120)).describe(
      "Partial vehicle name to search for",
    ),
    offset: e.optional(e.number().min(0)).default(0),
    limit: e.optional(e.number().min(1).max(100)).default(20),
    includeTotalCount: e.optional(e.boolean()).default(true),
    owned: e.optional(e.boolean()).describe(
      "true: the caller's own vehicles, without a search term (TASK-009)",
    ),
  },
  { allowUnexpectedProps: true },
));

const FullVinPattern = /^[A-HJ-NPR-Z0-9]{17}$/;

const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isDuplicateKeyError = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: number }).code === 11000;

/** `null` matches vehicles without an owner; the schema has no null type. */
// deno-lint-ignore no-explicit-any
const ownerOrNone = (account: ObjectId | undefined): any => account ?? null;

/** Vehicles not being deleted (TASK-009); the schema has no null type. */
// deno-lint-ignore no-explicit-any
const NotDeleting: any = { deletionStartedAt: null };

/** Without an account only ownerless vehicles match. */
const vehicleFilter = (id: string, account: ObjectId | undefined) => ({
  account: ownerOrNone(account),
  $or: [
    { id },
    ...(ObjectId.isValid(id) ? [{ _id: new ObjectId(id) }] : []),
  ],
});

/**
 * Search vehicles by name or VIN.
 *
 * This handler is shared by `GET /vehicles/` and `GET /vehicles/search/`.
 * A search term is always required so that the API never returns the
 * complete vehicle collection by accident.
 */
const buildSearchHandler = (route: IRoute) =>
  new Versioned().add("1.0.0", {
    shape: () => ({
      query: SearchQuerySchema.toSample(),

      return: responseValidator(
        e.object({
          totalCount: e.optional(e.number()),

          results: e.array(VehicleModel.getSchema()),
        }),
      ).toSample(),
    }),

    handler: async (
      ctx: IRequestContext<RouterContext<string>>,
    ) => {
      const Query = await SearchQuerySchema.validate(
        parseQueryParams(ctx.router.request.url.search),
        { name: `${route.scope}.query` },
      );

      // TASK-009: the caller's own vehicles, which are the ones they can
      // delete. Fleet vehicles owned by others are not listed.
      if (Query.owned) {
        const Owner = callerOf(ctx);
        if (!Owner) {
          throw RawResponse.statusCode(401).body(
            problemBody(ctx, problem(401, "UNAUTHENTICATED")),
            "application/json",
          );
        }
        const Mine = { account: Owner.account._id, ...NotDeleting };
        const Count = await VehicleModel.countDocuments(Mine);
        return Response.data({
          count: Count,
          totalCount: Query.includeTotalCount ? Count : undefined,
          results: await VehicleModel
            .find(Mine)
            .sort({ createdAt: -1, _id: -1 })
            .skip(Query.offset)
            .limit(Query.limit),
        });
      }

      const SearchTerm = (Query.search ?? Query.q ?? Query.query ?? "")
        .trim();

      const Vin = (Query.vin ?? "").trim().toUpperCase();

      const VehicleName = (Query.vehicle_name ?? "").trim();

      if (!SearchTerm && !Vin && !VehicleName) {
        return Response
          .statusCode(Status.BadRequest)
          .message(
            "A search query is required. Provide 'search' (or 'q'/'query'), 'vin', or 'vehicle_name'.",
          );
      }

      const Conditions: Array<Record<string, unknown>> = [];

      if (SearchTerm) {
        const Pattern = new RegExp(escapeRegExp(SearchTerm), "i");

        Conditions.push({
          $or: [
            { vin: Pattern },
            { vehicle_name: Pattern },
          ],
        });
      }

      if (Vin) Conditions.push({ vin: Vin });

      if (VehicleName) {
        Conditions.push({
          vehicle_name: new RegExp(escapeRegExp(VehicleName), "i"),
        });
      }

      // AUTHENTICATION_AND_FLEET_MANAGEMENT §24 phase 0: without a token only
      // a complete VIN answers, and only for a vehicle without an owner. A
      // partial or name search would list other people's vehicles.
      const Account = getAccountId(ctx);
      const FullVin = [Vin, SearchTerm.toUpperCase()].find((value) =>
        FullVinPattern.test(value)
      );

      if (!Account && !FullVin) {
        return Response.data({
          count: 0,
          totalCount: Query.includeTotalCount ? 0 : undefined,
          results: [],
        });
      }

      const Caller = callerOf(ctx);
      // A vehicle being deleted is never listed (TASK-009).
      const Filters: Record<string, unknown> = Caller
        ? {
          $and: [
            {
              $or: [
                { account: Caller.account._id },
                { _id: { $in: await visibleVehicleIds(Caller) } },
              ],
            },
            NotDeleting,
            ...Conditions,
          ],
        }
        : { account: null, vin: FullVin, ...NotDeleting };

      const Results = await VehicleModel
        .find(Filters)
        .sort({ createdAt: -1, _id: -1 })
        .skip(Query.offset)
        .limit(Query.limit);

      const Count = await VehicleModel.countDocuments(Filters);

      return Response.data({
        count: Count,
        totalCount: Query.includeTotalCount ? Count : undefined,

        results: Results,
      });
    },
  });

/**
 * Who owns a newly registered vehicle (AUTHENTICATION_AND_FLEET_MANAGEMENT
 * §10.4). A car registered by a fleet-managed account belongs to the fleet's
 * owner: it must not leave with an employee.
 */
// deno-lint-ignore no-explicit-any
const registrationOwner = async (ctx: any): Promise<ObjectId | undefined> => {
  const Caller = callerOf(ctx);
  if (!Caller) return undefined;
  if (Caller.account.accountType !== "fleet_managed") {
    return Caller.account._id;
  }

  const Context = Caller.account.managedByFleetId &&
    await fleetContext(Caller, Caller.account.managedByFleetId);
  if (!Context?.permissions.has("fleet.vehicles.manage")) {
    throw RawResponse.statusCode(403).body(
      problemBody(ctx, problem(403, "FORBIDDEN")),
      "application/json",
    );
  }
  return Context.fleet.ownerAccountId;
};

@Controller("/vehicles/", {
  name: "vehicles",
  middlewares: [guard()],
})
export default class VehiclesController extends BaseController {
  @Post("/")
  public create(route: IRoute) {
    const BodySchema = InputVehicleSchema;

    return new Versioned().add("1.0.0", {
      shape: () => ({
        body: BodySchema.toSample(),

        return: responseValidator(
          VehicleModel.getSchema(),
        ).toSample(),
      }),

      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Raw = await readJson(ctx);

        // C3: `specs` is optional and validated on its own. Unknown keys
        // inside it are ignored rather than failing the registration
        // (VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md §7.3).
        const { specs: RawSpecs, ...RawVehicle } = isPlainObject(Raw)
          ? Raw
          : { specs: undefined };

        const Body = await BodySchema.validate(
          normalizeVehicleFields(isPlainObject(Raw) ? RawVehicle : Raw),
          { name: `${route.scope}.body` },
        );

        const Specs = RawSpecs === undefined || RawSpecs === null
          ? null
          : parseVehicleSpecs(RawSpecs, { unknownKeys: "ignore" });

        const Account = await registrationOwner(ctx);
        let Existing = await VehicleModel.findOne({
          account: ownerOrNone(Account),
          vin: Body.vin,
        });

        // TASK-009: the same VIN during an unfinished deletion. Finish it
        // first, so the caller gets a new vehicle, not one about to vanish.
        if (Existing?.deletionStartedAt) {
          await eraseVehicle(Existing);
          Existing = null;
        }

        // §23: the caller's own car again is the same car, not a conflict.
        if (Existing && Account) {
          return Response.statusCode(Status.OK).data(Existing);
        }

        if (Existing) {
          return Response
            .statusCode(Status.Conflict)
            .data({
              code: "VEHICLE_ALREADY_REGISTERED",
              vehicle: Existing,
            });
        }

        // §23: a car stored before accounts existed goes to the caller with
        // the same `_id`; its older records stay hidden.
        if (Account) {
          const Ownerless = await VehicleModel.findOne({
            account: ownerOrNone(undefined),
            vin: Body.vin,
          });

          if (Ownerless && await claimVehicle(Ownerless, Account)) {
            await VehicleModel.updateOne({ _id: Ownerless._id }, {
              $set: {
                ...Body,
                ...(Specs && Object.keys(Specs).length ? { specs: Specs } : {}),
              },
            });
            await ensureProfile(Ownerless.id, {
              displayName: Body.vehicle_name,
              vin: Body.vin,
              make: Body.make,
              model: Body.model,
              year: Body.year,
            }, Account);
            await recordEvent(ctx, "vehicle.claimed", {
              accountId: callerOf(ctx)?.account._id,
              targetType: "vehicle",
              targetId: Ownerless._id.toHexString(),
            });

            return Response.statusCode(Status.Created).data(
              (await VehicleModel.findOne({ _id: Ownerless._id }))!,
            );
          }
        }

        if (Account && await reachedVehicleLimit(Account)) {
          throw RawResponse.statusCode(403).body(
            problemBody(ctx, problem(403, "VEHICLE_LIMIT_REACHED")),
            "application/json",
          );
        }

        try {
          const Created = await VehicleModel.create({
            ...Body,
            ...(Specs && Object.keys(Specs).length ? { specs: Specs } : {}),
            account: Account,
          });

          // Health data uses a separate profile collection. Provision it with
          // the same owner now so a selected vehicle can be scanned directly.
          await ensureProfile(
            Created.id,
            {
              displayName: Body.vehicle_name,
              vin: Body.vin,
              make: Body.make,
              model: Body.model,
              year: Body.year,
            },
            Account,
          );

          return Response
            .statusCode(Status.Created)
            .data(Created);
        } catch (error) {
          // Handles the race between the duplicate check above and the
          // database-level unique index on `vin`.
          if (isDuplicateKeyError(error)) {
            return Response
              .statusCode(Status.Conflict)
              .data({ code: "VEHICLE_ALREADY_REGISTERED" });
          }

          throw error;
        }
      },
    });
  }

  @Get("/search/", {
    description: "Search vehicles by name or VIN",
  })
  public search(route: IRoute) {
    return buildSearchHandler(route);
  }

  /**
   * Kept for backwards compatibility with the existing `/vehicles/` route.
   * It now requires an explicit search query and never lists all vehicles.
   */
  @Get("/", {
    description: "Search vehicles by name or VIN",
  })
  public list(route: IRoute) {
    return buildSearchHandler(route);
  }

  @Get("/:id/")
  public get(route: IRoute) {
    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),

        return: responseValidator(
          e.object({
            vehicle: VehicleModel.getSchema(),

            latestTelemetry: e.optional(
              VehicleTelemetryModel.getSchema(),
            ),
          }),
        ).toSample(),
      }),

      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Params = await ParamsSchema.validate(
          ctx.router.params,
          { name: `${route.scope}.params` },
        );

        const Vehicle = await VehicleModel.findOne(
          vehicleFilter(Params.id, getAccountId(ctx)),
        );

        if (!Vehicle) {
          return Response
            .statusCode(Status.NotFound)
            .message("Vehicle not found.");
        }

        const LatestTelemetry = await VehicleTelemetryModel
          .findOne({ vehicle: Vehicle._id })
          .sort({ recordedAt: -1 });

        return Response.data({
          vehicle: Vehicle,

          // Hidden without `live.view`, and for a claimed car when it is older
          // than the claim (§4.2, §23).
          latestTelemetry: LatestTelemetry && may(ctx, "live.view") &&
              (!Vehicle.claimedAt ||
                new Date(LatestTelemetry.createdAt) >= Vehicle.claimedAt)
            ? LatestTelemetry
            : undefined,
        });
      },
    });
  }

  /**
   * TASK-009: deletes the caller's own vehicle and all its records, for good.
   * The guard allows the owner only (`vehicles.deleteVehicle`). A vehicle in a
   * fleet must leave it first (409). Repeating gives 404 VEHICLE_NOT_FOUND,
   * which the app reads as "already deleted".
   */
  @Delete("/:id/")
  public deleteVehicle(_route: IRoute) {
    return answer(async (ctx) => {
      const Vehicle = grantOf(ctx)?.vehicle;
      if (!Vehicle) throw problem(404, "VEHICLE_NOT_FOUND");
      await removeVehicle(Vehicle);
      // No VIN or name: only which vehicle.
      await recordEvent(ctx, "vehicle.deleted", {
        accountId: callerOf(ctx)?.account._id,
        targetType: "vehicle",
        targetId: Vehicle._id.toHexString(),
      });
      return RawResponse.statusCode(204);
    });
  }

  /**
   * C1 — store the extended specifications of a vehicle
   * (VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md §7.1).
   *
   * Full replace, idempotent, last write wins on `specs.updatedAt`: a request
   * older than the stored specs returns 200 with the stored object and
   * changes nothing. Ownership follows `GET /vehicles/:id/`.
   */
  @Put("/:id/specs/", {
    description: "Replace the extended specifications of a vehicle",
  })
  public updateSpecs(route: IRoute) {
    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),

        return: responseValidator(
          e.object({
            vehicle: e.string(),
            specs: e.optional(e.any()),
            updatedAt: e.optional(e.date()),
            applied: e.boolean(),
          }),
        ).toSample(),
      }),

      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Params = await ParamsSchema.validate(
          ctx.router.params,
          { name: `${route.scope}.params` },
        );

        const Vehicle = await VehicleModel.findOne(
          vehicleFilter(Params.id, getAccountId(ctx)),
        );

        if (!Vehicle) {
          // A distinct code lets the app tell "unknown vehicle" from "endpoint
          // not deployed" (§8).
          return fail(404, "VEHICLE_NOT_FOUND", "Vehicle not found.");
        }

        const Body = await readJsonBody(ctx, VehicleSpecsMaxBytes);
        const Issues = Object.keys(Body)
          .filter((key) => key !== "specs")
          .map((key) => ({
            field: key,
            message:
              `${key} is not a supported field; send { "specs": { ... } }.`,
          }));

        if (!("specs" in Body)) {
          Issues.unshift({ field: "specs", message: "specs is required." });
        }

        const Normalized = "specs" in Body
          ? normalizeVehicleSpecs(Body.specs, { unknownKeys: "reject" })
          : { specs: {}, issues: [] };

        Issues.push(...Normalized.issues);

        if (Issues.length) return specsValidationError(Issues);

        const Specs = Normalized.specs;
        const IncomingAt = Specs.updatedAt instanceof Date
          ? Specs.updatedAt
          : null;

        // Last write wins: only replace specs that are absent, unstamped, or
        // not newer than the request. Equal stamps re-apply (idempotent).
        const Filter: Record<string, unknown> = {
          _id: Vehicle._id,
          ...(IncomingAt
            ? {
              $or: [
                { specs: null },
                { "specs.updatedAt": null },
                { "specs.updatedAt": { $lte: IncomingAt } },
              ],
            }
            : {}),
        };

        const Result = await VehicleModel.updateOne(
          // deno-lint-ignore no-explicit-any
          Filter as any,
          Object.keys(Specs).length
            ? { $set: { specs: Specs } }
            // deno-lint-ignore no-explicit-any
            : { $unset: { specs: "" } } as any,
        );

        const Stored = await VehicleModel.findOne({ _id: Vehicle._id });
        const Applied = Result.matchedCount > 0;

        console.info(JSON.stringify({
          event: "vehicle.specs.put",
          vehicle: String(Vehicle._id),
          applied: Applied,
          fields: Object.keys(Specs).length,
        }));

        return Response.data({
          vehicle: String(Vehicle._id),
          specs: presentVehicleSpecs(Stored?.specs),
          updatedAt: Stored?.updatedAt ?? Vehicle.updatedAt,
          applied: Applied,
        });
      },
    });
  }

  @Post("/:id/telemetry/")
  public createTelemetry(route: IRoute) {
    const BodySchema = InputVehicleTelemetrySchema;

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),

        body: BodySchema.toSample(),

        return: responseValidator(
          VehicleTelemetryModel.getSchema(),
        ).toSample(),
      }),

      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Params = await ParamsSchema.validate(
          ctx.router.params,
          { name: `${route.scope}.params` },
        );

        const Body = await BodySchema.validate(
          await readJson(ctx),
          { name: `${route.scope}.body` },
        );

        const Vehicle = await VehicleModel.findOne(
          vehicleFilter(Params.id, getAccountId(ctx)),
        );

        if (!Vehicle) {
          return Response
            .statusCode(Status.NotFound)
            .message("Vehicle not found.");
        }

        return Response
          .statusCode(Status.Created)
          .data(
            await VehicleTelemetryModel.create({
              ...Body,
              vehicle: Vehicle._id,
            }),
          );
      },
    });
  }

  @Get("/:id/telemetry/")
  public listTelemetry(route: IRoute) {
    const QuerySchema = queryValidator();

    return new Versioned().add("1.0.0", {
      shape: () => ({
        params: ParamsSchema.toSample(),

        query: QuerySchema.toSample(),

        return: responseValidator(
          e.object({
            totalCount: e.optional(e.number()),

            results: e.array(
              VehicleTelemetryModel.getSchema(),
            ),
          }),
        ).toSample(),
      }),

      handler: async (
        ctx: IRequestContext<RouterContext<string>>,
      ) => {
        const Params = await ParamsSchema.validate(
          ctx.router.params,
          { name: `${route.scope}.params` },
        );

        const Query = await QuerySchema.validate(
          parseQueryParams(ctx.router.request.url.search),
          { name: `${route.scope}.query` },
        );

        const Vehicle = await VehicleModel.findOne(
          vehicleFilter(Params.id, getAccountId(ctx)),
        );

        if (!Vehicle) {
          return Response
            .statusCode(Status.NotFound)
            .message("Vehicle not found.");
        }

        const BaseFilters = {
          vehicle: Vehicle._id,
        };

        const ListQuery = VehicleTelemetryModel
          .find(BaseFilters)
          .sort(Query.sort)
          .skip(Query.offset)
          .limit(Query.limit);

        if (Query.project) ListQuery.project(Query.project);

        return Response.data({
          totalCount: Query.includeTotalCount
            ? await VehicleTelemetryModel.countDocuments(
              BaseFilters,
            )
            : undefined,

          results: await ListQuery,
        });
      },
    });
  }
}
