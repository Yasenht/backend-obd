// deno-lint-ignore-file no-explicit-any
/**
 * Candidates for `GET /garage/models/` (3D_VIRTUAL_GARAGE §3,
 * CARIMAGES_API_BACKEND_REQUIREMENTS.md §3, §6, §7; owner decisions G1–G3).
 *
 * Matching follows §6: make and model only by name (or the reviewed map),
 * never by fuzzy search; the generation by the map, else by years and body.
 * A model the provider marks as fallback, or whose flags cannot be read, is
 * never returned. Every file is checked, stored here, and served from our
 * own host through signed links.
 */
import { ObjectId } from "mongo";
import {
  GarageModelChunkModel,
  GarageModelModel,
  ProviderLookupModel,
  ProviderModelMapModel,
} from "@Models/garage.ts";
import {
  cachedCall,
  callProvider,
  carimagesBlocked,
  carimagesConfig,
  downloadFile,
  logStep,
  ProviderId,
  providerUrlsIn,
} from "@Helpers/carimages.ts";
import { inspectGlb } from "@Helpers/glb.ts";
import { sha256Bytes, sha256Hex } from "@Helpers/health.ts";
import { hmacHex } from "@Helpers/server-keys.ts";
import { imageBaseUrl } from "@Helpers/vehicle-image.ts";

const DayMs = 24 * 60 * 60 * 1000;
const ChunkBytes = 4 * 1024 * 1024;
/** A stored provider model is asked about again after this. */
const RecheckMs = 7 * DayMs;
/** §10: result per vehicle query. */
const QueryCacheMs = DayMs;

export interface GarageQuery {
  make: string;
  model: string;
  year: number | null;
  generationId: string | null;
  trim: string | null;
  bodyType: string | null;
  market: string | null;
}

/** §3 of the garage file: no case, spaces or punctuation. */
export const nameKey = (value: string) =>
  value.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const log = (event: string, details: Record<string, unknown> = {}) =>
  console.warn(JSON.stringify({ event, ...details }));

/* Provider catalogue (§6 steps 2–4) ---------------------------------------- */

const listOf = (json: any): any[] =>
  Array.isArray(json) ? json : Array.isArray(json?.data) ? json.data : [];

/** Generations at the top level, or inside `data`. */
const generationsOf = (json: any): any[] =>
  Array.isArray(json?.generations)
    ? json.generations
    : Array.isArray(json?.data?.generations)
    ? json.data.generations
    : [];

/**
 * Where a 3D reply may hold its flags besides the top level. The docs show
 * no example (§5); the real reply, seen 2026-12-21, is
 * `{ vehicle: {…}, model: { glb, format, mime, watermarked, fallback } }`.
 */
const FlagHolders = ["model", "data", "vehicle"] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** The part of a 3D reply that holds `fallback`, else the reply itself. */
const flagsOf = (json: any) => {
  if (!isObject(json) || "fallback" in json) return json;
  const Holder = FlagHolders.find((name) =>
    isObject(json[name]) && "fallback" in (json[name] as object)
  );
  return Holder ? json[Holder] : json;
};

/** A flag for the log: its value when plain, else only its type. */
const flagForLog = (value: unknown) =>
  value === null || ["boolean", "number"].includes(typeof value)
    ? value
    : typeof value === "string"
    ? `string(${value.length})`
    : typeof value;

/** Field names only, never values: they may hold signed links. */
const fieldNames = (value: any) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value).slice(0, 30)
    : null;

const slugOf = (item: any) =>
  typeof item?.slug === "string" && /^[a-z0-9-]{1,80}$/i.test(item.slug)
    ? item.slug
    : null;

const byName = (items: any[], wanted: string) => {
  const Key = nameKey(wanted);
  return items.find((item) =>
    slugOf(item) &&
    (nameKey(String(item.name ?? "")) === Key ||
      nameKey(String(item.slug)) === Key)
  ) ?? null;
};

const reviewedMap = async (query: GarageQuery) => {
  const Base = {
    provider: ProviderId,
    ourMakeKey: nameKey(query.make),
    ourModelKey: nameKey(query.model),
  };
  return (query.generationId
    ? await ProviderModelMapModel.collection.findOne({
      ...Base,
      ourGenerationId: query.generationId,
    })
    : null) ??
    await ProviderModelMapModel.collection.findOne({
      ...Base,
      ourGenerationId: null,
    } as any) as any;
};

