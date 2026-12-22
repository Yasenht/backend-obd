// deno-lint-ignore-file no-explicit-any
/**
 * 3D garage models (3D_VIRTUAL_GARAGE_BACKEND_REQUIREMENTS.md §3, §4, §6;
 * CARIMAGES_API_BACKEND_REQUIREMENTS.md §3, §7, §10, §11; owner decisions
 * G1–G6).
 *
 * The list and the requests need a signed-in user. The query carries no VIN,
 * vehicle id or user data. One log line per list, provider step and file
 * (verification file §6, owner decision G10 A) carries the make, model and
 * year, never a token, key, secret, signature or user id. A provider problem
 * never turns into an error for the app: the list is then just shorter.
 * Files are served from this host through signed, expiring links.
 */
import {
  BaseController,
  Controller,
  Get,
  type IRoute,
  Post,
  RawResponse,
} from "@Core/common/mod.ts";
import {
  ensureGarageIndexes,
  GarageModelRequestModel,
} from "@Models/garage.ts";
import { ensureFleetIndexes } from "@Models/fleet.ts";
import { callerOf, guard } from "@Helpers/access-guard.ts";
import { answer, Problem, problem, readBody } from "@Helpers/envelope.ts";
import { onceOnly } from "@Helpers/fleet-service.ts";
import { enforce } from "@Helpers/rate-limits.ts";
import { sha256Hex } from "@Helpers/health.ts";
import {
  type GarageQuery,
  nameKey,
  ownModels,
  presentModel,
  providerCandidate,
  readFile,
  verifyFileSignature,
} from "@Helpers/garage-library.ts";
import { carimagesConfig } from "@Helpers/carimages.ts";

const HourSeconds = 60 * 60;
const DaySeconds = 24 * HourSeconds;
const MaxModels = 20;

const invalid = (field: string) => problem(422, "INVALID_REQUEST", { field });

/**
 * `If-None-Match` uses the weak comparison (RFC 9110 §13.1.2): `W/"x"`
 * matches `"x"`. The server itself weakens our tags when Deno compresses a
 * response (Deno 2.6, as in production), so the app sends `W/"…"` back. A
 * list of tags and `*` are accepted too.
 */
const matchesTag = (header: string | null, tag: string) => {
  const opaque = (value: string) => value.trim().replace(/^W\//i, "");
  return !!header &&
    header.split(",").some((item) =>
      item.trim() === "*" || opaque(item) === opaque(tag)
    );
};

const logLine = (event: string, details: Record<string, unknown>) =>
  console.info(JSON.stringify({ event, ...details }));

/** The query of §3, from a URL or a body; every value is text. */
const readQuery = (read: (name: string) => unknown): GarageQuery => {
  const text = (name: string, max: number, required = false) => {
    const Value = read(name);
    if (Value === undefined || Value === null || Value === "") {
      if (required) throw invalid(name);
      return null;
    }
    if (typeof Value !== "string" || Value.trim().length > max) {
      throw invalid(name);
    }
    const Trimmed = Value.trim();
    if (required && !nameKey(Trimmed)) throw invalid(name);
    return Trimmed || null;
  };
  const Year = text("year", 4);
  if (Year !== null && !/^(19|20)\d{2}$/.test(Year)) throw invalid("year");
  return {
    make: text("make", 60, true)!,
    model: text("model", 60, true)!,
    year: Year === null ? null : Number(Year),
    generationId: text("generationId", 120),
    trim: text("trim", 60),
    bodyType: text("bodyType", 40),
    market: text("market", 20),
  };
};

/** §4, §7: one stored version, by a signed link. 403 when it expired. */
const serveFile = async (ctx: any) => {
  const ModelId = String(ctx.router.params.modelId ?? "");
  const File = /^([A-Za-z0-9_.-]{1,40})\.glb$/.exec(
    String(ctx.router.params.file ?? ""),
  );
  const Params = ctx.router.request.url.searchParams as URLSearchParams;
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(ModelId) || !File) {
    throw problem(404, "NOT_FOUND");
  }
  const Valid = await verifyFileSignature(
    ModelId,
    File[1],
    Params.get("expires") ?? "",
    Params.get("sig") ?? "",
  );
  if (!Valid) throw problem(403, "FORBIDDEN");

  const Found = await readFile(ModelId, File[1]);
  // A version that was replaced or withdrawn: the app asks again.
  if (!Found) throw problem(410, "NOT_FOUND");

  const Remaining = Number(Params.get("expires")) - Date.now() / 1000;
  logLine("garage.file", {
    modelId: ModelId,
    status: 200,
    bytes: Found.bytes.byteLength,
  });
  return RawResponse.body(Found.bytes, "model/gltf-binary")
    .header("Content-Length", String(Found.bytes.byteLength))
    .header("Cache-Control", `private, max-age=${Math.floor(Remaining)}`)
    .header("X-Content-Type-Options", "nosniff")
    .header("ETag", `"${Found.record.sha256}"`);
};

