// deno-lint-ignore-file no-explicit-any
/**
 * Extended vehicle specifications (VEHICLE_CATALOG_BACKEND_REQUIREMENTS.md
 * §2, §7, §8).
 *
 * `specs` is an optional sub-document on the existing vehicle record. Every
 * field is optional and an absent field means "unknown": the server never
 * infers, defaults or decodes a value of its own (§4 rule 2). Catalog ids are
 * opaque hints, so an id the server does not know is still accepted (§3).
 */
import { Response } from "@Core/common/mod.ts";
import { KB, parseIsoTimestamp } from "@Helpers/health-api.ts";

export const VehicleSpecsMaxBytes = 4 * KB;

/** Allowed clock skew for a client `updatedAt` (§8). */
export const SpecsFutureSkewMs = 24 * 60 * 60 * 1000;

export const FuelTypes = [
  "petrol",
  "diesel",
  "hybrid",
  "mhev",
  "phev",
  "erev",
  "ev",
  "lpg",
  "cng",
  "fcev",
  "flex",
] as const;

export const Transmissions = [
  "MT",
  "AT",
  "CVT",
  "DCT",
  "AMT",
  "SINGLE",
] as const;

export const BodyTypes = [
  "sedan",
  "hatchback",
  "liftback",
  "wagon",
  "coupe",
  "convertible",
  "roadster",
  "suv",
  "crossover",
  "pickup",
  "van",
  "minivan",
  "truck",
  "bus",
] as const;

export const DriveTypes = ["FWD", "RWD", "AWD", "4WD"] as const;

export const ProductionMarkets = [
  "ly",
  "mena",
  "gcc",
  "na",
  "latam",
  "eu",
  "uk",
  "ru",
  "cn",
  "jp",
  "kr",
  "in",
  "asean",
  "au",
  "af",
  "global",
] as const;

export const SpecSources = ["catalog", "vin", "manual", "mixed"] as const;

export const VinDecodeSources = ["offline", "nhtsa"] as const;

const ManufacturerIdPattern = /^[a-z0-9-]{1,40}$/;
const ModelIdPattern = /^[a-z0-9-]+\/[a-z0-9_.-]{1,60}$/;
const CatalogPathPattern = /^[a-z0-9_./-]+$/;

type FieldRule =
  | { kind: "pattern"; pattern: RegExp; max: number }
  | { kind: "text"; max: number }
  | { kind: "enum"; values: readonly string[] }
  | { kind: "bool" }
  | { kind: "int"; min: number; max: number }
  | { kind: "displacement" }
  | { kind: "decodeSources" }
  | { kind: "timestamp" };

/** Field order is the order of §2.1; output keeps it for stable responses. */
export const SpecFieldRules: Record<string, FieldRule> = {
  manufacturerId: { kind: "pattern", pattern: ManufacturerIdPattern, max: 40 },
  modelId: { kind: "pattern", pattern: ModelIdPattern, max: 120 },
  generationId: { kind: "pattern", pattern: CatalogPathPattern, max: 120 },
  generation: { kind: "text", max: 30 },
  trim: { kind: "text", max: 30 },
  engineId: { kind: "pattern", pattern: CatalogPathPattern, max: 160 },
  engineCode: { kind: "text", max: 24 },
  displacementL: { kind: "displacement" },
  cylinders: { kind: "int", min: 1, max: 16 },
  powerKw: { kind: "int", min: 10, max: 1500 },
  fuelType: { kind: "enum", values: FuelTypes },
  transmission: { kind: "enum", values: Transmissions },
  bodyType: { kind: "enum", values: BodyTypes },
  driveType: { kind: "enum", values: DriveTypes },
  productionMarket: { kind: "enum", values: ProductionMarkets },
  customManufacturer: { kind: "bool" },
  customModel: { kind: "bool" },
  source: { kind: "enum", values: SpecSources },
  vinDecodeSources: { kind: "decodeSources" },
  catalogVersion: { kind: "text", max: 20 },
  updatedAt: { kind: "timestamp" },
};

export const SpecFields = Object.keys(SpecFieldRules);

export interface SpecsIssue {
  field: string;
  message: string;
}

export type VehicleSpecs = Record<string, unknown> & { updatedAt?: Date };

/** Trim and remove C0/C1 control characters (§8). */
export const cleanSpecText = (value: string) => {
  let Out = "";

  for (const Char of value) {
    const Code = Char.codePointAt(0)!;
    if (Code < 0x20 || (Code >= 0x7f && Code <= 0x9f)) continue;
    Out += Char;
  }

  return Out.trim();
};