const yearOf = (value: unknown) => {
  const Year = Number(value);
  return Number.isInteger(Year) && Year > 1900 && Year < 2100 ? Year : null;
};

/**
 * §6 step 4. `exact` only when the reviewed map names the generation: only
 * then does the answer carry our `generationId`.
 */
export const chooseGeneration = (
  generations: any[],
  query: GarageQuery,
  mappedSlug: string | null,
) => {
  const Valid = generations.filter((item) =>
    slugOf(item) && yearOf(item.year_start)
  );
  if (mappedSlug) {
    const Mapped = Valid.find((item) => item.slug === mappedSlug);
    if (Mapped) return { generation: Mapped, exact: true };
  }
  if (!Valid.length) return null;

  const Body = query.bodyType ? nameKey(query.bodyType) : null;
  const bodyFits = (item: any) =>
    !Body || !item.body_type || nameKey(String(item.body_type)) === Body;
  const end = (item: any) => yearOf(item.year_end) ?? new Date().getFullYear();
  const distance = (item: any) =>
    query.year === null
      ? 0
      : query.year < item.year_start
      ? item.year_start - query.year
      : query.year > end(item)
      ? query.year - end(item)
      : 0;

  // Body first, then the nearest years, then the newest.
  const Ranked = [...Valid].sort((a, b) =>
    Number(bodyFits(b)) - Number(bodyFits(a)) ||
    distance(a) - distance(b) ||
    b.year_start - a.year_start
  );
  return { generation: Ranked[0], exact: false };
};

/* Stored files (§7) --------------------------------------------------------- */

const safeId = (parts: string[]) => {
  const Raw = `carimages-${parts.join("-")}`.replace(/[^A-Za-z0-9_-]/g, "-");
  return Raw.length <= 80 ? Raw : `${Raw.slice(0, 71)}-${Raw.length}`;
};

const usedStorage = async () => {
  const Rows: any[] = await GarageModelModel.collection.aggregate([
    { $group: { _id: null, bytes: { $sum: "$sizeBytes" } } },
  ]).toArray();
  return Rows[0]?.bytes ?? 0;
};

const deleteVersion = async (modelId: string, version: string) => {
  await GarageModelChunkModel.collection.deleteMany({ modelId, version });
  await GarageModelModel.collection.deleteOne({ modelId, version });
};

/** Terms §10: when the subscription ends, every stored copy goes. */
export const purgeEndedSubscription = async () => {
  const Until = carimagesConfig().cacheUntil;
  if (!Until || Until.getTime() > Date.now()) return false;
  const Rows: any[] = await GarageModelModel.collection.find(
    { "provider.id": ProviderId } as any,
    { projection: { modelId: 1, version: 1 } },
  ).toArray();
  for (const Row of Rows) await deleteVersion(Row.modelId, Row.version);
  if (Rows.length) log("carimages.purged", { models: Rows.length });
  return true;
};

const storeVersion = async (record: any, bytes: Uint8Array) => {
  const Now = new Date();
  for (
    let Offset = 0, N = 0;
    Offset < bytes.byteLength;
    Offset += ChunkBytes, N++
  ) {
    await GarageModelChunkModel.collection.insertOne({
      modelId: record.modelId,
      version: record.version,
      n: N,
      data: bytes.subarray(Offset, Offset + ChunkBytes),
      createdAt: Now,
      updatedAt: Now,
    } as any);
  }
  // The record last: a half-written file is never offered.
  await GarageModelModel.collection.insertOne({
    ...record,
    createdAt: Now,
    updatedAt: Now,
  });
};

