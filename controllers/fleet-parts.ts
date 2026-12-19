// deno-lint-ignore-file no-explicit-any
/**
 * A fleet's parts stock (SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md §5.7,
 * owner decisions P5, P6).
 *
 * The guard has checked the membership: reading needs `maintenance.view`,
 * changing needs `maintenance.create`. The balance changes only through
 * movements, in one transaction with the movement, and never below zero.
 * Low stock is marked on the item (`lowStock`); no alert is created.
 */
import {
  BaseController,
  Controller,
  Get,
  type IRoute,
  Patch,
  Post,
} from "@Core/common/mod.ts";
import { ObjectId } from "mongo";
import {
  ensurePartsIndexes,
  FleetPartItemModel,
  FleetPartMovementModel,
} from "@Models/parts.ts";
import { ensureFleetIndexes } from "@Models/fleet.ts";
import { callerOf, fleetOf, guard } from "@Helpers/access-guard.ts";
import { answer, ok, problem, readBody } from "@Helpers/envelope.ts";
import { type FleetContext, reachableLinks } from "@Helpers/fleet-access.ts";
import { findLink, onceOnly } from "@Helpers/fleet-service.ts";
import { toObjectId } from "@Helpers/fleet-status.ts";
import {
  CategoryPattern,
  CurrencyPattern,
  invalid,
  readPartNumber,
  vehicleObjectId,
  vehicleRef,
} from "@Helpers/parts-common.ts";
import { enforceTraffic } from "@Helpers/rate-limits.ts";
import { inTransaction } from "@Helpers/transactions.ts";

const MaxCount = 1_000_000;
const MaxPrice = 1_000_000_000;

const work = (
  kind: "read" | "write",
  handler: (ctx: any, context: FleetContext) => Promise<any>,
) =>
  answer(async (ctx) => {
    await enforceTraffic(kind, String(callerOf(ctx)!.account._id));
    return await handler(ctx, fleetOf(ctx));
  });

const query = (ctx: any) =>
  ctx.router.request.url.searchParams as URLSearchParams;

const count = (value: unknown, field: string) => {
  if (
    !Number.isInteger(value) || (value as number) < 0 ||
    (value as number) > MaxCount
  ) {
    throw invalid(field);
  }
  return value as number;
};

const text = (value: unknown, field: string, max: number) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim().length > max) {
    throw invalid(field);
  }
  return value.trim() || null;
};

/** Vehicles named for an item must be ones the caller reaches here. */
const readVehicleIds = async (context: FleetContext, raw: unknown) => {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 200) {
    throw invalid("compatibleVehicleIds");
  }
  const Ids: ObjectId[] = [];
  for (const Item of raw) {
    const Id = vehicleObjectId(Item);
    if (!Id) throw invalid("compatibleVehicleIds");
    await findLink(context, Id.toHexString());
    if (!Ids.some((id) => id.equals(Id))) Ids.push(Id);
  }
  return Ids;
};

const readOperations = (raw: unknown) => {
  if (raw === undefined || raw === null) return [];
  if (
    !Array.isArray(raw) || raw.length > 20 ||
    raw.some((item) =>
      typeof item !== "string" || !item.trim() || item.trim().length > 60
    )
  ) throw invalid("operations");
  return [...new Set((raw as string[]).map((item) => item.trim()))];
};

/** Fields shared by create and edit; only those present in the body. */
const readFields = async (
  context: FleetContext,
  body: any,
  create: boolean,
) => {
  const Fields: Record<string, unknown> = {};
  const has = (name: string) => create || body[name] !== undefined;

  if (has("productName")) {
    const Name = text(body.productName, "productName", 120);
    if (!Name) throw invalid("productName");
    Fields.productName = Name;
  }
  if (has("partNumber")) {
    const Number_ = readPartNumber(body.partNumber, "partNumber");
    Fields.partNumber = Number_
      ? { value: Number_.value, kind: Number_.kind }
      : null;
    Fields.numberKey = Number_?.key ?? null;
  }
  if (has("brand")) Fields.brand = text(body.brand, "brand", 80);
  if (has("category")) {
    const Category = text(body.category, "category", 60);
    if (Category && !CategoryPattern.test(Category)) throw invalid("category");
    Fields.category = Category;
  }
  if (has("minimumStock")) {
    Fields.minimumStock = count(body.minimumStock ?? 0, "minimumStock");
  }
  if (has("purchasePrice")) {
    const Price = body.purchasePrice ?? null;
    if (
      Price !== null &&
      (typeof Price !== "number" || !Number.isFinite(Price) || Price < 0 ||
        Price > MaxPrice)
    ) throw invalid("purchasePrice");
    Fields.purchasePrice = Price;
  }
  if (has("currency")) {
    const Currency = body.currency ?? null;
    if (
      Currency !== null &&
      (typeof Currency !== "string" || !CurrencyPattern.test(Currency))
    ) throw invalid("currency");
    Fields.currency = Currency;
  }
  if (has("compatibleVehicleIds")) {
    Fields.compatibleVehicleIds = await readVehicleIds(
      context,
      body.compatibleVehicleIds,
    );
  }
  if (has("operations")) Fields.operations = readOperations(body.operations);
  return Fields;
};

