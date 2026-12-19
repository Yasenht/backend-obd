// deno-lint-ignore-file no-explicit-any
/**
 * Parts for a vehicle (SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md §5.1–§5.6),
 * under the owner's decision to use free sources only (P1–P4).
 *
 * A signed-in caller is required on every route. A vehicle named in a body or
 * query is checked like one in a path: one the caller cannot reach answers
 * `404 VEHICLE_NOT_FOUND`, the same as an unknown one.
 */
import {
  BaseController,
  Controller,
  Get,
  type IRoute,
  Post,
} from "@Core/common/mod.ts";
import { ensurePartsIndexes, PartNumberKinds } from "@Models/parts.ts";
import { callerOf, guard } from "@Helpers/access-guard.ts";
import { answer, ok, Problem, problem, readBody } from "@Helpers/envelope.ts";
import {
  CategoryPattern,
  decodeCursor,
  encodeCursor,
  invalid,
  isValidGtin,
  LicensedCatalog,
  normalizePartNumber,
  parsePartId,
  VinPattern,
} from "@Helpers/parts-common.ts";
import {
  findPart,
  lookupParts,
  reachForParts,
  searchParts,
} from "@Helpers/parts-sources.ts";
import { vehicleSpecifications } from "@Helpers/vpic.ts";
import {
  matchesMimeType,
  recognize,
  RecognizePurposes,
  VisionError,
} from "@Helpers/parts-recognize.ts";
import { enforce } from "@Helpers/rate-limits.ts";
import { Env } from "@Core/common/env.ts";

const KB = 1024;
const MB = 1024 * KB;
const MaxImageBytes = 4 * MB;
const DaySeconds = 24 * 60 * 60;

/** §8 rule 7: 30 parts requests a minute per account. */
const parts = (work: (ctx: any) => Promise<any>) =>
  answer(async (ctx) => {
    await enforce({
      name: "parts:minute",
      who: String(callerOf(ctx)!.account._id),
      max: 30,
      windowSeconds: 60,
    });
    return await work(ctx);
  });

const optionalText = (body: any, field: string, max: number) => {
  const Value = body[field];
  if (Value === undefined || Value === null) return null;
  if (typeof Value !== "string" || Value.trim().length > max) {
    throw invalid(field);
  }
  return Value.trim() || null;
};

/** The `vehicle` object of §5.1. Only `vehicleId` is used: the server reads
 * everything else from the stored vehicle instead of trusting the phone. */
const readVehicle = (body: any) => {
  const Vehicle = body.vehicle;
  if (!Vehicle || typeof Vehicle !== "object" || Array.isArray(Vehicle)) {
    throw invalid("vehicle");
  }
  if (typeof Vehicle.vehicleId !== "string" || !Vehicle.vehicleId.trim()) {
    throw invalid("vehicle.vehicleId");
  }
  if (
    Vehicle.vin !== undefined && Vehicle.vin !== null &&
    (typeof Vehicle.vin !== "string" || !VinPattern.test(Vehicle.vin))
  ) throw invalid("vehicle.vin");
  return Vehicle.vehicleId.trim();
};

const query = (ctx: any) =>
  ctx.router.request.url.searchParams as URLSearchParams;

@Controller("/parts/", {
  name: "parts",
  middlewares: [
    async (_ctx: unknown, next: () => Promise<unknown>) => {
      await ensurePartsIndexes();
      await next();
    },
    guard(),
  ],
})
export default class PartsController extends BaseController {
  /** §5.1 */
  @Post("/search/")
  public search(_route: IRoute) {
    return parts(async (ctx) => {
      const Body = await readBody(ctx);
      const VehicleId = readVehicle(Body);
      const Category = optionalText(Body, "category", 60);
      if (Category && !CategoryPattern.test(Category)) {
        throw invalid("category");
      }
      const Query = optionalText(Body, "query", 120);
      if (!Category && !Query) throw invalid("category");
      const Limit: number = (Body.limit as number | undefined) ?? 20;
      if (!Number.isInteger(Limit) || Limit < 1 || Limit > 50) {
        throw invalid("limit");
      }
      const Offset = decodeCursor(Body.cursor);

      const Caller = callerOf(ctx)!;
      const Reach = await reachForParts(Caller, VehicleId);
      const Found = await searchParts(Caller, Reach, {
        category: Category,
        query: Query,
      });
      const Page = Found.parts.slice(Offset, Offset + Limit);
      return ok({
        parts: Page,
        providers: Found.providers,
        nextCursor: Offset + Limit < Found.parts.length
          ? encodeCursor(Offset + Limit)
          : null,
      });
    });
  }

