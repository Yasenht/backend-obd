// deno-lint-ignore-file no-explicit-any
/**
 * FL1–FL21 and FL23 of
 * AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §12.
 *
 * The guard has already checked the session, the membership and the route's
 * permission. Ids from paths and bodies are looked up inside this fleet only,
 * so a foreign id and an unknown one answer the same 404.
 */
import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRoute,
  Patch,
  Post,
  Put,
} from "@Core/common/mod.ts";
import { ObjectId } from "mongo";

import { AccountModel, ResetTokenModel } from "@Models/account.ts";
import {
  AlertStateModel,
  AssignmentModel,
  BusinessTypes,
  ensureFleetIndexes,
  FleetAuditModel,
  FleetModel,
  FleetVehicleModel,
  MembershipModel,
  OperationalStatuses,
} from "@Models/fleet.ts";
import { VehicleModel } from "@Models/vehicle.ts";
import {
  DtcReadModel,
  HealthNotificationModel,
  HealthScoreModel,
  TripModel,
} from "@Models/health-extended.ts";
import {
  auditDenial,
  callerOf,
  fleetOf,
  guard,
} from "@Helpers/access-guard.ts";
import { vehicleKeysOf } from "@Helpers/access.ts";
import { MaxFleetsPerAccount, ownedFleets } from "@Helpers/account-view.ts";
import { revokeSessions } from "@Helpers/auth.ts";
import { cancelChallenges } from "@Helpers/challenges.ts";
import {
  hashPassword,
  isReservedUsername,
  isValidEmail,
  isValidPhone,
  isValidUsername,
  isWeakPassword,
  normalizeEmail,
  normalizeUsername,
} from "@Helpers/credentials.ts";
import {
  answer,
  ok,
  Problem,
  problem,
  type ProblemItem,
  readBody,
  textField,
} from "@Helpers/envelope.ts";
import {
  activeAt,
  type FleetContext,
  reachableLinks,
  seesAllVehicles,
  visibleVehicleIds,
} from "@Helpers/fleet-access.ts";
import {
  assertMayGrant,
  assertMayManage,
  endAssignments,
  findLink,
  insertAssignment,
  lockAssignments,
  memberVehicleIds,
  onceOnly,
  overlappingAssignment,
  readWantedAccess,
  wasEverInFleet,
  writeAudit,
} from "@Helpers/fleet-service.ts";
import {
  liveWithinMs,
  sumKnown,
  toObjectId,
  tripSums,
  type VehicleState,
  vehicleState,
  VehicleStates,
} from "@Helpers/fleet-status.ts";
import {
  accountName,
  loadAccounts,
  loadCards,
  presentAssignments,
  presentCard,
  presentFleet,
  presentMembers,
} from "@Helpers/fleet-view.ts";
import {
  forgetLiveData,
  readSample,
  storeSample,
} from "@Helpers/fleet-live.ts";
import { resolveContactLost } from "@Jobs/fleet-alerts.service.ts";
import { isDuplicateKeyError } from "@Helpers/health.ts";
import { parseIsoTimestamp } from "@Helpers/health-api.ts";
import { presentNotification } from "@Helpers/notifications.ts";
import { Permissions } from "@Helpers/permissions.ts";
import { enforce, enforceTraffic } from "@Helpers/rate-limits.ts";
import {
  cancelInvitation,
  issueInvitation,
  unknownPasswordHash,
} from "@Helpers/invitations.ts";
import { inTransaction } from "@Helpers/transactions.ts";

const DayMs = 24 * 60 * 60 * 1000;
const DaySeconds = DayMs / 1000;

/** §6.6: a temporary password works for 72 hours. */
const TemporaryPasswordMs = 72 * 60 * 60 * 1000;
/** §12.15: 3 years and 2 days. */
const MaxAssignmentMs = (3 * 365 + 2) * DayMs;
const MaxReportDays = 400;
/** After such a pause an open "contact lost" alert may exist (§14.2). */
const SilenceMs = 10 * 60 * 1000;
const AlertDays = 30;
/** §13.1: an older score does not count in the average. */
const ScoreDays = 30;

const invalid = () => problem(422, "INVALID_REQUEST");

const query = (ctx: any) =>
  ctx.router.request.url.searchParams as URLSearchParams;

/** `limit` 1–100 and `offset` from 0 (§3.7). */
const pageOf = (ctx: any, fallback = 30) => {
  const read = (name: string, min: number, max: number, value: number) => {
    const Raw = query(ctx).get(name);
    if (Raw === null || Raw === "") return value;
    const Number_ = Number(Raw);
    if (!Number.isInteger(Number_) || Number_ < min || Number_ > max) {
      throw invalid();
    }
    return Number_;
  };
  return {
    limit: read("limit", 1, 100, fallback),
    offset: read("offset", 0, 1_000_000, 0),
  };
};

/** Plain text comparison: a search never becomes a regular expression. */
const searchOf = (ctx: any) => {
  const Value = (query(ctx).get("search") ?? "").trim().toLowerCase();
  if (Value.length > 100) throw invalid();
  return Value;
};

const timeOf = (value: unknown) => {
  if (typeof value !== "string") throw problem(400, "INVALID_REQUEST");
  const Parsed = parseIsoTimestamp(value, { allowFutureSkewMinutes: null });
  if (!Parsed.ok) throw invalid();
  return Parsed.date;
};

/** Optional text with a limit; empty and `null` clear it. */
const optional = (
  body: Record<string, unknown>,
  name: string,
  max: number,
) => {
  const Value = textField(body, name, { max: 5000 });
  if (Value && [...Value].length > max) throw invalid();
  return Value || null;
};

const fleetFields = (body: Record<string, unknown>) => {
  const Name = optional(body, "name", 80);
  const Email = optional(body, "contactEmail", 254);
  const Phone = optional(body, "contactPhone", 16);
  const Type = optional(body, "businessType", 40);
  if (
    !Name || (Email && !isValidEmail(Email)) ||
    (Phone && !isValidPhone(Phone)) ||
    (Type && !(BusinessTypes as readonly string[]).includes(Type))
  ) throw invalid();

  return {
    name: Name,
    organization: optional(body, "organization", 120),
    description: optional(body, "description", 500),
    contactEmail: Email,
    contactPhone: Phone,
    businessType: Type,
  };
};

const vehicleFields = (body: Record<string, unknown>) => ({
  plate: optional(body, "plate", 20),
  color: optional(body, "color", 40),
  notes: optional(body, "notes", 1000),
});

