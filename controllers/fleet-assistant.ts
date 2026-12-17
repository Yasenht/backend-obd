/**
 * FL22: the assistant about a whole fleet
 * (AUTHENTICATION_AND_FLEET_MANAGEMENT_BACKEND_REQUIREMENTS.md §16).
 *
 * The contract is A1–A14 of the vehicle assistant with another scope, so the
 * same handlers answer. The guard has checked the membership and both
 * permissions; `authorizeVehicle` then returns `fleet:<id>` as the scope, and
 * the runner builds the facts from the vehicles the caller reaches at that
 * moment.
 */
import {
  BaseController,
  Controller,
  Delete,
  Get,
  type IRoute,
  Patch,
  Post,
} from "@Core/common/mod.ts";

import { ensureAssistantIndexes } from "@Models/assistant.ts";
import {
  IdempotencyIndexes,
  IdempotencyRecordModel,
} from "@Models/health-extended.ts";
import { guard } from "@Helpers/access-guard.ts";
import HealthAssistantController from "./health-assistant.ts";

const Base = "/:fleetId/assistant";
const Shared = HealthAssistantController.prototype;

@Controller("/fleets/", {
  name: "fleetAssistant",
  middlewares: [
    async (_ctx: unknown, next: () => Promise<unknown>) => {
      await ensureAssistantIndexes([[
        IdempotencyRecordModel,
        IdempotencyIndexes,
      ]]);
      await next();
    },
    guard(),
  ],
})
export default class FleetAssistantController extends BaseController {
  @Post(`${Base}/conversations`)
  public createConversation(route: IRoute) {
    return Shared.createConversation(route);
  }

  @Get(`${Base}/conversations`)
  public listConversations(route: IRoute) {
    return Shared.listConversations(route);
  }

  @Get(`${Base}/conversations/:conversationId`)
  public getConversation(route: IRoute) {
    return Shared.getConversation(route);
  }

  @Patch(`${Base}/conversations/:conversationId`)
  public renameConversation(route: IRoute) {
    return Shared.renameConversation(route);
  }

  @Delete(`${Base}/conversations/:conversationId`)
  public deleteConversation(route: IRoute) {
    return Shared.deleteConversation(route);
  }

  @Get(`${Base}/conversations/:conversationId/messages`)
  public listMessages(route: IRoute) {
    return Shared.listMessages(route);
  }

  @Post(`${Base}/conversations/:conversationId/messages`)
  public sendMessage(route: IRoute) {
    return Shared.sendMessage(route);
  }

  @Post(`${Base}/conversations/:conversationId/messages/stream`)
  public streamMessage(route: IRoute) {
    return Shared.streamMessage(route);
  }

  @Post(`${Base}/messages/:messageId/regenerate`)
  public regenerate(route: IRoute) {
    return Shared.regenerate(route);
  }

  @Post(`${Base}/messages/:messageId/regenerate/stream`)
  public regenerateStream(route: IRoute) {
    return Shared.regenerateStream(route);
  }

  @Post(`${Base}/messages/:messageId/feedback`)
  public feedback(route: IRoute) {
    return Shared.feedback(route);
  }

  @Get(`${Base}/suggestions`)
  public suggestions(route: IRoute) {
    return Shared.suggestions(route);
  }

  @Get(`${Base}/requests/:requestId`)
  public requestStatus(route: IRoute) {
    return Shared.requestStatus(route);
  }

  @Post(`${Base}/requests/:requestId/cancel`)
  public cancelRequest(route: IRoute) {
    return Shared.cancelRequest(route);
  }
}
