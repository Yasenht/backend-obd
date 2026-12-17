// deno-lint-ignore-file no-explicit-any
/**
 * Server-generated notifications (BACKEND_API_REQUIREMENTS.md §10, §6.12).
 * Only notifications that need server history are produced here
 * (`healthScoreDropped`, `baselineDeviation`). Each one has a stable id and a
 * stable `dedupeKey`, links to its evidence, and is rate-limited per vehicle.
 */
import { HealthNotificationModel } from "@Models/health-extended.ts";
import { isDuplicateKeyError } from "@Helpers/health.ts";

const RateWindowMs = 10 * 60 * 1000;
const MaxNonCriticalPerWindow = 5;

export interface NotificationInput {
  vehicleKey: string;
  account?: any;
  type: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  title: string;
  body: string;
  dedupeKey: string;
  link: { kind: string; ref: string } | null;
  conditionKey?: string | null;
}

/** @returns the stored notification, or null when deduplicated/limited. */
export const createNotification = async (input: NotificationInput) => {
  if (
    await HealthNotificationModel.exists({
      vehicleKey: input.vehicleKey,
      dedupeKey: input.dedupeKey,
    })
  ) return null;

  if (input.severity !== "critical") {
    const Recent = await HealthNotificationModel.countDocuments({
      vehicleKey: input.vehicleKey,
      severity: { $ne: "critical" },
      createdAt: { $gte: new Date(Date.now() - RateWindowMs) },
    });

    if (Recent >= MaxNonCriticalPerWindow) return null;
  }

  try {
    return await HealthNotificationModel.create({
      notificationId: `ntf_${crypto.randomUUID().replaceAll("-", "")}`,
      vehicleKey: input.vehicleKey,
      ...(input.account ? { account: input.account } : {}),
      type: input.type as any,
      severity: input.severity,
      title: input.title,
      body: input.body,
      read: false,
      dedupeKey: input.dedupeKey,
      origin: "backend",
      link: input.link,
      ...(input.conditionKey ? { conditionKey: input.conditionKey } : {}),
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) return null;
    throw error;
  }
};

const isoOrNull = (value: unknown) =>
  value ? new Date(value as string).toISOString() : null;

/**
 * VEHICLE_MONITORING_BACKEND_REQUIREMENTS.md §4.1 (and §6.12 of the original
 * API). Optional fields are only included when they have a value; `anomaly`
 * and `relatedConditionKeys` are returned as stored.
 */
export const presentNotification = (doc: any) => {
  const Optional: Record<string, unknown> = {
    conditionKey: doc.conditionKey,
    dtcCode: doc.dtcCode,
    system: doc.system,
    recommendation: doc.recommendation,
    sensorValue: doc.sensorValue,
    sensorUnit: doc.sensorUnit,
    odometerKm: doc.odometerKm,
    acknowledgedAt: isoOrNull(doc.acknowledgedAt),
    resolvedAt: isoOrNull(doc.resolvedAt),
    resolutionNote: doc.resolutionNote,
    anomaly: doc.anomaly,
    relatedConditionKeys: Array.isArray(doc.relatedConditionKeys) &&
        doc.relatedConditionKeys.length
      ? doc.relatedConditionKeys
      : null,
  };

  return {
    id: doc.notificationId,
    vehicleId: doc.vehicleKey,
    type: doc.type,
    severity: doc.severity,
    title: doc.title,
    body: doc.body ?? "",
    createdAt: new Date(doc.createdAt).toISOString(),
    read: !!doc.read,
    dedupeKey: doc.dedupeKey ?? doc.clientDedupeKey ?? null,
    origin: doc.origin ?? "backend",
    link: doc.link ?? null,
    ...Object.fromEntries(
      Object.entries(Optional).filter(([, value]) =>
        value !== null && value !== undefined
      ),
    ),
  };
};