/** Reads: R-read. Changes: R-admin, per minute and per day (§3.10). */
const limited = async (ctx: any, kind: "read" | "admin") => {
  const Id = String(callerOf(ctx)!.account._id);
  await enforceTraffic(kind, Id);
  if (kind === "admin") {
    await enforce({
      name: "admin:day",
      who: Id,
      max: 200,
      windowSeconds: DaySeconds,
    });
  }
};

const reading = (work: (ctx: any, fleet: FleetContext) => Promise<any>) =>
  answer(async (ctx) => {
    await limited(ctx, "read");
    return await work(ctx, fleetOf(ctx));
  });

/** A change; a refusal inside it is audited like one by the guard. */
const changing = (work: (ctx: any, fleet: FleetContext) => Promise<any>) =>
  answer(async (ctx) => {
    await limited(ctx, "admin");
    try {
      return await work(ctx, fleetOf(ctx));
    } catch (error) {
      if (error instanceof Problem) await auditDenial(ctx, error);
      throw error;
    }
  });

/**
 * The temporary password of older apps, or null: then the member gets an
 * invitation code and chooses a password without anyone else knowing it.
 */
const temporaryPasswordOf = (body: Record<string, unknown>) =>
  textField(body, "temporaryPassword", { trim: false, max: 1000 });

/** A new code while the member still waits for one. */
const inviteMember = async (memberId: string) => {
  const Member: any = await MembershipModel.collection.findOne({
    _id: toObjectId(memberId)!,
  });
  const Account: any = Member &&
    await AccountModel.collection.findOne({ _id: Member.accountId });
  return Account?.mustChangePassword && Account.status === "active"
    ? await issueInvitation(Account)
    : null;
};

const findMember = async (context: FleetContext, rawId: unknown) => {
  const Id = toObjectId(rawId);
  const Member: any = Id &&
    await MembershipModel.collection.findOne({
      _id: Id,
      fleetId: context.fleet._id,
    });
  if (!Member) throw problem(404, "MEMBER_NOT_FOUND");
  const Account: any = await AccountModel.collection.findOne({
    _id: Member.accountId,
  });
  return { member: Member, account: Account };
};

const oneMember = async (context: FleetContext, memberId: ObjectId) =>
  (await presentMembers(context, [
    await MembershipModel.collection.findOne({ _id: memberId }),
  ]))[0];

const oneCard = async (context: FleetContext, link: any) => {
  const [Card] = await loadCards(context, [link]);
  if (!Card) throw problem(404, "VEHICLE_NOT_FOUND");
  return presentCard(context, Card);
};

const vehicleName = async (id: ObjectId) =>
  ((await VehicleModel.collection.findOne({ _id: id }, {
    projection: { vehicle_name: 1 },
  })) as any)?.vehicle_name as string | undefined ?? null;

const difference = (from: readonly string[], to: readonly string[]) =>
  to.filter((item) => !from.includes(item));

const Ready = async (_ctx: unknown, next: () => Promise<unknown>) => {
  await ensureFleetIndexes();
  await next();
};

@Controller("/fleets/", { name: "fleets", middlewares: [Ready, guard()] })
export default class FleetsController extends BaseController {
  /* ---- FL1–FL3 the fleet ----------------------------------------------- */

  @Post("/")
  public createFleet(_route: IRoute) {
    return answer(async (ctx) => {
      await limited(ctx, "admin");
      const Caller = callerOf(ctx)!;
      const Account = Caller.account;
      const Body = await readBody(ctx);
      if (Account.accountType !== "personal") throw problem(403, "FORBIDDEN");
      const Fields = fleetFields(Body);

      return await onceOnly(ctx, Caller, "fleets", Body, async () => {
        const Created = await inTransaction(async (session) => {
          // Two requests at once must not both pass the limit.
          await AccountModel.collection.updateOne(
            { _id: Account._id },
            { $set: { updatedAt: new Date() } },
            { session },
          );
          if (await ownedFleets(Account._id, session) >= MaxFleetsPerAccount) {
            throw problem(409, "FLEET_LIMIT_REACHED");
          }

          const Now = new Date();
          const Fleet = {
            _id: new ObjectId(),
            ownerAccountId: Account._id,
            ...Fields,
            logoUrl: null,
            status: "active",
            version: 1,
            createdAt: Now,
            updatedAt: Now,
          };
          await FleetModel.collection.insertOne(Fleet as any, { session });
          await MembershipModel.collection.insertOne({
            fleetId: Fleet._id,
            accountId: Account._id,
            role: "owner",
            permissions: [...Permissions],
            allVehicles: true,
            vehicleIds: [],
            status: "active",
            assignmentRevision: 0,
            createdAt: Now,
            updatedAt: Now,
          } as any, { session });
          await writeAudit(ctx, Fleet._id, Caller, {
            action: "fleet.create",
            targetType: "fleet",
            targetId: Fleet._id,
            targetName: Fleet.name,
          }, session);
          return Fleet;
        });
        return { status: 201, data: presentFleet(Created, Account) };
      });
    });
  }

  @Get("/:fleetId")
  public getFleet(_route: IRoute) {
    return reading(async (_ctx, { fleet }) =>
      ok(presentFleet(
        fleet,
        await AccountModel.collection.findOne({ _id: fleet.ownerAccountId }),
      ))
    );
  }

  @Patch("/:fleetId")
  public updateFleet(_route: IRoute) {
    return changing(async (ctx, { fleet, caller }) => {
      const Body = await readBody(ctx);
      if (!Number.isInteger(Body.version)) throw invalid();
      const Fields = fleetFields(Body);

      const Updated = await inTransaction(async (session) => {
        const After: any = await FleetModel.collection.findOneAndUpdate(
          { _id: fleet._id, version: Body.version as number },
          { $set: { ...Fields, updatedAt: new Date() }, $inc: { version: 1 } },
          { returnDocument: "after", session },
        );
        if (!After) throw problem(409, "VERSION_CONFLICT");
        await writeAudit(ctx, fleet._id, caller, {
          action: "fleet.update",
          targetType: "fleet",
          targetId: fleet._id,
          targetName: After.name,
          changes: {
            fields: Object.keys(Fields).filter((name) =>
              (fleet[name] ?? null) !== (Fields as any)[name]
            ),
          },
        }, session);
        return After;
      });
      return ok(presentFleet(Updated, caller.account));
    });
  }

  /* ---- FL4 overview (§13.1) -------------------------------------------- */