const normalizeField = (
  field: string,
  rule: FieldRule,
  value: unknown,
  now: Date,
): { value?: unknown; issue?: string } => {
  switch (rule.kind) {
    case "pattern":
    case "text": {
      if (typeof value !== "string") return { issue: "must be a string" };
      const Value = cleanSpecText(value);
      // An empty value is the same as an absent one: unknown.
      if (!Value) return {};
      if (Value.length > rule.max) {
        return { issue: `cannot be longer than ${rule.max} characters` };
      }
      if (rule.kind === "pattern" && !rule.pattern.test(Value)) {
        return { issue: "has an invalid format" };
      }
      return { value: Value };
    }

    case "enum": {
      if (typeof value !== "string") return { issue: "must be a string" };
      const Value = cleanSpecText(value);
      if (!rule.values.includes(Value)) {
        return { issue: `must be one of: ${rule.values.join(", ")}` };
      }
      return { value: Value };
    }

    case "bool":
      return typeof value === "boolean"
        ? { value }
        : { issue: "must be a boolean" };

    case "int":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return { issue: "must be an integer" };
      }
      if (value < rule.min || value > rule.max) {
        return { issue: `must be between ${rule.min} and ${rule.max}` };
      }
      return { value };

    case "displacement": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { issue: "must be a number" };
      }
      const Rounded = Math.round(value * 10) / 10;
      if (!(Rounded > 0.4 && Rounded < 20)) {
        return { issue: "must be greater than 0.4 and less than 20 litres" };
      }
      return { value: Rounded };
    }

    case "decodeSources": {
      if (!Array.isArray(value)) return { issue: "must be an array" };
      const Values = new Set<string>();
      for (const Item of value) {
        if (
          typeof Item !== "string" ||
          !(VinDecodeSources as readonly string[]).includes(Item.trim())
        ) {
          return {
            issue: `items must be one of: ${VinDecodeSources.join(", ")}`,
          };
        }
        Values.add(Item.trim());
      }
      // Stable order, no duplicates; an empty list is unknown.
      const Ordered = VinDecodeSources.filter((item) => Values.has(item));
      return Ordered.length ? { value: Ordered } : {};
    }

    case "timestamp": {
      // The 24 h limit below replaces the parser's default 5 min skew.
      const Parsed = parseIsoTimestamp(value, { allowFutureSkewMinutes: null });
      if (!Parsed.ok) return { issue: "must be an ISO-8601 UTC timestamp" };
      if (Parsed.date.getTime() > now.getTime() + SpecsFutureSkewMs) {
        return { issue: "cannot be more than 24 hours in the future" };
      }
      return { value: Parsed.date };
    }
  }

  return { issue: `${field} is not supported` };
};

/**
 * Validate and normalise a `specs` object.
 *
 * - `unknownKeys: "reject"` (C1): unknown top-level keys are issues, named.
 * - `unknownKeys: "ignore"` (C3): unknown keys are dropped (§7.3).
 *
 * `null` and empty strings mean "unknown" and are omitted, so a client that
 * serialises absent values as `null` clears them under the full-replace
 * semantics of C1.
 */
export const normalizeVehicleSpecs = (
  raw: unknown,
  options: { unknownKeys: "reject" | "ignore"; now?: Date },
): { specs: VehicleSpecs; issues: SpecsIssue[] } => {
  const Issues: SpecsIssue[] = [];
  const Specs: VehicleSpecs = {};

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      specs: Specs,
      issues: [{ field: "specs", message: "specs must be an object." }],
    };
  }

  const Raw = raw as Record<string, unknown>;
  const Now = options.now ?? new Date();

  if (options.unknownKeys === "reject") {
    for (const Key of Object.keys(Raw)) {
      if (!(Key in SpecFieldRules)) {
        Issues.push({
          field: `specs.${Key}`,
          message: `specs.${Key} is not a supported field.`,
        });
      }
    }
  }

  for (const [Field, Rule] of Object.entries(SpecFieldRules)) {
    const Value = Raw[Field];
    if (Value === undefined || Value === null) continue;

    const Result = normalizeField(Field, Rule, Value, Now);

    if (Result.issue) {
      Issues.push({
        field: `specs.${Field}`,
        message: `specs.${Field} ${Result.issue}.`,
      });
    } else if (Result.value !== undefined) {
      Specs[Field] = Result.value;
    }
  }

  return { specs: Specs, issues: Issues };
};

/** A 400 `VALIDATION` envelope whose `messages[]` names every issue. */
export const specsValidationError = (issues: SpecsIssue[]) =>
  Response.statusCode(400).messages(
    issues.map((issue) => ({
      message: issue.message,
      code: "VALIDATION",
      field: issue.field,
    })),
  );

/** Normalise or throw the 400 envelope. */
export const parseVehicleSpecs = (
  raw: unknown,
  options: { unknownKeys: "reject" | "ignore"; now?: Date },
): VehicleSpecs => {
  const { specs, issues } = normalizeVehicleSpecs(raw, options);
  if (issues.length) throw specsValidationError(issues);
  return specs;
};

/** Wire form of stored specs: known fields only, `updatedAt` as ISO. */
export const presentVehicleSpecs = (stored: unknown) => {
  if (!stored || typeof stored !== "object") return null;

  const Stored = stored as Record<string, any>;
  const Out: Record<string, unknown> = {};

  for (const Field of SpecFields) {
    const Value = Stored[Field];
    if (Value === undefined || Value === null) continue;

    if (Field === "updatedAt") {
      const Stamp = Value instanceof Date ? Value : new Date(Value);
      if (!Number.isNaN(Stamp.getTime())) Out.updatedAt = Stamp.toISOString();
      continue;
    }

    Out[Field] = Value;
  }

  return Object.keys(Out).length ? Out : null;
};

/**
 * Descriptive specs for AI prompts (C4). Every descriptive field is always
 * present; an absent one is the literal `"unknown"` so the model is told,
 * rather than left to guess. Catalog ids, provenance and timestamps are
 * omitted: they carry no technical meaning for the model. Returns `null`
 * when nothing is stored (every field unknown).
 */
export const SpecsForModelFields = [
  "generation",
  "trim",
  "engineCode",
  "displacementL",
  "cylinders",
  "powerKw",
  "fuelType",
  "transmission",
  "bodyType",
  "driveType",
  "productionMarket",
] as const;

export const specsForModel = (stored: unknown) => {
  const Specs = presentVehicleSpecs(stored);
  if (!Specs) return null;

  return Object.fromEntries(
    SpecsForModelFields.map((field) => [field, Specs[field] ?? "unknown"]),
  ) as Record<(typeof SpecsForModelFields)[number], unknown>;
};
