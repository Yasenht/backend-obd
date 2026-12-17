// deno-lint-ignore-file no-explicit-any
/**
 * Changes that must succeed or fail as a whole
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT §18). Needs a replica set; MongoDB
 * Atlas provides one on every plan, a plain local `mongod` does not.
 */
import { Database } from "@Database";
import { FleetModel } from "@Models/fleet.ts";

const Attempts = 4;

/**
 * Runs `work` with a driver session for `Model.collection` calls. Repeated
 * when two transactions touch the same document, so `work` must not have
 * effects outside the database.
 */
export const inTransaction = async <T>(
  work: (session: any) => Promise<T>,
): Promise<T> => {
  for (let Attempt = 1;; Attempt++) {
    try {
      return await Database.transaction((transaction: any) =>
        work(transaction.getSession(FleetModel.connectionIndex))
      ) as T;
    } catch (error) {
      const Conflict = (error as any)?.hasErrorLabel?.(
        "TransientTransactionError",
      );
      if (!Conflict || Attempt >= Attempts) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.random() * 40 * Attempt)
      );
    }
  }
};