  @Get("/:fleetId/overview")
  public overview(_route: IRoute) {
    return reading(async (_ctx, context) => {
      const Cards = await loadCards(context);
      const Shown = Cards.map((card) => presentCard(context, card));
      const Now = Date.now();
      const connected = Shown.filter((card) =>
        card.lastDataAt &&
        Now - new Date(card.lastDataAt).getTime() <= liveWithinMs()
      );
      const Sums = Array.from(
        (await tripSums(Cards.map((card) => ({
          vehicle: card.vehicle,
          from: card.link.addedAt,
        })))).values(),
      );

      /** Null when the value is unknown for every vehicle. */
      const countKnown = (read: (card: any) => number | null) => {
        const Known = Shown.map(read).filter((value) => value !== null);
        return Known.length
          ? Known.filter((value) => (value as number) > 0).length
          : null;
      };
      const Scores = Shown.filter((card) =>
        card.healthScore !== null && card.healthAt &&
        Now - new Date(card.healthAt).getTime() <= ScoreDays * DayMs
      ).map((card) => card.healthScore as number);

      const DriverFilter: any = {
        fleetId: context.fleet._id,
        role: "driver",
        status: "active",
      };
      if (!seesAllVehicles(context.membership)) {
        DriverFilter._id = {
          $in: await AssignmentModel.collection.distinct("memberId", {
            vehicleId: { $in: Cards.map((card) => card.link.vehicleId) },
            ...activeAt(new Date()),
          } as any),
        };
      }

      return ok({
        totalVehicles: Shown.length,
        connectedVehicles: connected.length,
        movingVehicles: connected.filter((card) => card.motion === "moving")
          .length,
        stationaryVehicles: connected.filter((card) =>
          card.motion === "stationary"
        ).length,
        unavailableVehicles: Shown.filter((card) =>
          vehicleState(card, Now) === "unavailable"
        ).length,
        criticalVehicles: countKnown((card) => card.criticalFaults),
        maintenanceDueVehicles: countKnown((card) => card.dueMaintenance),
        maintenanceOverdueVehicles: countKnown((card) =>
          card.overdueMaintenance
        ),
        totalDistanceKm: sumKnown(Sums.map((item) => item.distanceKm)),
        totalFuelLiters: context.permissions.has("fuel.view")
          ? sumKnown(Sums.map((item) => item.fuelLiters))
          : null,
        totalTrips: Sums.reduce((total, item) => total + item.trips, 0),
        totalDrivers: await MembershipModel.collection.countDocuments(
          DriverFilter,
        ),
        averageHealthScore: Scores.length
          ? Math.round(
            Scores.reduce((sum, value) => sum + value, 0) / Scores.length,
          )
          : null,
        scoredVehicles: Scores.length,
        generatedAt: new Date(Now).toISOString(),
      });
    });
  }

  /* ---- FL5–FL8, FL23 vehicles ------------------------------------------ */

  @Get("/:fleetId/vehicles")
  public listVehicles(_route: IRoute) {
    return reading(async (ctx, context) => {
      const Page = pageOf(ctx);
      const Search = searchOf(ctx);
      const State = query(ctx).get("state") || null;
      if (State && !VehicleStates.includes(State as VehicleState)) {
        throw invalid();
      }

      const Now = Date.now();
      const Items = (await loadCards(context))
        .map((card) => presentCard(context, card))
        .map((card) => ({ card, state: vehicleState(card, Now) }))
        .filter(({ card, state }) =>
          (!State || state === State) &&
          (!Search ||
            [card.vehicle.vehicle_name, card.plate, card.vehicle.vin]
              .some((text) => (text ?? "").toLowerCase().includes(Search)))
        )
        // The worst first: the dashboard reads only the first page.
        .sort((a, b) =>
          VehicleStates.indexOf(a.state) - VehicleStates.indexOf(b.state) ||
          a.card.vehicle.vehicle_name.localeCompare(
            b.card.vehicle.vehicle_name,
          ) ||
          a.card.vehicle._id.localeCompare(b.card.vehicle._id)
        );

      return ok({
        results: Items.slice(Page.offset, Page.offset + Page.limit)
          .map(({ card }) => card),
        totalCount: Items.length,
      });
    });
  }

  @Get("/:fleetId/vehicles/:vehicleId")
  public getVehicle(_route: IRoute) {
    return reading(async (ctx, context) =>
      ok(
        await oneCard(
          context,
          await findLink(context, ctx.router.params.vehicleId),
        ),
      )
    );
  }

  @Put("/:fleetId/vehicles/:vehicleId")
  public addVehicle(_route: IRoute) {
    return changing(async (ctx, context) => {
      const { fleet, caller } = context;
      const Fields = vehicleFields(await readBody(ctx));
      const Id = toObjectId(ctx.router.params.vehicleId);
      const Vehicle: any = Id &&
        await VehicleModel.collection.findOne({ _id: Id });
      // Being deleted (TASK-009): it no longer exists.
      if (!Vehicle?.account || Vehicle.deletionStartedAt) {
        throw problem(404, "VEHICLE_NOT_FOUND");
      }

      const CallerOwns = Vehicle.account.equals(caller.account._id);
      if (!CallerOwns && !Vehicle.account.equals(fleet.ownerAccountId)) {
        const Visible = (await visibleVehicleIds(caller)).some((item) =>
          item.equals(Vehicle._id)
        );
        throw Visible
          ? problem(403, "VEHICLE_NOT_OWNED")
          : problem(404, "VEHICLE_NOT_FOUND");
      }

      const Link = await inTransaction(async (session) => {
        // TASK-009: a write to the vehicle itself, so that a deletion running
        // at the same time conflicts with this transaction: only one succeeds.
        const { matchedCount } = await VehicleModel.collection.updateOne(
          { _id: Vehicle._id, deletionStartedAt: null } as any,
          { $set: { updatedAt: new Date() } } as any,
          { session },
        );
        if (!matchedCount) throw problem(404, "VEHICLE_NOT_FOUND");

        const Current: any = await FleetVehicleModel.collection.findOne(
          { vehicleId: Vehicle._id, active: true },
          { session },
        );
        if (Current && !Current.fleetId.equals(fleet._id)) {
          throw CallerOwns
            ? problem(409, "VEHICLE_IN_OTHER_FLEET")
            : problem(404, "VEHICLE_NOT_FOUND");
        }

        const Now = new Date();
        if (Current) {
          await FleetVehicleModel.collection.updateOne({ _id: Current._id }, {
            $set: { ...Fields, updatedAt: Now },
          }, { session });
          return { ...Current, ...Fields };
        }

        const Created = {
          _id: new ObjectId(),
          fleetId: fleet._id,
          vehicleId: Vehicle._id,
          ...Fields,
          operationalStatus: "in_service",
          active: true,
          addedAt: Now,
          removedAt: null,
          createdAt: Now,
          updatedAt: Now,
        };
        await FleetVehicleModel.collection.insertOne(Created as any, {
          session,
        });
        await writeAudit(ctx, fleet._id, caller, {
          action: "vehicle.add",
          targetType: "vehicle",
          targetId: Vehicle._id,
          targetName: Vehicle.vehicle_name,
        }, session);
        return Created;
      }).catch((error) => {
        // Added to another fleet at the same moment.
        if (isDuplicateKeyError(error)) {
          throw problem(409, "VEHICLE_IN_OTHER_FLEET");
        }
        throw error;
      });
      return ok(await oneCard(context, Link));
    });
  }

