import { Mongo, MongoTransaction } from "mongo";
import { Env, EnvType } from "@Core/common/env.ts";
import { Store } from "@Core/common/store.ts";

/**
 * Every index is created by a "connect" callback that removes itself. The
 * library removes it from the list it is walking through, so the next callback
 * was skipped and about half of the indexes were never created. A new list
 * leaves the walk intact.
 */
// deno-lint-ignore no-explicit-any
const Hooks = Mongo as any;
Hooks.removePost = (event: "connect" | "disconnect", callback: unknown) => {
  const List = event === "connect"
    ? "postConnectEvents"
    : "postDisconnectEvents";
  Hooks[List] = Hooks[List].filter((item: unknown) => item !== callback);
  return Mongo;
};

export class Database {
  /**
   * The database connection driver
   */
  static connection = Mongo;

  /**
   * Is database connected?
   * @returns
   */
  static isConnected() {
    return !!this.connection?.isConnected();
  }

  /**
   * This method is called when attempted to connect to the database
   */
  static async connect() {
    // You can modify this function to connect to a different database...

    // Resolve Connection String
    const ConnectionString =
      (await Env.get("DATABASE_CONNECTION_STRING", true)) ||
      "mongodb://localhost:27017/epic-api";

    // Assign the database connection object
    await this.connection.connect(ConnectionString);

    // Setup Caching
    const CacheKeyNamespace = Env.getType();

    this.connection.setCachingMethods({
      provider: Store.type,
      setter: (key, value, ttl) =>
        Store.set(
          `${CacheKeyNamespace}:${key}`,
          value,
          typeof ttl === "number" ? { expiresInMs: ttl * 1000 } : {},
        ),
      getter: (key) => Store.get(`${CacheKeyNamespace}:${key}`),
      deleter: (key) => Store.del(`${CacheKeyNamespace}:${key}`),
    });

    if (!Env.is(EnvType.PRODUCTION)) {
      // Enable mongoose logs in development
      this.connection.enableLogs = true;

      // Parse Connection String
      const ParsedConnectionString = new URL(ConnectionString);

      // Log database host
      console.info(
        "Database Host Connected:",
        ParsedConnectionString.hostname + ParsedConnectionString.pathname,
      );
    }
  }

  /**
   * Disconnect the database
   */
  static async disconnect() {
    // You can modify this function to connect to a different database...

    // Disconnect the database
    await this.connection.disconnect();
  }

  /**
   * Helper method to execute database transactions
   * @param callback Execute your queries in this callback
   * @param session Optionally pass an external (parent) session
   * @returns
   */
  static transaction = MongoTransaction.transaction;
}