export const readFile = async (modelId: string, version: string) => {
  const Record: any = await GarageModelModel.collection.findOne({
    modelId,
    version,
  });
  if (!Record) return null;
  const Chunks: any[] = await GarageModelChunkModel.collection.find(
    { modelId, version } as any,
  ).sort({ n: 1 }).toArray();
  const Bytes = new Uint8Array(Record.sizeBytes);
  let Offset = 0;
  for (const Chunk of Chunks) {
    // MongoDB returns a `Binary`: its bytes are `buffer` up to `position`.
    const Data = Chunk.data;
    const Part: Uint8Array | null = Data instanceof Uint8Array
      ? Data
      : Data?.buffer instanceof Uint8Array
      ? Data.buffer.subarray(0, Data.position ?? Data.buffer.byteLength)
      : null;
    if (!Part || Offset + Part.byteLength > Bytes.byteLength) return null;
    Bytes.set(Part, Offset);
    Offset += Part.byteLength;
  }
  return Offset === Record.sizeBytes ? { record: Record, bytes: Bytes } : null;
};

/* The 3D model of one provider generation (§6 steps 5–7) ------------------- */

/**
 * `transient`: the provider could not be asked or did not answer, so the
 * outcome says nothing about this car and must not be remembered (G11).
 */
interface Fetched {
  record: any | null;
  transient: boolean;
}

const fetchModel = async (
  make: any,
  model: any,
  generation: any,
): Promise<Fetched> => {
  const ModelId = safeId([make.slug, model.slug, generation.slug]);
  const Stored: any = await GarageModelModel.collection.find(
    { modelId: ModelId } as any,
  ).sort({ createdAt: -1 }).limit(1).next();
  if (
    Stored &&
    Date.now() - new Date(Stored.provider.fetchedAt).getTime() < RecheckMs
  ) {
    logStep({ step: "model", status: 200, cached: true });
    return { record: Stored, transient: false };
  }

  const Answer = await callProvider(
    "model",
    `/api/v1/vehicles/${make.slug}/${model.slug}/${generation.slug}/model?redirect=0`,
    { secretInQuery: true },
  );
  // Provider unavailable: what we already hold is still valid.
  if (!Answer) return { record: Stored ?? null, transient: true };

  const Json = Answer.json;
  const Flags = flagsOf(Json);
  const Urls = [...providerUrlsIn(Json)];
  const refuse = (reason: string) => {
    // The shape of the reply, without values, to confirm its field names.
    log("carimages.no_model", {
      reason,
      status: Answer.status,
      fields: fieldNames(Json),
      dataFields: fieldNames(Json?.data),
      modelFields: fieldNames(Json?.model),
      vehicleFields: fieldNames(Json?.vehicle),
      fallback: flagForLog(Flags?.fallback),
      watermarked: flagForLog(Flags?.watermarked),
      links: Urls.length,
    });
    return { record: null, transient: false };
  };
  // §6 step 5: a fallback, or flags that cannot be read, is a fallback.
  if (Answer.status !== 200) return refuse("status");
  if (Flags?.fallback !== false) return refuse("fallback");
  if (Urls.length !== 1) return refuse("url");

  const Bytes = await downloadFile(Urls[0]);
  if (!Bytes) {
    log("carimages.no_model", { reason: "download" });
    return { record: Stored ?? null, transient: true };
  }
  const Check = inspectGlb(Bytes);
  if (!Check.ok) {
    log("carimages.no_model", { reason: Check.reason });
    return { record: null, transient: false };
  }
  const Sha = await sha256Bytes(Bytes);

  const Fields = {
    fetchedAt: new Date(),
    // A missing flag is shown as a watermark: never promise a clean model.
    watermarked: Flags.watermarked !== false,
  };
  if (Stored?.sha256 === Sha) {
    await GarageModelModel.collection.updateOne({ _id: Stored._id }, {
      $set: {
        "provider.fetchedAt": Fields.fetchedAt,
        "provider.watermarked": Fields.watermarked,
        updatedAt: new Date(),
      },
    });
    return {
      record: { ...Stored, provider: { ...Stored.provider, ...Fields } },
      transient: false,
    };
  }

  const Limit = carimagesConfig().storageLimitBytes;
  if ((await usedStorage()) + Bytes.byteLength > Limit) {
    log("carimages.storage_full", { limitBytes: Limit });
    return { record: Stored ?? null, transient: false };
  }

  const Record = {
    _id: new ObjectId(),
    modelId: ModelId,
    version: `${new Date().toISOString().slice(0, 10)}-${Sha.slice(0, 8)}`,
    sizeBytes: Bytes.byteLength,
    sha256: Sha,
    coverage: {
      kind: "vehicle",
      make: String(make.name ?? make.slug),
      model: String(model.name ?? model.slug),
      yearFrom: yearOf(generation.year_start),
      yearTo: yearOf(generation.year_end),
      bodyType: typeof generation.body_type === "string"
        ? generation.body_type.toLowerCase()
        : null,
    },
    makeKey: nameKey(String(make.name ?? make.slug)),
    modelKey: nameKey(String(model.name ?? model.slug)),
    source: "CarImagesAPI",
    license: {
      name: "CarImagesAPI subscription",
      attribution: null,
      redistributable: false,
    },
    verification: "approved",
    publication: "published",
    provider: {
      id: ProviderId,
      make: make.slug,
      model: model.slug,
      generation: generation.slug,
      generationName: typeof generation.name === "string"
        ? generation.name.slice(0, 80)
        : null,
      generatedFromImage: true,
      triangles: Check.triangles,
      ...Fields,
    },
  };
  await storeVersion(Record, Bytes);
  // One path per version; the older file is no longer offered.
  if (Stored) await deleteVersion(Stored.modelId, Stored.version);
  return { record: Record, transient: false };
};