  /** §5.2 */
  @Get("/lookup/")
  public lookup(_route: IRoute) {
    return parts(async (ctx) => {
      const Params = query(ctx);
      const Number_ = (Params.get("number") ?? "").trim();
      const Key = normalizePartNumber(Number_);
      if (Number_.length > 40 || Key.length < 2) throw invalid("number");

      const Kind = Params.get("kind");
      if (
        Kind !== null &&
        !(PartNumberKinds as readonly string[]).includes(Kind)
      ) throw invalid("kind");
      if (Kind === "gtin" && !isValidGtin(Key)) {
        throw problem(422, "INVALID_GTIN", { field: "number" });
      }

      const Caller = callerOf(ctx)!;
      const VehicleId = Params.get("vehicleId");
      const Reach = VehicleId ? await reachForParts(Caller, VehicleId) : null;
      return ok(await lookupParts(Caller, Reach, { key: Key, kind: Kind }));
    });
  }

  /** §5.4: no free source gives verified fluid specifications (P1). */
  @Post("/fluids/")
  public fluids(_route: IRoute) {
    return parts(async (ctx) => {
      await reachForParts(callerOf(ctx)!, readVehicle(await readBody(ctx)));
      return ok({ fluids: [], providers: [LicensedCatalog] });
    });
  }

  /** §5.5: facts decoded by NHTSA from the stored VIN (P3). */
  @Post("/specifications/")
  public specifications(_route: IRoute) {
    return parts(async (ctx) => {
      const Reach = await reachForParts(
        callerOf(ctx)!,
        readVehicle(await readBody(ctx)),
      );
      const Vin = Reach.grant.vehicle?.vin;
      const Found = await vehicleSpecifications(
        typeof Vin === "string" && VinPattern.test(Vin) ? Vin : null,
      );
      return ok({
        specifications: Found.specifications,
        providers: [Found.provider, LicensedCatalog],
      });
    });
  }

  /** §5.6, with 10 photos per account and day (P4). */
  @Post("/recognize/")
  public recognize(_route: IRoute) {
    return parts(async (ctx) => {
      let Body: Record<string, any>;
      try {
        // Base64 makes 4 MB about 5.4 MB.
        Body = await readBody(ctx, { maxBytes: 6 * MB });
      } catch (error) {
        if (error instanceof Problem && error.status === 413) {
          throw problem(413, "IMAGE_TOO_LARGE", { field: "image" });
        }
        throw error;
      }

      const MimeType = Body.mimeType;
      if (MimeType !== "image/jpeg" && MimeType !== "image/png") {
        throw problem(415, "UNSUPPORTED_MEDIA_TYPE", { field: "mimeType" });
      }
      if (!(RecognizePurposes as readonly unknown[]).includes(Body.purpose)) {
        throw invalid("purpose");
      }
      if (typeof Body.image !== "string" || !Body.image) {
        throw invalid("image");
      }
      let Image: Uint8Array;
      try {
        Image = Uint8Array.from(
          atob(Body.image.replace(/^data:image\/\w+;base64,/, "")),
          (char) => char.charCodeAt(0),
        );
      } catch {
        throw invalid("image");
      }
      if (Image.byteLength > MaxImageBytes) {
        throw problem(413, "IMAGE_TOO_LARGE", { field: "image" });
      }
      if (!matchesMimeType(Image, MimeType)) {
        throw problem(415, "UNSUPPORTED_MEDIA_TYPE", { field: "image" });
      }

      const Caller = callerOf(ctx)!;
      if (Body.vehicleId !== undefined && Body.vehicleId !== null) {
        await reachForParts(Caller, Body.vehicleId);
      }

      await enforce({
        name: "parts:recognize",
        who: String(Caller.account._id),
        max: Number(Env.getAll().PARTS_RECOGNIZE_PER_DAY) || 10,
        windowSeconds: DaySeconds,
      });

      try {
        return ok(
          await recognize({
            image: Image,
            mimeType: MimeType,
            purpose: Body.purpose,
          }),
        );
      } catch (error) {
        if (!(error instanceof VisionError)) throw error;
        console.warn(
          JSON.stringify({ event: "parts.recognize_failed", code: error.code }),
        );
        throw error.code === "NOT_CONFIGURED"
          ? problem(503, "SERVICE_UNAVAILABLE")
          : error.code === "TIMEOUT"
          ? problem(504, "PROVIDER_TIMEOUT")
          : problem(502, "PROVIDER_ERROR");
      }
    });
  }

  /** §5.3. Declared last, so that `lookup` is never taken for an id. */
  @Get("/:partId/")
  public get(_route: IRoute) {
    return parts(async (ctx) => {
      let Raw = "";
      try {
        Raw = decodeURIComponent(ctx.router.params.partId ?? "");
      } catch {
        Raw = "";
      }
      const Ref = parsePartId(Raw);
      const Part = Ref && await findPart(callerOf(ctx)!, Ref);
      if (!Part) throw problem(404, "PART_NOT_FOUND");
      return ok({ part: Part });
    });
  }
}
