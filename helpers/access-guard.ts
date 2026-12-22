// deno-lint-ignore-file no-explicit-any
/**
 * The shared guard (AUTHENTICATION_AND_FLEET_MANAGEMENT §10.7): token,
 * session, account, reachability and permission, in this order, before any
 * handler reads data. Every controller declares it, and every route needs a
 * rule in route-rules.ts.
 */
import { Server } from "@Core/common/mod.ts";
import { Env } from "@Core/common/env.ts";
import { APIController } from "@Core/controller.ts";
import {
  HealthPredictionModel,
  HealthReportModel,
  RawUploadModel,
} from "@Models/health.ts";
import { authenticate, recordEvent, type SignedIn } from "@Helpers/auth.ts";
import {
  meets,
  type Need,
  requireVehicle,
  type VehicleGrant,
} from "@Helpers/access.ts";
import { type FleetContext, fleetContext } from "@Helpers/fleet-access.ts";
import { writeAudit } from "@Helpers/fleet-service.ts";
import { toObjectId } from "@Helpers/fleet-status.ts";
import { ensureFleetIndexes } from "@Models/fleet.ts";
import { RouteRules } from "@Helpers/route-rules.ts";
import {
  logUnexpected,
  Problem,
  problem,
  problemBody,
  writeProblem,
} from "@Helpers/envelope.ts";
import { RawResponse } from "@Core/common/mod.ts";

/**
 * §24 phase 6: every request without a token is refused. On unless it is
 * switched off by name, so a missing or misspelled setting never opens data.
 */
export const authEnforced = () =>
  !["0", "false"].includes(
    String(Env.getAll().ENFORCE_AUTH ?? "").trim().toLowerCase(),
  );

const Records = {
  report: {
    param: "reportId",
    find: (id: string) => HealthReportModel.findOne({ reportId: id } as any),
  },
  rawUpload: {
    param: "uploadId",
    find: (id: string) => RawUploadModel.findOne({ uploadId: id } as any),
  },
  prediction: {
    param: "predictionId",
    find: (id: string) =>
      HealthPredictionModel.findOne({ predictionId: id } as any),
  },
} as const;

const holds = (context: FleetContext, need: Need | undefined) =>
  !need || context.isOwner || meets(context.permissions, need);

const stateOf = (ctx: any) => ctx?.router?.state ?? ctx?.state ?? {};

/** The decision made by the guard for the vehicle of this request. */
export const grantOf = (ctx: any): VehicleGrant | null =>
  stateOf(ctx).grant ?? null;

/** The signed-in caller, or null for an anonymous request. */
export const callerOf = (ctx: any): SignedIn | null =>
  stateOf(ctx).caller ?? null;

/** Membership, role and permissions of a `fleets/{id}/…` request. */
export const fleetOf = (ctx: any): FleetContext => stateOf(ctx).fleet;

/** A refused change shows someone trying: it goes to the audit log (§17.1). */
export const auditDenial = async (ctx: any, error: Problem) => {
  const State = stateOf(ctx);
  const Context: FleetContext | undefined = State.fleet;
  const Rule = RouteRules[`${State._requestScope}.${State._requestName}`];
  if (
    !Context || Rule?.kind !== "fleet" || !Rule.action || error.status !== 403
  ) return;
  await writeAudit(ctx, Context.fleet._id, Context.caller, {
    action: Rule.action,
    result: "denied",
  });
};

/**
 * Checks a vehicle named in a body, with the same rules as one in a path
 * (§10.7 step 6). For handlers outside `answer()`.
 */
export const requireBodyVehicle = async (
  ctx: any,
  rawId: string,
  need: Need,
) => {
  try {
    return await requireVehicle(callerOf(ctx), rawId, need);
  } catch (error) {
    if (!(error instanceof Problem)) throw error;
    throw RawResponse.statusCode(error.status).body(
      problemBody(ctx, error),
      "application/json",
    );
  }
};