export interface ProviderOutcome {
  candidate: { record: any; exact: boolean } | null;
  /** Why the provider was not asked or did not answer; null otherwise. */
  skipped: string | null;
  /** Answered from the per-query cache. */
  cached: boolean;
}

/** The provider candidate for one vehicle (§6, §11), and how it went. */
export const providerCandidate = async (
  query: GarageQuery,
): Promise<ProviderOutcome> => {
  const Blocked = carimagesBlocked();
  if (Blocked) return { candidate: null, skipped: Blocked, cached: false };
  if (await purgeEndedSubscription()) {
    return { candidate: null, skipped: "subscription_ended", cached: false };
  }

  // `v3`: answers kept before may hold a provider error (G11) or a model
  // whose flags were not found (G9b) as "none".
  const QueryHash = await sha256Hex(
    `query|v3|${
      JSON.stringify([
        nameKey(query.make),
        nameKey(query.model),
        query.year,
        query.generationId,
        query.bodyType ? nameKey(query.bodyType) : null,
      ])
    }`,
  );
  const Cached: any = await ProviderLookupModel.collection.findOne({
    provider: ProviderId,
    queryHash: QueryHash,
    expiresAt: { $gt: new Date() },
  });
  if (Cached) {
    if (!Cached.result) return { candidate: null, skipped: null, cached: true };
    const Record: any = await GarageModelModel.collection.findOne({
      modelId: Cached.result.modelId,
    });
    if (Record) {
      return {
        candidate: { record: Record, exact: Cached.result.exact },
        skipped: null,
        cached: true,
      };
    }
  }

  const { found: Found, transient } = await resolve(query);
  const Outcome = {
    candidate: Found,
    skipped: transient ? "provider_unavailable" : null,
    cached: false,
  };
  // G11: "none" is kept only when the provider really said so.
  if (!Found && transient) return Outcome;
  const Now = new Date();
  await ProviderLookupModel.collection.updateOne(
    { provider: ProviderId, queryHash: QueryHash },
    {
      $set: {
        result: Found
          ? { modelId: Found.record.modelId, exact: Found.exact }
          : null,
        fetchedAt: Now,
        expiresAt: new Date(Now.getTime() + QueryCacheMs),
        updatedAt: Now,
      },
      $setOnInsert: { createdAt: Now },
    },
    { upsert: true },
  );
  return Outcome;
};

const resolve = async (
  query: GarageQuery,
): Promise<
  { found: { record: any; exact: boolean } | null; transient: boolean }
> => {
  const None = { found: null, transient: false };
  const Unavailable = { found: null, transient: true };
  const Map = await reviewedMap(query);

  const Makes = await cachedCall("makes", "/api/v1/makes");
  if (!Makes) return Unavailable;
  const Make = Map
    ? listOf(Makes.json).find((item) => item?.slug === Map.providerMake)
    : byName(listOf(Makes.json), query.make);
  if (!Make) return None;

  const Models = await cachedCall(
    "models",
    `/api/v1/makes/${Make.slug}/models`,
  );
  if (!Models) return Unavailable;
  const Model = Map
    ? listOf(Models.json).find((item) => item?.slug === Map.providerModel)
    : byName(listOf(Models.json), query.model);
  if (!Model) return None;

  const Detail = await cachedCall(
    "generations",
    `/api/v1/makes/${Make.slug}/models/${Model.slug}`,
  );
  if (!Detail) return Unavailable;
  const Chosen = chooseGeneration(
    generationsOf(Detail.json),
    query,
    Map?.providerGeneration ?? null,
  );
  if (!Chosen) return None;

  const Fetched = await fetchModel(Make, Model, Chosen.generation);
  return {
    found: Fetched.record
      ? { record: Fetched.record, exact: Chosen.exact }
      : null,
    transient: Fetched.transient,
  };
};