const visibleIds = async (context: FleetContext) =>
  new Set(
    (await reachableLinks(context)).map((link) => link.vehicleId.toHexString()),
  );

/** §5.7 item. Only vehicles the caller may see are named (like §10.8). */
const present = (item: any, visible: Set<string>) => ({
  id: item._id.toHexString(),
  fleetId: item.fleetId.toHexString(),
  productName: item.productName,
  partNumber: item.partNumber ?? null,
  brand: item.brand ?? null,
  category: item.category ?? null,
  stock: item.stock,
  minimumStock: item.minimumStock,
  lowStock: item.stock <= item.minimumStock,
  purchasePrice: item.purchasePrice ?? null,
  currency: item.currency ?? null,
  compatibleVehicleIds: (item.compatibleVehicleIds ?? [])
    .filter((id: ObjectId) => visible.has(id.toHexString()))
    .map(vehicleRef),
  operations: item.operations ?? [],
  updatedAt: new Date(item.updatedAt).toISOString(),
  version: item.version,
});

const findItem = async (context: FleetContext, rawId: unknown) => {
  const Id = toObjectId(rawId);
  const Item: any = Id &&
    await FleetPartItemModel.collection.findOne({
      _id: Id,
      fleetId: context.fleet._id,
    });
  if (!Item) throw problem(404, "NOT_FOUND");
  return Item;
};

const page = (ctx: any) => {
  const Params = query(ctx);
  const Limit = Number(Params.get("limit") ?? 20);
  const Offset = Number(Params.get("offset") ?? 0);
  if (!Number.isInteger(Limit) || Limit < 1 || Limit > 100) {
    throw invalid("limit");
  }
  if (!Number.isInteger(Offset) || Offset < 0 || Offset > 100_000) {
    throw invalid("offset");
  }
  return { limit: Limit, offset: Offset };
};

const Base = "/:fleetId/parts-inventory";

@Controller("/fleets/", {
  name: "fleetParts",
  middlewares: [
    async (_ctx: unknown, next: () => Promise<unknown>) => {
      await Promise.all([ensureFleetIndexes(), ensurePartsIndexes()]);
      await next();
    },
    guard(),
  ],
})
export default class FleetPartsController extends BaseController {
  @Get(`${Base}/`)
  public listItems(_route: IRoute) {
    return work("read", async (ctx, context) => {
      const Page = page(ctx);
      const Low = query(ctx).get("lowStock");
      if (Low !== null && Low !== "true" && Low !== "false") {
        throw invalid("lowStock");
      }
      const Filter: Record<string, unknown> = {
        fleetId: context.fleet._id,
        ...(Low === "true"
          ? { $expr: { $lte: ["$stock", "$minimumStock"] } }
          : {}),
      };
      const [Rows, Total, Visible] = await Promise.all([
        FleetPartItemModel.collection.find(Filter as any)
          .sort({ productName: 1, _id: 1 })
          .skip(Page.offset).limit(Page.limit).toArray(),
        FleetPartItemModel.collection.countDocuments(Filter as any),
        visibleIds(context),
      ]);
      return ok({
        results: Rows.map((item) => present(item, Visible)),
        totalCount: Total,
      });
    });
  }

  @Post(`${Base}/`)
  public createItem(_route: IRoute) {
    return work("write", async (ctx, context) => {
      const Body = await readBody(ctx);
      return await onceOnly(
        ctx,
        context.caller,
        `parts-inventory:${context.fleet._id}`,
        Body,
        async () => {
          const Fields = await readFields(context, Body, true);
          const Stock = count(Body.stock ?? 0, "stock");
          const Now = new Date();
          const Item = {
            _id: new ObjectId(),
            fleetId: context.fleet._id,
            ...Fields,
            stock: Stock,
            version: 1,
            createdByAccountId: context.caller.account._id,
            createdAt: Now,
            updatedAt: Now,
          };
          await inTransaction(async (session) => {
            await FleetPartItemModel.collection.insertOne(Item as any, {
              session,
            });
            // The history starts with the stock the item was created with.
            if (Stock) {
              await FleetPartMovementModel.collection.insertOne({
                fleetId: context.fleet._id,
                itemId: Item._id,
                delta: Stock,
                balance: Stock,
                reason: "initial stock",
                vehicleId: null,
                accountId: context.caller.account._id,
                at: Now,
                createdAt: Now,
                updatedAt: Now,
              } as any, { session });
            }
          });
          return {
            status: 201,
            data: present(Item, await visibleIds(context)),
          };
        },
      );
    });
  }

