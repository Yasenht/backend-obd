// deno-lint-ignore-file no-explicit-any
/**
 * TRIP_ROUTE_AND_TELEMETRY_BACKEND_REQUIREMENTS.md §4 — trip routes:
 *  NR1 PUT    /health/vehicles/{v}/trips/{tripId}/route/{part}
 *  NR2 GET    /health/vehicles/{v}/trips/{tripId}/route?after=<part>
 *  NR3 DELETE /health/vehicles/{v}/trips/{tripId}/route
 *  NR4 DELETE /health/vehicles/{v}/routes
 *
 * §6 / owner decision T3-A: every route endpoint requires the existing bearer
 * token (401), and a vehicle or trip that is not the caller's answers
 * 403 NOT_OWNER whether or not it exists. No other endpoint changes.
 */
import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRequestContext,
  type IRoute,
  Put,
  Response,
} from "@Core/common/mod.ts";
import { type RouterContext, Status } from "oak";

import { requireAuth } from "@Helpers/auth.ts";
import { decodePathValue, fail, getAccountId } from "@Helpers/health.ts";
import {
  queryParams,
  readIntParam,
  reject,
  resolveVehicle,
} from "@Helpers/health-api.ts";
import { loadVehicleFacts } from "@Helpers/assistant-access.ts";
import {
  assertRouteKey,
  decryptRoutePoints,
  encryptRoutePoints,
  MaxPartNumber,
  parsePartNumber,
  readRouteBody,
  RouteKeyMissing,
  validateRoutePart,
} from "@Helpers/trip-routes.ts";
import { TripModel, TripRoutePartModel } from "@Models/health-extended.ts";

/** NR2: parts per response (each up to 1,000 points). */
const DefaultPartsPerPage = 5;
const MaxPartsPerPage = 10;

const notOwner = (): never =>
  reject(
    403,
    "NOT_OWNER",
    "This vehicle or trip does not belong to the caller.",
  );

const unavailable = () =>
  fail(
    Status.ServiceUnavailable,
    "ROUTES_UNAVAILABLE",
    "Route storage is not configured.",
  );

/**
 * The vehicle must belong to the caller (§6.2). An unknown vehicle, one
 * without an owner, or another account's vehicle all answer 403, so the
 * response never reveals whether it exists.
 */
const ownedVehicle = async (ctx: any) => {
  const Account = getAccountId(ctx);
  const Resolved = await resolveVehicle(ctx).catch(() => null);

  if (!Account || !Resolved) return notOwner();

  const { owners } = await loadVehicleFacts(Resolved.key);
  if (!owners.length || owners.some((owner) => owner !== String(Account))) {
    return notOwner();
  }

  return { vehicleKey: Resolved.key, account: Account };
};

const tripIdOf = (ctx: any) => {
  const TripId = decodePathValue(ctx.router.params.tripId ?? "");
  if (!TripId || TripId.length > 200) {
    reject(400, "INVALID_FIELD", "tripId must be 1–200 characters.", "tripId");
  }
  return TripId;
};

/** A stored trip must be the caller's too; it may also not exist yet (§7). */
const findOwnTrip = async (
  access: { vehicleKey: string; account: any },
  tripId: string,
) => {
  const Trip = await TripModel.findOne({
    vehicleKey: access.vehicleKey,
    tripId,
  }).project({ account: 1, deletedAt: 1 });

  if (Trip?.account && String(Trip.account) !== String(access.account)) {
    notOwner();
  }

  return Trip;
};

/** Runs `handler`, answering 503 when the encryption key is missing. */
const withRouteKey = (handler: (ctx: any) => Promise<any>) => ({
  handler: async (
    ctx: IRequestContext<RouterContext<string>>,
  ): Promise<any> => {
    try {
      return await handler(ctx);
    } catch (error) {
      if (error instanceof RouteKeyMissing) {
        console.error("Trip routes: ROUTE_ENCRYPTION_KEY is not configured.");
        return unavailable();
      }
      throw error;
    }
  },
});

@Controller("/health/", {
  name: "healthRoutes",
  middlewares: [requireAuth()],
})
export default class HealthRoutesController extends BaseController {
  /* ---- NR1 upload one part -------------------------------------------- */

