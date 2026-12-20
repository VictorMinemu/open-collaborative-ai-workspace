import {
  AiChatDetail,
  AiChatList,
  AiChatListQuery,
  AiChatSnapshot,
  AiChatSummary,
  AiPostedMessageResponse,
  CreateAiChatRequest,
  IdParams,
  IsoDateTime,
  MarkAiChatReadRequest,
  MessagePage,
  PageQueryFields,
  SendAiMessageRequest,
  SendAiMessageResponse,
  UpdateAiChatRequest,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import type { App, Core } from "../../core";
import { chatgptPlanSeedEnabled } from "../model-gateway";
import type { AiChatService } from "./service";

export function aiSendLimit(app: App, core: Core) {
  return app.rateLimit({
    max: core.env.OCW_AI_SEND_RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `ai-send:${req.auth?.userId ?? req.ip}`,
  });
}

/** Drafts per member per minute (05-12): one per "New chat" that gets a file; generous for many tabs. */
const DRAFTS_PER_MINUTE = 30;

/**
 * AI chat routes (owner only: every route resolves the chat through the readable set with `ai_chat` and decides
 * `ai_chat.use`; anyone else, admins included, gets 404). Sends share one per-user rate limit. The session is checked
 * on request (`onRequest`, before the body is parsed or validated), so an anonymous caller always gets 401 (05-15).
 */
export function registerAiChatRoutes(app: App, core: Core, service: AiChatService) {
  const tags = ["ai-chat"];
  const sendLimit = aiSendLimit(app, core);

  app.post(
    "/ai-chats",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      preHandler: sendLimit,
      schema: { tags, body: CreateAiChatRequest, response: { 201: SendAiMessageResponse } },
    },
    async (req, reply) => reply.status(201).send(await service.createChat(req, req.body)),
  );

  // An empty chat to upload files into before the first message (05-12); listed from its first message on.
  const draftLimit = app.rateLimit({
    max: DRAFTS_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `ai-draft:${req.auth?.userId ?? req.ip}`,
  });
  app.post(
    "/ai-chats/drafts",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      preHandler: draftLimit,
      schema: { tags, response: { 201: AiChatSummary } },
    },
    async (req, reply) => reply.status(201).send(await service.createDraft(req)),
  );

  app.post(
    "/ai-chats/:id/messages",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      preHandler: sendLimit,
      schema: {
        tags,
        params: IdParams,
        body: SendAiMessageRequest,
        // 201: an answer started for this message; 202 (shared chats, 06-06): posted, queued or skipped.
        response: { 201: SendAiMessageResponse, 202: AiPostedMessageResponse },
      },
    },
    async (req, reply) => {
      const out = await service.sendMessage(req, req.params.id, req.body);
      return reply.status(out.status).send(out.body);
    },
  );

  app.get(
    "/ai-chats",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: { tags, querystring: AiChatListQuery, response: { 200: AiChatList } },
    },
    async (req) => service.list(req, req.query),
  );

  app.patch(
    "/ai-chats/:id",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: { tags, params: IdParams, body: UpdateAiChatRequest, response: { 200: AiChatDetail } },
    },
    async (req) => service.update(req, req.params.id, req.body),
  );

  // TEST-ONLY (05-10 e2e, P-12): only where the ChatGPT test seed exists (never in production).
  if (chatgptPlanSeedEnabled(core)) {
    app.post(
      "/test/ai/chats/:id/activity",
      {
        config: { authz: "user" },
        onRequest: core.identity.requireUser,
        schema: {
          hide: true,
          tags: ["test"],
          params: IdParams,
          body: z.object({ lastActivityAt: IsoDateTime }),
        },
      },
      async (req, reply) => {
        await service.setActivityForTest(req, req.params.id, req.body.lastActivityAt);
        return reply.status(204).send();
      },
    );
  }

  app.get(
    "/ai-chats/:id",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: { tags, params: IdParams, response: { 200: AiChatSnapshot } },
    },
    async (req) => service.snapshot(req, req.params.id),
  );

  // 06-08 (P-09): the caller read the chat up to `seq`; a unit or organization grantee joins on their first read.
  app.post(
    "/ai-chats/:id/read",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: { tags, params: IdParams, body: MarkAiChatReadRequest },
    },
    async (req, reply) => {
      await service.markRead(req, req.params.id, req.body.seq);
      return reply.status(204).send();
    },
  );

  app.get(
    "/ai-chats/:id/messages",
    {
      config: { authz: "user" },
      onRequest: core.identity.requireUser,
      schema: {
        tags,
        params: IdParams,
        querystring: PageQueryFields.pick({ before: true, limit: true }),
        response: { 200: MessagePage },
      },
    },
    async (req) => service.page(req, req.params.id, req.query),
  );
  return sendLimit;
}
