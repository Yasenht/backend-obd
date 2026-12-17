// deno-lint-ignore-file no-explicit-any
/**
 * `read` and `acknowledgedAt` of an alert, per account
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §4.2): one driver reading an alert
 * must not hide it from the owner.
 */
import { AlertStateModel, ensureFleetIndexes } from "@Models/fleet.ts";
import { isDuplicateKeyError } from "@Helpers/health.ts";
import type { SignedIn } from "@Helpers/auth.ts";

/** Null for an anonymous caller: the state on the alert itself applies. */
export const loadAlertStates = async (
  caller: SignedIn | null,
  alerts: any[],
): Promise<Map<string, any> | null> => {
  if (!caller) return null;
  const Rows: any[] = await AlertStateModel.collection.find({
    accountId: caller.account._id,
    alertId: { $in: alerts.map((alert) => alert._id) },
  } as any).toArray();
  return new Map(Rows.map((row) => [row.alertId.toHexString(), row]));
};

export const applyAlertState = (
  alert: any,
  states: Map<string, any> | null,
) => {
  if (!states) return alert;
  const State = states.get(alert._id.toHexString());
  return {
    ...alert,
    read: !!State?.read,
    acknowledgedAt: State?.acknowledgedAt ?? null,
  };
};

/** Read never goes back, and the earliest acknowledgement stays. */
export const saveAlertState = async (
  caller: SignedIn | null,
  alert: any,
  update: { read?: boolean; acknowledgedAt?: Date | null },
): Promise<boolean> => {
  if (!caller || (!update.read && !update.acknowledgedAt)) return false;
  await ensureFleetIndexes();

  const Now = new Date();
  const Change = {
    $set: { updatedAt: Now, ...(update.read ? { read: true } : {}) },
    ...(update.acknowledgedAt
      ? { $min: { acknowledgedAt: new Date(update.acknowledgedAt) } }
      : {}),
    $setOnInsert: {
      createdAt: Now,
      ...(update.read ? {} : { read: false }),
    },
  };
  const Filter = { alertId: alert._id, accountId: caller.account._id };
  try {
    await AlertStateModel.collection.updateOne(Filter, Change as any, {
      upsert: true,
    });
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
    await AlertStateModel.collection.updateOne(Filter, Change as any);
  }
  return true;
};