  @Put("/vehicles/:vehicleId/trips/:tripId/route/:part")
  public putRoutePart(_route: IRoute) {
    return withRouteKey(async (ctx) => {
      const Access = await ownedVehicle(ctx);
      const TripId = tripIdOf(ctx);
      const Part = parsePartNumber(ctx.router.params.part);

      // Fail before reading coordinates when they cannot be stored safely.
      await assertRouteKey();

      const Valid = validateRoutePart(await readRouteBody(ctx));
      const Trip = await findOwnTrip(Access, TripId);

      if (Trip?.deletedAt) {
        return fail(
          Status.Conflict,
          "TRIP_DELETED",
          `Trip '${TripId}' was deleted; its route is not stored.`,
          "tripId",
        );
      }

      // Times keep increasing across neighbouring parts (§4).
      const [Before, After] = await Promise.all([
        TripRoutePartModel.findOne({
          vehicleKey: Access.vehicleKey,
          tripId: TripId,
          part: { $lt: Part },
        }).sort({ part: -1 }).project({ lastAt: 1 }),
        TripRoutePartModel.findOne({
          vehicleKey: Access.vehicleKey,
          tripId: TripId,
          part: { $gt: Part },
        }).sort({ part: 1 }).project({ firstAt: 1 }),
      ]);

      if (
        (Before && Valid.firstAt <= new Date(Before.lastAt)) ||
        (After && Valid.lastAt >= new Date(After.firstAt))
      ) {
        return fail(
          422,
          "INVALID_POINT",
          "Point times must keep increasing across route parts.",
          "points",
        );
      }

      const Sealed = await encryptRoutePoints(Valid.points, {
        tripId: TripId,
        part: Part,
      });

      // PUT: a repeat replaces the part, so the last complete one wins.
      await TripRoutePartModel.updateOne(
        { vehicleKey: Access.vehicleKey, tripId: TripId, part: Part },
        {
          $set: {
            vehicleKey: Access.vehicleKey,
            account: Access.account,
            tripId: TripId,
            part: Part,
            source: Valid.source,
            last: Valid.last,
            pointCount: Valid.points.length,
            firstAt: Valid.firstAt,
            lastAt: Valid.lastAt,
            iv: Sealed.iv,
            data: Sealed.data,
          },
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true },
      );

      // A delete may have landed meanwhile: the route goes with the trip.
      if ((await findOwnTrip(Access, TripId))?.deletedAt) {
        await TripRoutePartModel.deleteMany({
          vehicleKey: Access.vehicleKey,
          tripId: TripId,
        });
        return fail(
          Status.Conflict,
          "TRIP_DELETED",
          `Trip '${TripId}' was deleted; its route is not stored.`,
          "tripId",
        );
      }

      return Response.data({ part: Part, stored: Valid.points.length });
    });
  }

  /* ---- NR2 read, part by part ----------------------------------------- */

  @Get("/vehicles/:vehicleId/trips/:tripId/route")
  public getRoute(_route: IRoute) {
    return withRouteKey(async (ctx) => {
      const Access = await ownedVehicle(ctx);
      const TripId = tripIdOf(ctx);
      const Params = queryParams(ctx);
      const After = readIntParam(Params, "after", {
        min: -1,
        max: MaxPartNumber,
        fallback: -1,
      });
      const Limit = readIntParam(Params, "limit", {
        min: 1,
        max: MaxPartsPerPage,
        fallback: DefaultPartsPerPage,
      });

      const Trip = await findOwnTrip(Access, TripId);
      if (Trip?.deletedAt) {
        return Response.data({ tripId: TripId, parts: [], hasMore: false });
      }

      const Parts = await TripRoutePartModel.find({
        vehicleKey: Access.vehicleKey,
        tripId: TripId,
        part: { $gt: After },
      }).sort({ part: 1 }).limit(Limit + 1);

      const Page = Parts.slice(0, Limit);

      return Response.data({
        tripId: TripId,
        parts: await Promise.all(Page.map(async (item: any) => ({
          part: item.part,
          source: item.source,
          last: item.last,
          points: await decryptRoutePoints(item, {
            tripId: TripId,
            part: item.part,
          }),
        }))),
        hasMore: Parts.length > Limit,
        ...(Parts.length > Limit ? { nextAfter: Page.at(-1)!.part } : {}),
      });
    });
  }

  /* ---- NR3 delete one route ------------------------------------------- */

  @Delete("/vehicles/:vehicleId/trips/:tripId/route")
  public deleteRoute(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await ownedVehicle(ctx);
        const TripId = tripIdOf(ctx);
        await findOwnTrip(Access, TripId);

        const Result = await TripRoutePartModel.deleteMany({
          vehicleKey: Access.vehicleKey,
          tripId: TripId,
        });

        return Response.data({
          tripId: TripId,
          deletedParts: Result.deletedCount ?? 0,
        });
      },
    };
  }

  /* ---- NR4 delete every route of the vehicle -------------------------- */

  @Delete("/vehicles/:vehicleId/routes")
  public deleteAllRoutes(_route: IRoute) {
    return {
      handler: async (ctx: IRequestContext<RouterContext<string>>) => {
        const Access = await ownedVehicle(ctx);

        const Result = await TripRoutePartModel.deleteMany({
          vehicleKey: Access.vehicleKey,
        });

        return Response.data({ deletedParts: Result.deletedCount ?? 0 });
      },
    };
  }
}
