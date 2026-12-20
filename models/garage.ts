// deno-lint-ignore-file no-explicit-any
/**
 * 3D model library of the garage and the CarImagesAPI bookkeeping
 * (3D_VIRTUAL_GARAGE_BACKEND_REQUIREMENTS.md §8,
 * CARIMAGES_API_BACKEND_REQUIREMENTS.md §8, owner decisions G2, G4).
 *
 * No VIN, vehicle id or user id is stored here. A model file lives in
 * `garageModelChunks`, split below MongoDB's 16 MB document limit.
 */
import e from "validator";
import { Mongo, ObjectId } from "mongo";

const IdField = () => e.optional(e.instanceOf(ObjectId, { instantiate: true }));
const Timestamps = () => ({
  createdAt: e.optional(e.date()).default(() => new Date()),
  updatedAt: e.optional(e.date()).default(() => new Date()),
});

export const GarageModelSchema = e.object({
  _id: IdField(),
  /** Public id, stable per model (per provider generation). */
  modelId: e.string().max(80),
  version: e.string().max(40),
  sizeBytes: e.number(),
  sha256: e.string().max(64),
  coverage: e.any(),
  makeKey: e.string().max(80),
  modelKey: e.string().max(80),
  source: e.string().max(80),
  license: e.any(),
  verification: e.in(["approved", "review", "rejected"] as const),
  publication: e.in(["published", "review", "unpublished"] as const),
  /** Set for models from a provider; null for our own library. */
  provider: e.optional(e.any()),
  ...Timestamps(),
});
export const GarageModelModel = Mongo.model("garageModel", GarageModelSchema);

/** Raw file bytes of one model version, in order of `n`. */
export const GarageModelChunkSchema = e.object({
  _id: IdField(),
  modelId: e.string().max(80),
  version: e.string().max(40),
  n: e.number(),
  data: e.any(),
  ...Timestamps(),
});
export const GarageModelChunkModel = Mongo.model(
  "garageModelChunk",
  GarageModelChunkSchema,
);

/**
 * Reviewed names that differ between our catalogue and a provider
 * ("Golf IV" vs "golf"). Filled by hand until an admin panel exists.
 */
export const ProviderModelMapSchema = e.object({
  _id: IdField(),
  provider: e.string().max(40),
  ourMakeKey: e.string().max(80),
  ourModelKey: e.string().max(80),
  ourGenerationId: e.optional(e.or([e.null(), e.string().max(120)])),
  providerMake: e.string().max(80),
  providerModel: e.string().max(80),
  providerGeneration: e.optional(e.or([e.null(), e.string().max(120)])),
  reviewedBy: e.optional(e.or([e.null(), e.string().max(120)])),
  reviewedAt: e.optional(e.or([e.null(), e.date()])),
  ...Timestamps(),
});
export const ProviderModelMapModel = Mongo.model(
  "providerModelMap",
  ProviderModelMapSchema,
);

export const ProviderUsageSchema = e.object({
  _id: IdField(),
  provider: e.string().max(40),
  /** UTC day, `YYYY-MM-DD`. */
  day: e.string().max(10),
  endpoint: e.string().max(40),
  requests: e.number(),
  errors429: e.number(),
  errors4xx: e.number(),
  errors5xx: e.number(),
  ...Timestamps(),
});
export const ProviderUsageModel = Mongo.model(
  "providerUsage",
  ProviderUsageSchema,
);

/** Cached provider answers, keyed by a hash of the request without keys. */
export const ProviderLookupSchema = e.object({
  _id: IdField(),
  provider: e.string().max(40),
  queryHash: e.string().max(64),
  result: e.optional(e.any()),
  fetchedAt: e.date(),
  expiresAt: e.date(),
  ...Timestamps(),
});
export const ProviderLookupModel = Mongo.model(
  "providerLookup",
  ProviderLookupSchema,
);

/** §6 of the garage file: identical requests are counted together. */
export const GarageModelRequestSchema = e.object({
  _id: IdField(),
  key: e.string().max(64),
  make: e.string().max(60),
  model: e.string().max(60),
  year: e.optional(e.or([e.null(), e.number()])),
  generationId: e.optional(e.or([e.null(), e.string().max(120)])),
  trim: e.optional(e.or([e.null(), e.string().max(60)])),
  bodyType: e.optional(e.or([e.null(), e.string().max(40)])),
  market: e.optional(e.or([e.null(), e.string().max(20)])),
  count: e.number(),
  state: e.in(["received", "in_progress", "done", "rejected"] as const),
  garageModelId: e.optional(e.or([e.null(), e.string().max(80)])),
  ...Timestamps(),
});
export const GarageModelRequestModel = Mongo.model(
  "garageModelRequest",
  GarageModelRequestSchema,
);

const IndexSpecs: Array<[any, any[]]> = [
  [GarageModelModel, [
    {
      key: { modelId: 1, version: 1 },
      name: "garage_model_version",
      unique: true,
    },
    { key: { makeKey: 1, modelKey: 1 }, name: "garage_model_make_model" },
  ]],
  [GarageModelChunkModel, [
    {
      key: { modelId: 1, version: 1, n: 1 },
      name: "garage_chunk_order",
      unique: true,
    },
  ]],
  [ProviderModelMapModel, [
    {
      key: { provider: 1, ourMakeKey: 1, ourModelKey: 1, ourGenerationId: 1 },
      name: "provider_map_ours",
    },
  ]],
  [ProviderUsageModel, [
    {
      key: { provider: 1, day: 1, endpoint: 1 },
      name: "provider_usage_day",
      unique: true,
    },
  ]],
  [ProviderLookupModel, [
    {
      key: { provider: 1, queryHash: 1 },
      name: "provider_lookup_key",
      unique: true,
    },
    {
      key: { expiresAt: 1 },
      name: "provider_lookup_ttl",
      expireAfterSeconds: 0,
    },
  ]],
  [GarageModelRequestModel, [
    { key: { key: 1 }, name: "garage_request_key", unique: true },
  ]],
];

let Ensured: Promise<void> | null = null;

export const ensureGarageIndexes = (): Promise<void> =>
  Ensured ??= (async () => {
    for (const [Model, Specs] of IndexSpecs) {
      await Model.collection.createIndexes(Specs);
    }
  })().catch((error) => {
    Ensured = null;
    throw error;
  });
