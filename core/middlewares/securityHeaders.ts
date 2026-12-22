// deno-lint-ignore-file no-explicit-any
import { Context, Status } from "oak";
import { Env } from "@Core/common/env.ts";

const Methods = "GET, POST, PUT, PATCH, DELETE";
const Headers = "Authorization, Content-Type, Idempotency-Key, X-Api-Version";

const Security = {
  "Strict-Transport-Security": "max-age=31536000",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

/**
 * Security headers, and CORS for the origins named in `CORS_ORIGINS`
 * (comma-separated, empty = none). The mobile app sends no Origin, so it is
 * not affected. Sessions use bearer tokens: credentials are never allowed.
 */
export const securityHeaders = () => {
  const Origins = new Set(Env.listSync("CORS_ORIGINS").filter(Boolean));

  return async (
    ctx: Context<Record<string, any>, Record<string, any>>,
    next: () => Promise<unknown>,
  ) => {
    const Out = ctx.response.headers;
    Out.append("Vary", "Origin");

    const Origin = ctx.request.headers.get("origin");
    if (Origin && Origins.has(Origin)) {
      Out.set("Access-Control-Allow-Origin", Origin);

      if (
        ctx.request.method === "OPTIONS" &&
        ctx.request.headers.has("access-control-request-method")
      ) {
        Out.set("Access-Control-Allow-Methods", Methods);
        Out.set("Access-Control-Allow-Headers", Headers);
        Out.set("Access-Control-Max-Age", "600");
        ctx.response.status = Status.NoContent;
        return;
      }
    }

    await next();

    // Afterwards, because some routes add their own.
    for (const [name, value] of Object.entries(Security)) {
      if (!Out.has(name)) Out.set(name, value);
    }
  };
};
