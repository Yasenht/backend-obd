// deno-lint-ignore-file no-explicit-any
/**
 * Technical facts from NHTSA vPIC (SMART_VEHICLE_PARTS_BACKEND_REQUIREMENTS.md
 * §5.5, owner decision P3).
 *
 * The server sends only the VIN, only to NHTSA, and keeps the public answer
 * 30 days under a keyed hash of the VIN. Nothing is inferred: an empty vPIC field
 * is left out. The VIN is never logged.
 */
import { VpicDecodeModel } from "@Models/parts.ts";
import { hmacHex } from "@Helpers/server-keys.ts";
import type { DataSource, ProviderStatus } from "@Helpers/parts-common.ts";

const DayMs = 24 * 60 * 60 * 1000;
const CacheMs = 30 * DayMs;
const TimeoutMs = 10_000;
const Endpoint = "https://vpic.nhtsa.dot.gov/api/vehicles/DecodeVinValues/";

/** vPIC fields that are kept, and how each one is shown. */
const Fields: Array<{
  field: string;
  group: "engine" | "battery" | "wheels";
  key: string;
  labelAr: string;
  labelEn: string;
  unit: string | null;
}> = [
  {
    field: "DisplacementL",
    group: "engine",
    key: "engine.displacement_l",
    labelAr: "سعة المحرك",
    labelEn: "Engine displacement",
    unit: "L",
  },
  {
    field: "EngineCylinders",
    group: "engine",
    key: "engine.cylinders",
    labelAr: "عدد الأسطوانات",
    labelEn: "Cylinders",
    unit: null,
  },
  {
    field: "EngineConfiguration",
    group: "engine",
    key: "engine.configuration",
    labelAr: "ترتيب الأسطوانات",
    labelEn: "Cylinder layout",
    unit: null,
  },
  {
    field: "EngineModel",
    group: "engine",
    key: "engine.model",
    labelAr: "طراز المحرك",
    labelEn: "Engine model",
    unit: null,
  },
  {
    field: "EngineKW",
    group: "engine",
    key: "engine.power_kw",
    labelAr: "قدرة المحرك",
    labelEn: "Engine power",
    unit: "kW",
  },
  {
    field: "EngineHP",
    group: "engine",
    key: "engine.power_hp",
    labelAr: "قدرة المحرك بالحصان",
    labelEn: "Engine power",
    unit: "hp",
  },
  {
    field: "FuelTypePrimary",
    group: "engine",
    key: "engine.fuel_primary",
    labelAr: "الوقود الأساسي",
    labelEn: "Primary fuel",
    unit: null,
  },
  {
    field: "FuelTypeSecondary",
    group: "engine",
    key: "engine.fuel_secondary",
    labelAr: "الوقود الثانوي",
    labelEn: "Secondary fuel",
    unit: null,
  },
  {
    field: "ValveTrainDesign",
    group: "engine",
    key: "engine.valve_train",
    labelAr: "نظام الصمامات",
    labelEn: "Valve train",
    unit: null,
  },
  {
    field: "Turbo",
    group: "engine",
    key: "engine.turbo",
    labelAr: "شاحن توربيني",
    labelEn: "Turbo",
    unit: null,
  },
  {
    field: "FuelInjectionType",
    group: "engine",
    key: "engine.fuel_injection",
    labelAr: "نوع حقن الوقود",
    labelEn: "Fuel injection",
    unit: null,
  },
  {
    field: "BatteryKWh",
    group: "battery",
    key: "battery.capacity_kwh",
    labelAr: "سعة بطارية الجر",
    labelEn: "Traction battery capacity",
    unit: "kWh",
  },
  {
    field: "BatteryV",
    group: "battery",
    key: "battery.voltage",
    labelAr: "جهد بطارية الجر",
    labelEn: "Traction battery voltage",
    unit: "V",
  },
  {
    field: "BatteryType",
    group: "battery",
    key: "battery.type",
    labelAr: "نوع بطارية الجر",
    labelEn: "Traction battery type",
    unit: null,
  },
  {
    field: "WheelSizeFront",
    group: "wheels",
    key: "wheels.size_front",
    labelAr: "مقاس العجلة الأمامية",
    labelEn: "Front wheel size",
    unit: "in",
  },
  {
    field: "WheelSizeRear",
    group: "wheels",
    key: "wheels.size_rear",
    labelAr: "مقاس العجلة الخلفية",
    labelEn: "Rear wheel size",
    unit: "in",
  },
];

const Kept = [
  ...Fields.map((item) => item.field),
  "Make",
  "Model",
  "ModelYear",
];