@Controller("/garage/", {
  name: "garage",
  middlewares: [
    async (_ctx: unknown, next: () => Promise<unknown>) => {
      // The repeat protection of model requests needs the fleet indexes.
      await Promise.all([ensureGarageIndexes(), ensureFleetIndexes()]);
      await next();
    },
    guard(),
  ],
})
export default class GarageController extends BaseController {
  /** §3: candidates for one vehicle; the app decides between them. */
  @Get("/models/")
  public listModels(_route: IRoute) {
    return answer(async (ctx) => {
      await enforce({
        name: "garage:models",
        who: String(callerOf(ctx)!.account._id),
        max: 30,
        windowSeconds: HourSeconds,
      });
      const Params = ctx.router.request.url.searchParams as URLSearchParams;
      const Query = readQuery((name) => Params.get(name));
      const Started = Date.now();

      const Models: any[] = [];
      for (const Record of await ownModels(Query)) {
        Models.push(await presentModel(ctx, Record));
      }
      const Outcome = await providerCandidate(Query);
      const Candidate = Outcome.candidate;
      if (Candidate) {
        Models.push(
          await presentModel(ctx, Candidate.record, {
            exact: Candidate.exact,
            generationId: Query.generationId,
            names: { make: Query.make, model: Query.model },
          }),
        );
      }

      const Data = { models: Models.slice(0, MaxModels) };
      logLine("garage.models.list", {
        make: Query.make,
        model: Query.model,
        year: Query.year,
        returned: Data.models.length,
        fromProvider: Candidate ? 1 : 0,
        ms: Date.now() - Started,
        skipped: Outcome.skipped,
        cached: Outcome.cached,
      });
      // Links are stable for half their life, so the ETag is too (§10).
      const Tag = `"${(await sha256Hex(JSON.stringify(Data))).slice(0, 32)}"`;
      const MaxAge = Math.max(
        0,
        Math.min(3600, Math.floor(carimagesConfig().urlTtlSeconds / 2) - 60),
      );
      if (matchesTag(ctx.router.request.headers.get("if-none-match"), Tag)) {
        return RawResponse.statusCode(304).body(null)
          .header("ETag", Tag)
          .header("Cache-Control", `private, max-age=${MaxAge}`);
      }
      // Not `ok()`: its `no-store` would forbid the caching of §10.
      return RawResponse.statusCode(200)
        .body({ status: true, data: Data }, "application/json")
        .header("ETag", Tag)
        .header("Cache-Control", `private, max-age=${MaxAge}`);
    });
  }

  /** §6: a model that is missing. Identical vehicles are counted together. */
  @Post("/model-requests/")
  public requestModel(_route: IRoute) {
    return answer(async (ctx) => {
      const Body = await readBody(ctx);
      const Caller = callerOf(ctx)!;
      return await onceOnly(
        ctx,
        Caller,
        "garage-model-requests",
        Body,
        async () => {
          const Query = readQuery((name) => Body[name]);
          await enforce({
            name: "garage:requests",
            who: String(Caller.account._id),
            max: 10,
            windowSeconds: DaySeconds,
          });
          const Key = await sha256Hex(JSON.stringify([
            nameKey(Query.make),
            nameKey(Query.model),
            Query.year,
            Query.generationId,
            Query.trim ? nameKey(Query.trim) : null,
            Query.bodyType ? nameKey(Query.bodyType) : null,
            Query.market ? nameKey(Query.market) : null,
          ]));
          const Now = new Date();
          // Who asked is not stored: only how many asked (§6).
          const Row: any = await GarageModelRequestModel.collection
            .findOneAndUpdate(
              { key: Key },
              {
                $inc: { count: 1 },
                $set: { updatedAt: Now },
                $setOnInsert: {
                  ...Query,
                  key: Key,
                  state: "received",
                  garageModelId: null,
                  createdAt: Now,
                },
              } as any,
              { upsert: true, returnDocument: "after" },
            );
          return {
            status: 202,
            data: { requestId: Row._id.toHexString(), state: Row.state },
          };
        },
      );
    });
  }

  /** §4, §7: the file, with one log line per answer (G10). */
  @Get("/files/:modelId/:file")
  public file(_route: IRoute) {
    return answer(async (ctx) => {
      try {
        return await serveFile(ctx);
      } catch (error) {
        if (error instanceof Problem) {
          logLine("garage.file", {
            modelId: /^[A-Za-z0-9_-]{1,80}$/.test(
                String(ctx.router.params.modelId ?? ""),
              )
              ? ctx.router.params.modelId
              : null,
            status: error.status,
          });
        }
        throw error;
      }
    });
  }
}