/* Answers (§3) -------------------------------------------------------------- */

const fileMessage = (modelId: string, version: string, expires: number) =>
  `garage-file|${modelId}|${version}|${expires}`;

/**
 * Links are stable for half their lifetime, so an unchanged list has an
 * unchanged ETag, and each link still has at least half of it left.
 */
export const signFileUrl = async (ctx: any, record: any, now = Date.now()) => {
  const Ttl = carimagesConfig().urlTtlSeconds;
  const Half = Math.floor(Ttl / 2);
  const Expires = (Math.floor(now / 1000 / Half) + 2) * Half;
  const Signature = await hmacHex(
    "lookup",
    fileMessage(record.modelId, record.version, Expires),
  );
  return {
    url: `${
      imageBaseUrl(ctx)
    }/garage/files/${record.modelId}/${record.version}.glb?expires=${Expires}&sig=${Signature}`,
    expiresAt: new Date(Expires * 1000),
  };
};

export const verifyFileSignature = async (
  modelId: string,
  version: string,
  expires: string,
  signature: string,
) => {
  const Expires = Number(expires);
  const Ttl = carimagesConfig().urlTtlSeconds;
  if (!Number.isInteger(Expires) || Expires * 1000 <= Date.now()) return false;
  if (Expires * 1000 > Date.now() + Ttl * 1000 + 60_000) return false;
  const Expected = await hmacHex(
    "lookup",
    fileMessage(modelId, version, Expires),
  );
  const Given = signature.toLowerCase();
  if (Expected.length !== Given.length) return false;
  // Compared in constant time.
  let Difference = 0;
  for (let index = 0; index < Expected.length; index++) {
    Difference |= Expected.charCodeAt(index) ^ Given.charCodeAt(index);
  }
  return Difference === 0;
};

export const presentModel = async (
  ctx: any,
  record: any,
  options: {
    exact?: boolean;
    generationId?: string | null;
    /** G8: our catalogue's names, as the app sent them. */
    names?: { make: string; model: string };
  } = {},
) => {
  const Link = await signFileUrl(ctx, record);
  const Base = {
    id: record.modelId,
    version: record.version,
    format: "glb",
    url: Link.url,
    sizeBytes: record.sizeBytes,
    sha256: record.sha256,
    coverage: {
      ...record.coverage,
      ...(options.names ?? {}),
      // Our catalogue id only when the reviewed map named this generation.
      ...(options.exact && options.generationId
        ? { generationId: options.generationId }
        : {}),
    },
    materialMapping: {},
    source: record.source,
    license: record.license,
    verification: record.verification,
    publication: record.publication,
  };
  if (!record.provider) return Base;

  const CacheUntil = carimagesConfig().cacheUntil;
  return {
    ...Base,
    provider: {
      id: record.provider.id,
      generation: record.provider.generationName ?? record.provider.generation,
      watermarked: record.provider.watermarked,
      placeholder: false,
      generatedFromImage: true,
      urlExpiresAt: Link.expiresAt.toISOString(),
      ...(CacheUntil && CacheUntil.getTime() > Date.now()
        ? { cacheUntil: CacheUntil.toISOString() }
        : {}),
    },
  };
};

/** Our own library (none is uploaded yet: there is no admin panel). */
export const ownModels = async (query: GarageQuery) =>
  await GarageModelModel.collection.find({
    makeKey: nameKey(query.make),
    modelKey: nameKey(query.model),
    "provider.id": { $exists: false },
    publication: { $in: ["published", "review"] },
    verification: { $ne: "rejected" },
  } as any).sort({ updatedAt: -1 }).limit(19).toArray();