  @Patch("/:fleetId/vehicles/:vehicleId")
  public updateVehicle(_route: IRoute) {
    return changing(async (ctx, context) => {
      const { fleet, caller } = context;
      const Link = await findLink(context, ctx.router.params.vehicleId);
      const Body = await readBody(ctx);
      const Status = textField(Body, "operationalStatus", { max: 40 });
      if (!(OperationalStatuses as readonly unknown[]).includes(Status)) {
        throw invalid();
      }
      const Fields = { ...vehicleFields(Body), operationalStatus: Status };

      await inTransaction(async (session) => {
        await FleetVehicleModel.collection.updateOne({ _id: Link._id }, {
          $set: { ...Fields, updatedAt: new Date() },
        } as any, { session });
        await writeAudit(ctx, fleet._id, caller, {
          action: "vehicle.update",
          targetType: "vehicle",
          targetId: Link.vehicleId,
          targetName: await vehicleName(Link.vehicleId),
          changes: {
            fields: Object.keys(Fields).filter((name) =>
              (Link[name] ?? null) !== (Fields as any)[name]
            ),
          },
        }, session);
      });
      return ok(await oneCard(context, { ...Link, ...Fields }));
    });
  }

  @Delete("/:fleetId/vehicles/:vehicleId")
  public removeVehicle(_route: IRoute) {
    return changing(async (ctx, context) => {
      const { fleet, caller } = context;
      const Id = toObjectId(ctx.router.params.vehicleId);
      const Link = Id &&
        (await reachableLinks(context)).find((item) =>
          item.vehicleId.equals(Id)
        );

      if (!Link) {
        // Repeating a removal succeeds (§3.4); anything else is unknown.
        const Current = Id &&
          await FleetVehicleModel.collection.findOne({
            fleetId: fleet._id,
            vehicleId: Id,
            active: true,
          });
        if (Id && !Current && await wasEverInFleet(fleet._id, Id)) {
          return ok(null);
        }
        throw problem(404, "VEHICLE_NOT_FOUND");
      }

      const Name = await vehicleName(Link.vehicleId);
      await inTransaction(async (session) => {
        const Now = new Date();
        const Removed = await FleetVehicleModel.collection.updateOne(
          { _id: Link._id, active: true },
          { $set: { active: false, removedAt: Now, updatedAt: Now } },
          { session },
        );
        if (!Removed.modifiedCount) return;

        await endAssignments(
          { fleetId: fleet._id, vehicleId: Link.vehicleId },
          caller.account._id,
          session,
        );
        await forgetLiveData(Link.vehicleId, session);
        await MembershipModel.collection.updateMany(
          { fleetId: fleet._id, vehicleIds: Link.vehicleId } as any,
          { $pull: { vehicleIds: Link.vehicleId } } as any,
          { session },
        );
        await writeAudit(ctx, fleet._id, caller, {
          action: "vehicle.remove",
          targetType: "vehicle",
          targetId: Link.vehicleId,
          targetName: Name,
        }, session);
      });
      return ok(null);
    });
  }

  /* ---- FL21 telemetry (§15) -------------------------------------------- */

  @Post("/:fleetId/vehicles/:vehicleId/telemetry")
  public telemetry(_route: IRoute) {
    return answer(async (ctx) => {
      const Context = fleetOf(ctx);
      const { fleet, caller, role } = Context;
      const RawId = String(ctx.router.params.vehicleId ?? "").slice(0, 80);
      await enforceTraffic("telemetry", `${caller.account._id}:${RawId}`);
      if (role === "viewer") throw problem(403, "FORBIDDEN");

      const Link = await findLink(Context, RawId);
      const Sample = readSample(await readBody(ctx), Link.vehicleId);
      const Stored = await storeSample({
        vehicleId: Link.vehicleId,
        fleetId: fleet._id,
        sessionId: caller.session._id,
      }, Sample);

      if (Stored && Stored.silentMs >= SilenceMs) {
        await resolveContactLost(
          await VehicleModel.collection.findOne({ _id: Link.vehicleId }),
        );
      }
      return ok(null);
    });
  }

  /* ---- FL9–FL14 members ------------------------------------------------ */

  @Get("/:fleetId/members")
  public listMembers(_route: IRoute) {
    return reading(async (ctx, context) => {
      const Page = pageOf(ctx);
      const Search = searchOf(ctx);
      const Members = await MembershipModel.collection.find({
        fleetId: context.fleet._id,
        status: { $ne: "revoked" },
      } as any).toArray();

      const rank = (status: string) => status === "suspended" ? 1 : 0;
      const Items = (await presentMembers(context, Members))
        .filter((item) =>
          !Search ||
          item.username.includes(Search) ||
          item.displayName.toLowerCase().includes(Search)
        )
        .sort((a, b) =>
          rank(a.status) - rank(b.status) ||
          a.displayName.localeCompare(b.displayName) ||
          a.memberId.localeCompare(b.memberId)
        );

      return ok({
        results: Items.slice(Page.offset, Page.offset + Page.limit),
        totalCount: Items.length,
      });
    });
  }

