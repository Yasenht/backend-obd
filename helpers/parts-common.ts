// deno-lint-ignore-file no-explicit-any
/**
 * Shared rules of the parts API (SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md
 * §3, §4): numbers, sources, validation and the `VehiclePart` shape.
 *
 * No free source gives fitment, so no part carries a compatibility claim:
 * `fitments` stays empty and every part says where it comes from.
 */
import { ObjectId } from "mongo";
import { problem } from "@Helpers/envelope.ts";
import { type PartNumberKind, PartNumberKinds } from "@Models/parts.ts";

/** §5.2: what the app removes before comparing numbers. */
export const normalizePartNumber = (value: string) =>
  value.replace(/[\s\-./_]/g, "").toUpperCase();

/** GTIN-8, -12, -13 or -14 with a correct check digit. */
export const isValidGtin = (value: string) => {
  if (!/^(\d{8}|\d{12,14})$/.test(value)) return false;
  const Digits = [...value].map(Number);
  const Check = Digits.pop()!;
  const Sum = Digits.reverse().reduce(
    (sum, digit, index) => sum + digit * (index % 2 === 0 ? 3 : 1),
    0,
  );
  return (10 - Sum % 10) % 10 === Check;
};

/** §5.1 and §10 rule 1: a refused field always names itself. */
export const invalid = (field: string) =>
  problem(422, "VALIDATION_ERROR", { field });

export const CategoryPattern = /^[a-z][a-z0-9_]{1,59}$/;
export const VinPattern = /^[A-HJ-NPR-Z0-9]{17}$/;
export const CurrencyPattern = /^[A-Z]{3}$/;

/** A part number `{ value, kind }` from a body, or null when absent. */
export const readPartNumber = (raw: unknown, field: string) => {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw invalid(field);
  const { value, kind } = raw as Record<string, unknown>;
  if (typeof value !== "string") throw invalid(`${field}.value`);
  const Key = normalizePartNumber(value);
  if (Key.length < 2 || Key.length > 40) throw invalid(`${field}.value`);
  if (!PartNumberKinds.includes(kind as PartNumberKind)) {
    throw invalid(`${field}.kind`);
  }
  if (kind === "gtin" && !isValidGtin(Key)) {
    throw problem(422, "INVALID_GTIN", { field: `${field}.value` });
  }
  return { value: value.trim(), kind: kind as PartNumberKind, key: Key };
};

/** `vehicle:<id>` or the bare id; anything else is not a vehicle. */
export const vehicleObjectId = (raw: unknown): ObjectId | null => {
  const Text = typeof raw === "string"
    ? decodeURIComponent(raw).replace(/^vehicle:/, "")
    : "";
  return /^[a-f0-9]{24}$/i.test(Text) ? new ObjectId(Text) : null;
};

export const vehicleRef = (id: ObjectId) => `vehicle:${id.toHexString()}`;

/* Sources (§4.1) ----------------------------------------------------------- */

export type SourceKind =
  | "official"
  | "licensed"
  | "aftermarket"
  | "retailer"
  | "user"
  | "ai"
  | "unverified";

export interface DataSource {
  id: string;
  name: string;
  kind: SourceKind;
  url?: string;
  retrievedAt: string;
  cacheAllowed: boolean;
  cacheTtlSeconds: number;
  attribution: string | null;
}

/** Entered by people of this account or fleet: never proof of fitment. */
export const userSource = (
  id: "fleet_inventory" | "maintenance_history",
  at: Date,
): DataSource => ({
  id,
  name: id === "fleet_inventory" ? "Fleet parts stock" : "Maintenance history",
  kind: "user",
  retrievedAt: at.toISOString(),
  cacheAllowed: true,
  cacheTtlSeconds: 3600,
  attribution: null,
});

/* Providers (§4.6) --------------------------------------------------------- */

export type ProviderState =
  | "ok"
  | "no_results"
  | "not_configured"
  | "rate_limited"
  | "timeout"
  | "error";

export interface ProviderStatus {
  providerId: string;
  state: ProviderState;
  message: string | null;
}

/** Owner decision of 2026-12-19: free sources only (P2). */
export const LicensedCatalog: ProviderStatus = {
  providerId: "licensed_catalog",
  state: "not_configured",
  message:
    "No licensed parts catalog is connected. Free sources give no verified fitment or fluid specifications.",
};

