// deno-lint-ignore-file no-explicit-any
import { Context } from "oak";
import { Env } from "@Core/common/env.ts";

let Logged = false;

/**
 * TASK-004 §4: how many proxies are in front of the server, logged once per
 * start, so `TRUSTED_PROXY_HOPS` can be set before the general rate limiter
 * is switched on. Only positions are logged, never an address. The right
 * value is `length - cfIndex`. Remove once the setting is confirmed.
 */
export const proxyChainProbe = () =>
async (
  ctx: Context<Record<string, any>, Record<string, any>>,
  next: () => Promise<unknown>,
) => {
  if (!Logged) {
    const Chain = (ctx.request.headers.get("x-forwarded-for") ?? "")
      .split(",").map((part) => part.trim()).filter(Boolean);
    if (Chain.length) {
      Logged = true;
      const Cloudflare = ctx.request.headers.get("cf-connecting-ip");
      console.info(JSON.stringify({
        event: "proxy.chain",
        length: Chain.length,
        cfIndex: Cloudflare ? Chain.indexOf(Cloudflare) : null,
        trustedHops: Number(Env.getAll().TRUSTED_PROXY_HOPS ?? "1"),
      }));
    }
  }
  await next();
};