  @Post("/:fleetId/members")
  public createMember(_route: IRoute) {
    return changing(async (ctx, context) => {
      const { fleet, caller } = context;
      const Body = await readBody(ctx);

      return await onceOnly(
        ctx,
        caller,
        `members:${fleet._id}`,
        Body,
        async () => {
          const DisplayName = textField(Body, "displayName") ?? "";
          const Username = normalizeUsername(
            textField(Body, "username") ?? "",
          );
          const Phone = textField(Body, "phone") ?? "";
          const Email = normalizeEmail(textField(Body, "email") ?? "") || null;
          const Password = temporaryPasswordOf(Body);

          const Invalid: ProblemItem[] = [];
          const check = (
            field: string,
            value: string,
            valid: boolean,
            code: string,
          ) => {
            if (!value) Invalid.push({ code: "REQUIRED", field });
            else if (!valid) Invalid.push({ code, field });
          };
          check(
            "displayName",
            DisplayName,
            [...DisplayName].length <= 80,
            "INVALID_REQUEST",
          );
          check(
            "username",
            Username,
            isValidUsername(Username),
            "INVALID_USERNAME",
          );
          check("phone", Phone, isValidPhone(Phone), "INVALID_PHONE");
          if (Email && !isValidEmail(Email)) {
            Invalid.push({ code: "INVALID_EMAIL", field: "email" });
          }
          if (Password !== null) {
            check(
              "temporaryPassword",
              Password,
              !isWeakPassword(Password, Username),
              "WEAK_PASSWORD",
            );
          }
          if (Invalid.length) throw new Problem(422, Invalid);

          const Wanted = readWantedAccess(Body);
          assertMayManage(context, null, Wanted.role);
          await assertMayGrant(
            context,
            Wanted,
            { permissions: [], allVehicles: false },
            [],
          );

          const [SameName, SameEmail] = await Promise.all([
            AccountModel.collection.findOne({ username: Username }),
            Email
              ? AccountModel.collection.findOne({
                email: Email,
                emailVerified: true,
              })
              : null,
          ]);
          const Taken: ProblemItem[] = [
            ...(SameName || isReservedUsername(Username)
              ? [{ code: "USERNAME_TAKEN", field: "username" }]
              : []),
            ...(SameEmail ? [{ code: "EMAIL_TAKEN", field: "email" }] : []),
          ];
          if (Taken.length) throw new Problem(409, Taken);

          const PasswordHash = Password === null
            ? await unknownPasswordHash()
            : await hashPassword(Password);
          const MemberId = await inTransaction(async (session) => {
            const Now = new Date();
            const AccountId = new ObjectId();
            const Id = new ObjectId();
            await AccountModel.collection.insertOne({
              _id: AccountId,
              username: Username,
              accountType: "fleet_managed",
              status: "active",
              email: Email,
              emailVerified: false,
              phone: Phone,
              displayName: DisplayName,
              passwordHash: PasswordHash,
              mustChangePassword: true,
              temporaryPasswordExpiresAt: Password === null
                ? null
                : new Date(Now.getTime() + TemporaryPasswordMs),
              managedByFleetId: fleet._id,
              consent: [],
              emailChanges: 0,
              createdAt: Now,
              updatedAt: Now,
            } as any, { session });
            await MembershipModel.collection.insertOne({
              _id: Id,
              fleetId: fleet._id,
              accountId: AccountId,
              role: Wanted.role,
              permissions: Wanted.permissions,
              allVehicles: Wanted.allVehicles,
              vehicleIds: Wanted.role === "driver" ? [] : Wanted.vehicleIds,
              status: "active",
              assignmentRevision: 0,
              createdAt: Now,
              updatedAt: Now,
            } as any, { session });

            if (Wanted.role === "driver") {
              for (const VehicleId of Wanted.vehicleIds) {
                await insertAssignment({
                  fleetId: fleet._id,
                  vehicleId: VehicleId,
                  memberId: Id,
                  startsAt: Now,
                  endsAt: null,
                  createdBy: caller.account._id,
                }, session);
              }
            }
            await writeAudit(ctx, fleet._id, caller, {
              action: "member.create",
              targetType: "member",
              targetId: Id,
              targetName: DisplayName,
              changes: {
                role: Wanted.role,
                permissions: Wanted.permissions,
                allVehicles: Wanted.allVehicles,
                vehicles: Wanted.vehicleIds.map(String),
              },
            }, session);
            return Id;
          }).catch((error) => {
            if (!isDuplicateKeyError(error)) throw error;
            throw problem(409, "USERNAME_TAKEN", { field: "username" });
          });

          return { status: 201, data: await oneMember(context, MemberId) };
        },
        async (data) =>
          temporaryPasswordOf(Body) === null
            ? { ...data, invitation: await inviteMember(data.memberId) }
            : data,
      );
    });
  }

  @Patch("/:fleetId/members/:memberId")
  public updateMember(_route: IRoute) {
    return changing(async (ctx, context) => {
      const { fleet, caller } = context;
      const { member, account } = await findMember(
        context,
        ctx.router.params.memberId,
      );
      const Wanted = readWantedAccess(await readBody(ctx));
      assertMayManage(context, member, Wanted.role);

      const CurrentIds = (await memberVehicleIds([member]))
        .get(member._id.toHexString())!;
      const Reachable = await assertMayGrant(
        context,
        Wanted,
        member,
        CurrentIds,
      );

      // Vehicles outside the caller's reach stay as they are (§10.8).
      const Hidden = CurrentIds.filter((id) =>
        !Reachable.has(id.toHexString())
      );
      const Target = Wanted.allVehicles ? [] : [
        ...Wanted.vehicleIds,
        ...Hidden.filter((id) =>
          !Wanted.vehicleIds.some((other) => other.equals(id))
        ),
      ];
      const has = (list: ObjectId[], id: ObjectId) =>
        list.some((item) => item.equals(id));
      const Name = accountName(account);

      await inTransaction(async (session) => {
        await lockAssignments(member._id, session);
        const Now = new Date();
        const IsDriver = Wanted.role === "driver";
        const WasDriver = member.role === "driver";

        await MembershipModel.collection.updateOne({ _id: member._id }, {
          $set: {
            role: Wanted.role,
            permissions: Wanted.permissions,
            allVehicles: Wanted.allVehicles,
            vehicleIds: IsDriver ? [] : Target,
            updatedAt: Now,
          },
        } as any, { session });

        // For drivers the list is their active assignments (§10.6).
        const Ended = WasDriver
          ? await endAssignments(
            {
              memberId: member._id,
              startsAt: { $lte: Now },
              ...(IsDriver ? { vehicleId: { $nin: Target } } : {}),
            },
            caller.account._id,
            session,
          )
          : [];
        const Added = IsDriver
          ? Target.filter((id) => !WasDriver || !has(CurrentIds, id))
          : [];
        for (const VehicleId of Added) {
          // An upcoming assignment of the same car limits the new one.
          const Next: any = await overlappingAssignment(
            member._id,
            VehicleId,
            Now,
            null,
            session,
          );
          await insertAssignment({
            fleetId: fleet._id,
            vehicleId: VehicleId,
            memberId: member._id,
            startsAt: Now,
            endsAt: Next ? Next.startsAt : null,
            createdBy: caller.account._id,
          }, session);
        }

        const target = {
          targetType: "member",
          targetId: member._id,
          targetName: Name,
        };
        if (member.role !== Wanted.role) {
          await writeAudit(ctx, fleet._id, caller, {
            action: "member.role_change",
            ...target,
            changes: { from: member.role, to: Wanted.role },
          }, session);
        }
        const Changes = {
          added: difference(member.permissions, Wanted.permissions),
          removed: difference(Wanted.permissions, member.permissions),
        };
        const ListChanged = !IsDriver && !WasDriver && (
          member.allVehicles !== Wanted.allVehicles ||
          Target.length !== CurrentIds.length ||
          Target.some((id) => !has(CurrentIds, id))
        );
        if (Changes.added.length || Changes.removed.length || ListChanged) {
          await writeAudit(ctx, fleet._id, caller, {
            action: "member.permission_change",
            ...target,
            changes: {
              ...Changes,
              ...(ListChanged
                ? {
                  allVehicles: Wanted.allVehicles,
                  vehicles: Target.map(String),
                }
                : {}),
            },
          }, session);
        }
        for (const Item of Ended) {
          await writeAudit(ctx, fleet._id, caller, {
            action: "assignment.end",
            targetType: "assignment",
            targetId: Item._id,
            targetName: `${await vehicleName(Item.vehicleId)} — ${Name}`,
          }, session);
        }
        for (const VehicleId of Added) {
          await writeAudit(ctx, fleet._id, caller, {
            action: "assignment.create",
            targetType: "vehicle",
            targetId: VehicleId,
            targetName: `${await vehicleName(VehicleId)} — ${Name}`,
          }, session);
        }
      });
      return ok(await oneMember(context, member._id));
    });
  }

