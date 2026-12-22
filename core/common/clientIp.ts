// deno-lint-ignore-file no-explicit-any
import { Env } from "@Core/common/env.ts";

/**
 * The client's address. Behind a proxy the socket is the proxy, so the
 * address is read from `X-Forwarded-For`, counting `TRUSTED_PROXY_HOPS`
 * entries from the right: everything further left is written by the client.
 */
export const clientIp = (ctx: any): string => {
  const Request = ctx?.router?.request ?? ctx?.request;
  const Hops = Number(Env.getAll().TRUSTED_PROXY_HOPS ?? "1");
  const Chain = (Request?.headers?.get("x-forwarded-for") ?? "")
    .split(",").map((part: string) => part.trim()).filter(Boolean);

  if (Number.isInteger(Hops) && Hops > 0 && Chain.length) {
    return Chain[Math.max(0, Chain.length - Hops)];
  }
  return Request?.ip ?? "unknown";
};
