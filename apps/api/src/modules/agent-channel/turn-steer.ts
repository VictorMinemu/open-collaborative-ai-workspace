import {
  AgentChannelEventTypes,
  AgentChannelTurnSteerReport,
  BOT_STEER_REFUSAL_TEXT,
  BotSteerRefusal,
  cellTopic,
  Id,
  IdParams,
} from "@ocw/contracts";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { botChatKey, markSteering, settleSteer } from "../chat";
import { cellOf } from "./auth";
import { auditUnknownTurn, cellAuditBase } from "./claim";

const refusal = z.object({ code: BotSteerRefusal, sentence: z.string() });
const steering = z.object({ state: z.literal("steering") });

export function registerTurnSteerUserRoute(app: App, core: Core) {
  app.post(
    "/api/v1/conversations/:id/bot-queue/:messageId/steer",
    {
      config: { authz: "user" as const },
      preHandler: core.identity.requireUser,
      schema: {
        tags: ["chat"],
        params: IdParams.extend({ messageId: Id }),
        response: { 202: steering, 409: refusal },
      },
    },
    async (req, reply) => {
      const userId = authOf(req).userId;
      const code = await core.db.withTenant(tenant(req), async (tx) => {
        const p = await botChatKey(tx, core, req.params.id, userId, true, req);
        const event = await markSteering(tx, core, p, req.params.messageId);
        if (typeof event === "string") return event;
        await core.realtime.appendEvent(
          tx,
          cellTopic(p.organizationId),
          AgentChannelEventTypes.turnSteer,
          event,
          { actorUserId: userId },
        );
        await core.audit.record(tx, {
          action: "agent.turn.steer",
          actorKind: "user",
          actorId: userId,
          userId,
          agentId: p.agentId,
          sessionId: authOf(req).sessionId,
          resourceType: "agent_turn",
          resourceId: event.eventId,
          result: "success",
          metadata: {
            conversationId: p.conversationId,
            messageId: event.messageId,
            intoEventId: event.eventId,
          },
        });
        return null;
      });
      if (code) return reply.code(409).send({ code, sentence: BOT_STEER_REFUSAL_TEXT[code] });
      return reply.code(202).send({ state: "steering" });
    },
  );
}

export function registerTurnSteerRoutes(app: App, core: Core) {
  app.post(
    "/turns/:eventId/steers/:steerEventId",
    {
      config: { authz: "cell" as const },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] }],
        params: z.object({ eventId: Id, steerEventId: Id }),
        body: AgentChannelTurnSteerReport,
      },
    },
    async (req, reply) => {
      const cell = cellOf(req);
      await core.db.withTenant({ organizationId: cell.organizationId, userId: null }, async (tx) => {
        const { eventId, steerEventId } = req.params;
        const found = await settleSteer(
          tx,
          core,
          cell.organizationId,
          eventId,
          steerEventId,
          req.body.outcome,
          cellAuditBase(cell),
        );
        if (!found)
          await auditUnknownTurn(tx, core, {
            cell,
            tool: "turn.steer",
            reason: "unknown_turn",
            metadata: { eventId, steerEventId },
          });
      });
      return reply.code(204).send();
    },
  );
}