  @Post("/:fleetId/members/:memberId/activate")
  public activateMember(_route: IRoute) {
    return changing((ctx, context) =>
      FleetsController.setMemberStatus(ctx, context, "active")
    );
  }

  @Post("/:fleetId/members/:memberId/suspend")
  public suspendMember(_route: IRoute) {
    return changing((ctx, context) =>
      FleetsController.setMemberStatus(ctx, context, "suspended")
    );
  }

  private static async setMemberStatus(
    ctx: any,
    context: FleetContext,
    status: "active" | "suspended",
  ) {
    const { fleet, caller } = context;
    const { member, account } = await findMember(
      context,
      ctx.router.params.memberId,
    );
    assertMayManage(context, member);
    if (member.status === "revoked") {
      throw problem(409, "MEMBER_STATE_CONFLICT");
    }

    if (member.status !== status) {
      // Only an account this fleet created is suspended with it. A personal
      // account keeps its own data and loses just the membership.
      const Managed = account?.accountType === "fleet_managed" &&
        account.managedByFleetId?.equals(fleet._id);
      await inTransaction(async (session) => {
        const Now = new Date();
        const Changed = await MembershipModel.collection.updateOne(
          { _id: member._id, status: member.status },
          { $set: { status, updatedAt: Now } },
          { session },
        );
        if (!Changed.modifiedCount) return;
        if (Managed) {
          await AccountModel.collection.updateOne(
            {
              _id: account._id,
              status: status === "active" ? "suspended" : "active",
            },
            { $set: { status, updatedAt: Now } },
            { session },
          );
          if (status === "suspended") {
            await revokeSessions(
              { accountId: account._id },
              "member_suspended",
              session,
            );
          }
        }
        await writeAudit(ctx, fleet._id, caller, {
          action: status === "active" ? "member.activate" : "member.suspend",
          targetType: "member",
          targetId: member._id,
          targetName: accountName(account),
        }, session);
      });
    }
    return ok(await oneMember(context, member._id));
  }

  @Post("/:fleetId/members/:memberId/reset-access")
  public resetAccess(_route: IRoute) {
    return changing(async (ctx, context) => {
      const { fleet, caller } = context;
      const { member, account } = await findMember(
        context,
        ctx.router.params.memberId,
      );
      assertMayManage(context, member);
      // A personal account's password belongs to its owner (§12.13).
      if (
        account?.accountType !== "fleet_managed" ||
        !account.managedByFleetId?.equals(fleet._id)
      ) throw problem(403, "FORBIDDEN");

      const Password = temporaryPasswordOf(
        await readBody(ctx, { allowEmpty: true }),
      );
      if (Password !== null && isWeakPassword(Password, account.username)) {
        throw problem(422, "WEAK_PASSWORD");
      }
      await enforce({
        name: "reset-access",
        who: String(member._id),
        max: 5,
        windowSeconds: DaySeconds,
      });

      const PasswordHash = Password === null
        ? await unknownPasswordHash()
        : await hashPassword(Password);
      await inTransaction(async (session) => {
        const Now = new Date();
        await AccountModel.collection.updateOne({ _id: account._id }, {
          $set: {
            passwordHash: PasswordHash,
            mustChangePassword: true,
            temporaryPasswordExpiresAt: Password === null
              ? null
              : new Date(Now.getTime() + TemporaryPasswordMs),
            updatedAt: Now,
          },
        }, { session });
        await cancelInvitation(account._id, session);
        await revokeSessions(
          { accountId: account._id },
          "access_reset",
          session,
        );
        await cancelChallenges(account._id, session);
        await ResetTokenModel.collection.updateMany(
          { accountId: account._id, usedAt: null } as any,
          { $set: { usedAt: Now } },
          { session },
        );
        await writeAudit(ctx, fleet._id, caller, {
          action: "member.reset_access",
          targetType: "member",
          targetId: member._id,
          targetName: accountName(account),
        }, session);
      });
      return ok(
        Password === null
          ? { invitation: await inviteMember(String(member._id)) }
          : null,
      );
    });
  }

  /* ---- FL15–FL17 assignments ------------------------------------------- */

  @Get("/:fleetId/assignments")
  public listAssignments(_route: IRoute) {
    return reading(async (ctx, context) => {
      const Page = pageOf(ctx);
      const Status = query(ctx).get("status") || "current";
      if (!["current", "ended"].includes(Status)) throw invalid();

      const RawVehicle = query(ctx).get("vehicleId");
      const All = seesAllVehicles(context.membership);
      const VehicleIds = RawVehicle
        ? [(await findLink(context, RawVehicle)).vehicleId]
        : All
        ? null
        : (await reachableLinks(context)).map((link) => link.vehicleId);

      const Now = new Date();
      const Open = {
        endedAt: null,
        $or: [{ endsAt: null }, { endsAt: { $gt: Now } }],
      };
      const Filter: any = {
        fleetId: context.fleet._id,
        ...(VehicleIds ? { vehicleId: { $in: VehicleIds } } : {}),
        ...(Status === "current"
          ? Open
          : { $or: [{ endedAt: { $ne: null } }, { endsAt: { $lte: Now } }] }),
      };

      const Rows = await AssignmentModel.collection.aggregate([
        { $match: Filter },
        { $addFields: { end: { $ifNull: ["$endedAt", "$endsAt"] } } },
        {
          $sort: Status === "current"
            ? { startsAt: 1, _id: 1 }
            : { end: -1, _id: -1 },
        },
        { $skip: Page.offset },
        { $limit: Page.limit },
      ]).toArray();

      return ok({
        results: await presentAssignments(Rows),
        totalCount: await AssignmentModel.collection.countDocuments(Filter),
      });
    });
  }

