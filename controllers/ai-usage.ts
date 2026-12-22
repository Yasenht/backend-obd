/**
 * The signed-in person's AI use today (TASK-008): analyses, assistant and
 * fleet assistant messages, each with its limit, what is left and when it
 * renews (00:00 UTC). Reading it counts nothing, calls no model and stores
 * nothing. The server-wide ceiling is never returned, only `available`.
 */
import {
  BaseController,
  Controller,
  Get,
  type IRoute,
} from "@Core/common/mod.ts";
import { callerOf, guard } from "@Helpers/access-guard.ts";
import { answer, ok } from "@Helpers/envelope.ts";
import { enforceTraffic } from "@Helpers/rate-limits.ts";
import { aiUsage } from "@Helpers/ai-limits.ts";

@Controller("/ai/", { name: "aiUsage", middlewares: [guard()] })
export default class AiUsageController extends BaseController {
  /** `GET /api/ai/usage`: limits come from the settings, not the app. */
  @Get("/usage")
  public usage(_route: IRoute) {
    return answer(async (ctx) => {
      const { account } = callerOf(ctx)!;
      await enforceTraffic("read", String(account._id));
      // `ok()` sends `Cache-Control: no-store`.
      return ok(await aiUsage(account._id));
    });
  }
}