  /** Optimistic: `version` must be the stored one (409 VERSION_CONFLICT). */
  @Patch(`${Base}/:itemId/`)
  public updateItem(_route: IRoute) {
    return work("write", async (ctx, context) => {
      const Body = await readBody(ctx);
      if (!Number.isInteger(Body.version)) throw invalid("version");
      // The balance has a history: it changes only through movements.
      if (Body.stock !== undefined) throw invalid("stock");

      const Item = await findItem(context, ctx.router.params.itemId);
      const Fields = await readFields(context, Body, false);

      // Vehicles the caller cannot see stay as they were.
      if (Fields.compatibleVehicleIds) {
        const Visible = await visibleIds(context);
        Fields.compatibleVehicleIds = [
          ...(Fields.compatibleVehicleIds as ObjectId[]),
          ...(Item.compatibleVehicleIds ?? []).filter((id: ObjectId) =>
            !Visible.has(id.toHexString())
          ),
        ];
      }

      const Updated: any = await FleetPartItemModel.collection
        .findOneAndUpdate(
          { _id: Item._id, fleetId: context.fleet._id, version: Body.version },
          {
            $set: { ...Fields, updatedAt: new Date() },
            $inc: { version: 1 },
          },
          { returnDocument: "after" },
        );
      if (!Updated) throw problem(409, "VERSION_CONFLICT");
      return ok(present(Updated, await visibleIds(context)));
    });
  }

  @Post(`${Base}/:itemId/movements/`)
  public addMovement(_route: IRoute) {
    return work("write", async (ctx, context) => {
      const Body = await readBody(ctx);
      return await onceOnly(
        ctx,
        context.caller,
        `parts-movement:${ctx.router.params.itemId}`,
        Body,
        async () => {
          const Item = await findItem(context, ctx.router.params.itemId);
          const Delta = Body.delta;
          if (
            !Number.isInteger(Delta) || Delta === 0 ||
            Math.abs(Delta as number) > MaxCount
          ) throw invalid("delta");
          const Reason = text(Body.reason, "reason", 200);
          let VehicleId: ObjectId | null = null;
          if (Body.vehicleId !== undefined && Body.vehicleId !== null) {
            const Id = vehicleObjectId(Body.vehicleId);
            if (!Id) throw invalid("vehicleId");
            VehicleId = (await findLink(context, Id.toHexString())).vehicleId;
          }

          const Now = new Date();
          const Result = await inTransaction(async (session) => {
            const Updated: any = await FleetPartItemModel.collection
              .findOneAndUpdate(
                {
                  _id: Item._id,
                  fleetId: context.fleet._id,
                  ...((Delta as number) < 0
                    ? { stock: { $gte: -(Delta as number) } }
                    : {}),
                },
                {
                  $inc: { stock: Delta as number, version: 1 },
                  $set: { updatedAt: Now },
                },
                { returnDocument: "after", session },
              );
            if (!Updated) throw problem(409, "INSUFFICIENT_STOCK");
            const Movement = {
              _id: new ObjectId(),
              fleetId: context.fleet._id,
              itemId: Item._id,
              delta: Delta as number,
              balance: Updated.stock,
              reason: Reason,
              vehicleId: VehicleId,
              accountId: context.caller.account._id,
              at: Now,
              createdAt: Now,
              updatedAt: Now,
            };
            await FleetPartMovementModel.collection.insertOne(
              Movement as any,
              { session },
            );
            return { item: Updated, movement: Movement };
          });

          const Visible = await visibleIds(context);
          return {
            status: 201,
            data: {
              item: present(Result.item, Visible),
              movement: presentMovement(Result.movement, Visible),
            },
          };
        },
      );
    });
  }

  @Get(`${Base}/:itemId/movements/`)
  public listMovements(_route: IRoute) {
    return work("read", async (ctx, context) => {
      const Page = page(ctx);
      const Item = await findItem(context, ctx.router.params.itemId);
      const Filter = { itemId: Item._id, fleetId: context.fleet._id };
      const [Rows, Total, Visible] = await Promise.all([
        FleetPartMovementModel.collection.find(Filter as any)
          .sort({ at: -1, _id: -1 })
          .skip(Page.offset).limit(Page.limit).toArray(),
        FleetPartMovementModel.collection.countDocuments(Filter as any),
        visibleIds(context),
      ]);
      return ok({
        results: Rows.map((row) => presentMovement(row, Visible)),
        totalCount: Total,
      });
    });
  }
}

const presentMovement = (row: any, visible: Set<string>) => ({
  id: row._id.toHexString(),
  itemId: row.itemId.toHexString(),
  delta: row.delta,
  balance: row.balance,
  reason: row.reason ?? null,
  vehicleId: row.vehicleId && visible.has(row.vehicleId.toHexString())
    ? vehicleRef(row.vehicleId)
    : null,
  at: new Date(row.at).toISOString(),
});