  @Post("/:fleetId/assignments")
  public createAssignment(_route: IRoute) {
    return changing(async (ctx, context) => {
      const { fleet, caller } = context;
      const Body = await readBody(ctx);

      return await onceOnly(
        ctx,
        caller,
        `assignments:${fleet._id}`,
        Body,
        async () => {
          const Link = await findLink(
            context,
            textField(Body, "vehicleId", { max: 80 }),
          );
          const { member, account } = await findMember(
            context,
            textField(Body, "memberId", { max: 80 }),
          );
          if (member.role !== "driver" || member.status !== "active") {
            throw problem(422, "MEMBER_NOT_DRIVER");
          }

          const Now = new Date();
          // Phone clocks differ: a past start means "now" (§12.15).
          const StartsAt = new Date(
            Math.max(timeOf(Body.startsAt).getTime(), Now.getTime()),
          );
          const EndsAt = Body.endsAt === undefined || Body.endsAt === null
            ? null
            : timeOf(Body.endsAt);
          if (
            EndsAt &&
            (EndsAt <= StartsAt ||
              EndsAt.getTime() > Now.getTime() + MaxAssignmentMs)
          ) throw invalid();

          const Created = await inTransaction(async (session) => {
            await lockAssignments(member._id, session);
            if (
              await overlappingAssignment(
                member._id,
                Link.vehicleId,
                StartsAt,
                EndsAt,
                session,
              )
            ) throw problem(409, "ASSIGNMENT_OVERLAP");

            const Row = await insertAssignment({
              fleetId: fleet._id,
              vehicleId: Link.vehicleId,
              memberId: member._id,
              startsAt: StartsAt,
              endsAt: EndsAt,
              createdBy: caller.account._id,
            }, session);
            await writeAudit(ctx, fleet._id, caller, {
              action: "assignment.create",
              targetType: "assignment",
              targetId: Row._id,
              targetName: `${await vehicleName(Link.vehicleId)} — ${
                accountName(account)
              }`,
              changes: {
                startsAt: StartsAt.toISOString(),
                endsAt: EndsAt?.toISOString() ?? null,
              },
            }, session);
            return Row;
          });
          return {
            status: 201,
            data: (await presentAssignments([Created]))[0],
          };
        },
      );
    });
  }

  @Post("/:fleetId/assignments/:assignmentId/end")
  public endAssignment(_route: IRoute) {
    return changing(async (ctx, context) => {
      const { fleet, caller } = context;
      const Id = toObjectId(ctx.router.params.assignmentId);
      const Row: any = Id &&
        await AssignmentModel.collection.findOne({
          _id: Id,
          fleetId: fleet._id,
        });
      const Reaches = Row &&
        (seesAllVehicles(context.membership) ||
          (await reachableLinks(context)).some((link) =>
            link.vehicleId.equals(Row.vehicleId)
          ));
      if (!Reaches) throw problem(404, "ASSIGNMENT_NOT_FOUND");

      await inTransaction(async (session) => {
        const Ended = await endAssignments(
          { _id: Row._id },
          caller.account._id,
          session,
        );
        // Already ended: nothing changes and nothing is logged again.
        if (!Ended.length) return;
        const [Shown] = await presentAssignments([Row]);
        await writeAudit(ctx, fleet._id, caller, {
          action: "assignment.end",
          targetType: "assignment",
          targetId: Row._id,
          targetName: `${Shown.vehicleName} — ${Shown.memberName}`,
        }, session);
      });
      return ok(
        (await presentAssignments([
          await AssignmentModel.collection.findOne({ _id: Row._id }),
        ]))[0],
      );
    });
  }

  /* ---- FL18 alerts (§14.1) --------------------------------------------- */

  @Get("/:fleetId/alerts")
  public alerts(_route: IRoute) {
    return reading(async (ctx, context) => {
      const Page = pageOf(ctx, 100);
      const Links = await reachableLinks(context);
      const Vehicles: any[] = await VehicleModel.collection.find(
        { _id: { $in: Links.map((link) => link.vehicleId) } } as any,
        { projection: { id: 1, vehicle_name: 1 } },
      ).toArray();
      const ByKey = new Map(
        Vehicles.flatMap((vehicle) =>
          vehicleKeysOf(vehicle).map((key) => [key, vehicle] as const)
        ),
      );

      const Filter: any = {
        vehicleKey: { $in: Array.from(ByKey.keys()) },
        createdAt: { $gte: new Date(Date.now() - AlertDays * DayMs) },
      };
      const Rows: any[] = await HealthNotificationModel.collection.find(Filter)
        .sort({ createdAt: -1, _id: -1 })
        .skip(Page.offset).limit(Page.limit).toArray();

      // Read and acknowledged belong to the caller, not to the vehicle (§4.2).
      const States: any[] = await AlertStateModel.collection.find({
        accountId: context.caller.account._id,
        alertId: { $in: Rows.map((row) => row._id) },
      } as any).toArray();
      const StateOf = new Map(
        States.map((state) => [state.alertId.toHexString(), state]),
      );

      return ok({
        results: Rows.map((row) => {
          const Vehicle: any = ByKey.get(row.vehicleKey)!;
          const State = StateOf.get(row._id.toHexString());
          return {
            ...presentNotification({
              ...row,
              read: !!State?.read,
              acknowledgedAt: State?.acknowledgedAt ?? null,
            }),
            vehicleId: Vehicle._id.toHexString(),
            vehicleName: Vehicle.vehicle_name,
          };
        }),
        totalCount: await HealthNotificationModel.collection.countDocuments(
          Filter,
        ),
      });
    });
  }

  /* ---- FL19 report (§13.2) --------------------------------------------- */