export const guard = () => {
  const Guard = async (ctx: any, next: () => Promise<unknown>) => {
    try {
      const Name = `${ctx.state._requestScope}.${ctx.state._requestName}`;
      const Rule = RouteRules[Name];
      // Fails closed: a forgotten route opens nothing.
      if (!Rule) throw problem(404, "NOT_FOUND");

      if (Rule.kind !== "public" && Rule.kind !== "own") {
        const Caller = await authenticate(ctx);
        ctx.state.caller = Caller;
        ctx.state.signedIn = Caller;

        const TokenRequired = authEnforced() || Rule.kind === "account" ||
          (Rule.kind === "vehicle" && Rule.signedIn);
        if (!Caller && TokenRequired) throw problem(401, "UNAUTHENTICATED");

        ctx.state.accountId = Caller?.account._id;

        let RawId: string | null = null;
        if (Rule.kind === "vehicle") RawId = ctx.params?.[Rule.param] ?? "";
        if (Rule.kind === "record") {
          const Record = Records[Rule.record];
          const Found: any = await Record.find(
            String(ctx.params?.[Record.param] ?? ""),
          );
          // Unknown id: the handler answers its own 404.
          RawId = Found?.vehicleKey ?? null;
        }

        if (Rule.kind === "fleet") {
          if (!Caller) throw problem(401, "UNAUTHENTICATED");
          await ensureFleetIndexes();
          const Id = toObjectId(ctx.params?.fleetId);
          const Context = Id && await fleetContext(Caller, Id);
          // The same answer for no such fleet and for someone else's (§3.5).
          if (!Context) throw problem(404, "FLEET_NOT_FOUND");
          ctx.state.fleet = Context;
          if (!holds(Context, Rule.need)) throw problem(403, "FORBIDDEN");
        }

        if (
          RawId !== null && (Rule.kind === "vehicle" || Rule.kind === "record")
        ) {
          const Grant = await requireVehicle(Caller, RawId, Rule.need, {
            late: Rule.kind === "vehicle" && Rule.late,
          });
          ctx.state.grant = Grant;

          // Records belong to the vehicle's owner, whoever writes them, so a
          // vehicle keeps its history when drivers change (§10.4).
          const Personal = Rule.kind === "vehicle" && Rule.personal;
          if (!Personal) ctx.state.accountId = Grant.ownerId ?? undefined;
        }
      }
    } catch (error) {
      if (error instanceof Problem) {
        const Denied = ctx.state.caller &&
          ["FORBIDDEN", "VEHICLE_NOT_FOUND", "FLEET_NOT_FOUND"].includes(
            error.message,
          );
        if (Denied) {
          await recordEvent(ctx, "access.denied", {
            accountId: ctx.state.caller.account._id,
            sessionId: ctx.state.caller.session._id,
            targetType: "route",
            targetId: `${ctx.state._requestScope}.${ctx.state._requestName}`,
          });
        }
        await auditDenial(ctx, error);
        return writeProblem(ctx, error);
      }
      logUnexpected(ctx, "guard.failed", error);
      return writeProblem(ctx, problem(500, "INTERNAL_ERROR"));
    }

    await next();
  };
  return Object.assign(Guard, { isAccessGuard: true });
};

/** Exist only outside production, so their rules may have no route. */
const DevelopmentRoutes = new Set([
  "api.postman",
  "api.test",
  "api.heapSnapshot",
  "api.memoryUsage",
  "api.prometheusMetrics",
]);

export interface RouteProblem {
  route: string;
  reason: "no rule" | "no guard" | "unknown rule";
}

/** Lists routes without a rule or guard, and rules without a route. */
export const findUnguardedRoutes = async (): Promise<RouteProblem[]> => {
  const Problems: RouteProblem[] = [];
  const Seen = new Set<string>();

  await new Server(APIController).prepare(async (routes: any[]) => {
    for (const Route of routes) {
      const Name = `${Route.scope}.${Route.options.name}`;
      Seen.add(Name);

      const Rule = RouteRules[Name];
      if (!Rule) Problems.push({ route: Name, reason: "no rule" });
      if (Rule?.kind === "own") continue;

      const Declared = Route.options.controller.getOptions()?.middlewares;
      const Middlewares = typeof Declared === "function"
        ? await Declared()
        : Declared ?? [];
      if (!Middlewares.some((item: any) => item?.isAccessGuard)) {
        Problems.push({ route: Name, reason: "no guard" });
      }
    }
  });

  for (const Name of Object.keys(RouteRules)) {
    if (!Seen.has(Name) && !DevelopmentRoutes.has(Name)) {
      Problems.push({ route: Name, reason: "unknown rule" });
    }
  }
  return Problems;
};

/** Called at start-up (owner decision F7): one forgotten route is a leak. */
export const assertRoutesGuarded = async () => {
  const Problems = await findUnguardedRoutes();
  if (Problems.length) {
    throw new Error(
      `Routes without access control: ${
        Problems.map((item) => `${item.route} (${item.reason})`).join(", ")
      }`,
    );
  }
};