/** vPIC's own words for "nothing known". */
const empty = (value: unknown) =>
  typeof value !== "string" ||
  !value.trim() ||
  /^(not applicable|n\/a|null|0)$/i.test(value.trim());

export class VpicError extends Error {
  constructor(public state: "rate_limited" | "timeout" | "error") {
    super(`vpic ${state}`);
    this.name = "VpicError";
  }
}

const fetchValues = async (vin: string) => {
  let Answer: Response;
  try {
    Answer = await fetch(`${Endpoint}${vin}?format=json`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(TimeoutMs),
    });
  } catch (error) {
    throw new VpicError(
      (error as Error)?.name === "TimeoutError" ? "timeout" : "error",
    );
  }
  if (Answer.status === 429 || Answer.status === 403) {
    await Answer.body?.cancel();
    throw new VpicError("rate_limited");
  }
  const Json: any = Answer.ok ? await Answer.json().catch(() => null) : null;
  if (!Answer.ok) await Answer.body?.cancel();
  const Row = Json?.Results?.[0];
  if (!Row || typeof Row !== "object") throw new VpicError("error");

  const Values: Record<string, string> = {};
  for (const Field of Kept) {
    if (!empty(Row[Field])) {
      Values[Field] = String(Row[Field]).trim().slice(0, 120);
    }
  }
  // vPIC gives litres such as "2.998832712"; one decimal is what is printed
  // on the car. Nothing else is rounded.
  const Litres = Number(Values.DisplacementL);
  if (Values.DisplacementL && Number.isFinite(Litres)) {
    Values.DisplacementL = Litres.toFixed(1);
  }
  return Values;
};

const InFlight = new Map<string, Promise<{ values: any; retrievedAt: Date }>>();

/** The cached answer, or a new one. Identical requests share one call. */
export const decodeVin = async (vin: string) => {
  const Hash = await hmacHex("lookup", `vpic|${vin}`);
  const Cached: any = await VpicDecodeModel.collection.findOne({
    vinHash: Hash,
    expiresAt: { $gt: new Date() },
  });
  if (Cached) return { values: Cached.values, retrievedAt: Cached.retrievedAt };

  const Running = InFlight.get(Hash);
  if (Running) return await Running;

  const Work = (async () => {
    const Values = await fetchValues(vin);
    const Now = new Date();
    await VpicDecodeModel.collection.updateOne({ vinHash: Hash }, {
      $set: {
        values: Values,
        retrievedAt: Now,
        expiresAt: new Date(Now.getTime() + CacheMs),
        updatedAt: Now,
      },
      $setOnInsert: { createdAt: Now },
    }, { upsert: true });
    return { values: Values, retrievedAt: Now };
  })().finally(() => InFlight.delete(Hash));
  InFlight.set(Hash, Work);
  return await Work;
};

export const vpicSource = (retrievedAt: Date): DataSource => ({
  id: "nhtsa_vpic",
  name: "NHTSA vPIC",
  // Built from the VIN data that manufacturers report to NHTSA.
  kind: "official",
  url: "https://vpic.nhtsa.dot.gov/",
  retrievedAt: retrievedAt.toISOString(),
  cacheAllowed: true,
  cacheTtlSeconds: CacheMs / 1000,
  attribution: "Source: U.S. NHTSA vPIC",
});

/** §5.5: `TechSpecEntry` items for a stored VIN, and an honest report. */
export const vehicleSpecifications = async (vin: string | null) => {
  if (!vin) {
    return {
      specifications: [],
      provider: {
        providerId: "nhtsa_vpic",
        state: "no_results",
        message: "The vehicle has no stored VIN.",
      } as ProviderStatus,
    };
  }

  try {
    const { values, retrievedAt } = await decodeVin(vin);
    const Source = vpicSource(new Date(retrievedAt));
    const Applicability =
      [values.ModelYear, values.Make, values.Model].filter(Boolean).join(" ") ||
      null;
    const Specifications = Fields.filter((item) => values[item.field]).map((
      item,
    ) => ({
      group: item.group,
      key: item.key,
      labelAr: item.labelAr,
      labelEn: item.labelEn,
      value: values[item.field],
      unit: item.unit,
      applicability: Applicability,
      source: Source,
    }));
    return {
      specifications: Specifications,
      provider: {
        providerId: "nhtsa_vpic",
        state: Specifications.length ? "ok" : "no_results",
        message: null,
      } as ProviderStatus,
    };
  } catch (error) {
    if (!(error instanceof VpicError)) throw error;
    console.warn(JSON.stringify({ event: "vpic.failed", state: error.state }));
    return {
      specifications: [],
      provider: {
        providerId: "nhtsa_vpic",
        state: error.state,
        message: null,
      } as ProviderStatus,
    };
  }
};