  @Get("/:fleetId/reports/summary")
  public report(_route: IRoute) {
    return reading(async (ctx, context) => {
      const From = timeOf(query(ctx).get("from") ?? undefined);
      const To = timeOf(query(ctx).get("to") ?? undefined);
      if (
        From >= To || To.getTime() - From.getTime() > MaxReportDays * DayMs
      ) throw invalid();

      const Cards = await loadCards(context);
      const may = (code: any) => context.permissions.has(code);
      const Keys = Cards.flatMap((card) => vehicleKeysOf(card.vehicle));
      const IdByKey = new Map(
        Cards.flatMap((card) =>
          vehicleKeysOf(card.vehicle).map((key) =>
            [key, card.vehicle._id.toHexString()] as const
          )
        ),
      );
      const Scopes = Cards.map((card) => ({
        vehicle: card.vehicle,
        // Trips from before the vehicle joined belong to its owner (§10.5).
        from: new Date(Math.max(From.getTime(), card.link.addedAt.getTime())),
        to: To,
      }));

      const [Sums, Reads, Scores, Trips]: any[] = await Promise.all([
        tripSums(Scopes, { pairedFuel: true }),
        DtcReadModel.collection.find({
          vehicleKey: { $in: Keys },
          codesObserved: true,
          observedAt: { $lt: To },
        } as any, {
          projection: {
            vehicleKey: 1,
            observedAt: 1,
            scanId: 1,
            "entries.code": 1,
          },
        }).sort({ observedAt: -1 }).limit(20_000).toArray(),
        HealthScoreModel.collection.aggregate([
          {
            $match: {
              vehicleKey: { $in: Keys },
              generatedAt: { $lt: To },
              insufficientData: false,
              overallScore: { $type: "number" },
            },
          },
          { $sort: { vehicleKey: 1, generatedAt: -1 } },
          {
            $group: {
              _id: "$vehicleKey",
              score: { $first: "$overallScore" },
              at: { $first: "$generatedAt" },
            },
          },
        ]).toArray(),
        Scopes.length
          ? TripModel.collection.aggregate([
            {
              $match: {
                deletedAt: null,
                driverMemberId: { $type: "objectId" },
                $or: Scopes.map((scope) => ({
                  vehicleKey: { $in: vehicleKeysOf(scope.vehicle) },
                  startedAt: { $gte: scope.from, $lt: scope.to },
                })),
              },
            },
            {
              $group: {
                _id: "$driverMemberId",
                trips: { $sum: 1 },
                km: { $sum: "$payload.distance.km" },
                known: {
                  $sum: {
                    $cond: [{ $isNumber: "$payload.distance.km" }, 1, 0],
                  },
                },
              },
            },
          ]).toArray()
          : [],
      ]);

      const LatestRead = new Map<string, Set<string>>();
      const Sessions = new Map<string, Map<string, Set<string>>>();
      for (const Read of Reads) {
        const Id = IdByKey.get(Read.vehicleKey)!;
        const Codes: string[] = (Read.entries ?? []).map((item: any) =>
          String(item.code).toUpperCase()
        );
        if (!LatestRead.has(Id)) LatestRead.set(Id, new Set(Codes));
        if (new Date(Read.observedAt) < From) continue;
        const ByCode = Sessions.get(Id) ?? new Map<string, Set<string>>();
        for (const Code of Codes) {
          ByCode.set(Code, (ByCode.get(Code) ?? new Set()).add(Read.scanId));
        }
        Sessions.set(Id, ByCode);
      }
      const ScoreOf = new Map<string, any>();
      for (const Score of Scores) {
        const Id = IdByKey.get(Score._id)!;
        const Known = ScoreOf.get(Id);
        if (!Known || Score.at > Known.at) ScoreOf.set(Id, Score);
      }

      const Rows = Cards.map((card) => {
        const Id = card.vehicle._id.toHexString();
        const Sum = Sums.get(Id);
        const Score = ScoreOf.get(Id);
        const Due = card.status.overdueMaintenance === null
          ? null
          : card.status.overdueMaintenance + (card.status.dueMaintenance ?? 0);
        return {
          vehicleId: Id,
          name: card.vehicle.vehicle_name,
          plate: card.link.plate ?? null,
          distanceKm: Sum?.distanceKm ?? null,
          fuelLiters: may("fuel.view") ? Sum?.fuelLiters ?? null : null,
          trips: Sum?.trips ?? 0,
          healthScore: may("health.history") && Score
            ? Math.round(Score.score)
            : null,
          activeFaults: LatestRead.get(Id)?.size ?? null,
          repeatedFaults: may("dtc.read")
            ? Array.from(Sessions.get(Id) ?? [])
              .filter(([, scans]) => scans.size >= 2)
              .map(([code]) => code).sort()
            : [],
          maintenanceDue: Due,
          // Maintenance records hold no cost yet: unknown, not zero (§13.2).
          maintenanceCost: null,
          active: !!Sum?.trips || Sessions.has(Id),
        };
      });

      const Members: any[] = await MembershipModel.collection.find({
        _id: { $in: Trips.map((row: any) => row._id) },
      } as any).toArray();
      const Accounts = await loadAccounts(
        Members.map((member) => member.accountId),
      );
      const NameOf = new Map(Members.map((member) => [
        member._id.toHexString(),
        accountName(Accounts.get(member.accountId.toHexString())),
      ]));

      return ok({
        generatedAt: new Date().toISOString(),
        currency: null,
        vehicles: Rows.some((row) => row.active)
          ? Rows.map(({ active: _active, ...row }) => row)
            .sort((a, b) =>
              a.name.localeCompare(b.name) ||
              a.vehicleId.localeCompare(b.vehicleId)
            )
          : [],
        drivers: Trips.map((row: any) => ({
          displayName: NameOf.get(row._id.toHexString()) ?? "",
          trips: row.trips,
          distanceKm: row.known ? Math.round(row.km * 1000) / 1000 : null,
        })).sort((a: any, b: any) =>
          a.displayName.localeCompare(b.displayName)
        ),
      });
    });
  }

  /* ---- FL20 audit (§17) ------------------------------------------------ */

  @Get("/:fleetId/audit")
  public audit(_route: IRoute) {
    return reading(async (ctx, { fleet }) => {
      const Page = pageOf(ctx);
      const Filter = { fleetId: fleet._id };
      const [Rows, Total]: [any[], number] = await Promise.all([
        FleetAuditModel.collection.find(Filter)
          .sort({ at: -1, _id: -1 })
          .skip(Page.offset).limit(Page.limit).toArray(),
        FleetAuditModel.collection.countDocuments(Filter),
      ]);
      return ok({
        results: Rows.map((row) => ({
          id: row._id.toHexString(),
          action: row.action,
          at: row.at.toISOString(),
          result: row.result,
          actorName: row.actorName ?? null,
          targetName: row.targetName ?? null,
        })),
        totalCount: Total,
      });
    });
  }
}