/* Parts (§4.2) ------------------------------------------------------------- */

export interface VehiclePart {
  id: string;
  category: string;
  nameEn: string;
  nameAr: string;
  brand: string | null;
  numbers: Array<{ value: string; kind: string; brand?: string }>;
  supersededNumbers: [];
  description: string | null;
  specs: [];
  dimensions: [];
  position: null;
  quantity: number | null;
  imageUrl: null;
  prices: Array<
    { amount: number; currency: string; source: DataSource; observedAt: string }
  >;
  fitments: [];
  sources: DataSource[];
  updatedAt: string;
}

/** A stock item as a part. Its vehicle list is a person's note, not fitment. */
export const partFromItem = (item: any, now = new Date()): VehiclePart => {
  const Source = userSource("fleet_inventory", now);
  const Updated = new Date(item.updatedAt ?? item.createdAt ?? now);
  return {
    id: `inventory:${item._id.toHexString()}`,
    category: item.category ?? "other",
    nameEn: item.productName,
    nameAr: item.productName,
    brand: item.brand ?? null,
    numbers: item.partNumber
      ? [{
        value: item.partNumber.value,
        kind: item.partNumber.kind,
        ...(item.brand ? { brand: item.brand } : {}),
      }]
      : [],
    supersededNumbers: [],
    description: null,
    specs: [],
    dimensions: [],
    position: null,
    quantity: null,
    imageUrl: null,
    prices: typeof item.purchasePrice === "number" && item.currency
      ? [{
        amount: item.purchasePrice,
        currency: item.currency,
        source: Source,
        observedAt: Updated.toISOString(),
      }]
      : [],
    fitments: [],
    sources: [Source],
    updatedAt: Updated.toISOString(),
  };
};

/**
 * One line of `partsReplaced` in a maintenance record. It is free text: no
 * category or number is guessed from it.
 */
export const partFromHistory = (
  vehicleId: ObjectId,
  record: any,
  index: number,
  now = new Date(),
): VehiclePart => {
  const Text = String(record.partsReplaced[index]).trim();
  const Done = new Date(record.performedAt);
  return {
    id: historyPartId(vehicleId, record.recordId, index),
    category: "other",
    nameEn: Text,
    nameAr: Text,
    brand: null,
    numbers: [],
    supersededNumbers: [],
    description: null,
    specs: [],
    dimensions: [],
    position: null,
    quantity: null,
    imageUrl: null,
    prices: [],
    fitments: [],
    sources: [userSource("maintenance_history", now)],
    updatedAt: Done.toISOString(),
  };
};

const base64Url = (text: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(text)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

const fromBase64Url = (text: string) => {
  const Binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return new TextDecoder().decode(
    Uint8Array.from(Binary, (char) => char.charCodeAt(0)),
  );
};

/** `history:<vehicle>.<line>.<record id, base64url>`: no `/` or `:` inside. */
export const historyPartId = (
  vehicleId: ObjectId,
  recordId: string,
  index: number,
) => `history:${vehicleId.toHexString()}.${index}.${base64Url(recordId)}`;

export type PartRef =
  | { type: "inventory"; itemId: ObjectId }
  | { type: "history"; vehicleId: ObjectId; recordId: string; index: number };

export const parsePartId = (raw: string): PartRef | null => {
  const Inventory = /^inventory:([a-f0-9]{24})$/.exec(raw);
  if (Inventory) {
    return { type: "inventory", itemId: new ObjectId(Inventory[1]) };
  }

  const History = /^history:([a-f0-9]{24})\.(\d{1,3})\.([\w-]{1,200})$/.exec(
    raw,
  );
  if (!History) return null;
  try {
    return {
      type: "history",
      vehicleId: new ObjectId(History[1]),
      index: Number(History[2]),
      recordId: fromBase64Url(History[3]),
    };
  } catch {
    return null;
  }
};

/** A position in a combined list, as an opaque text. */
export const encodeCursor = (offset: number) => base64Url(`o:${offset}`);

export const decodeCursor = (raw: unknown) => {
  if (raw === undefined || raw === null || raw === "") return 0;
  try {
    const Match = /^o:(\d{1,6})$/.exec(fromBase64Url(String(raw)));
    if (Match) return Number(Match[1]);
  } catch {
    // A broken cursor is refused below.
  }
  throw invalid("cursor");
};
