import { CardFile, CardFileRef, CardListAnswer, CardRoot, CardTextAnswer, IdParams } from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type { CardFileProvider, CardReader } from "../../lib/file-card";
import type { FileCardResolver } from "../../lib/file-refs";
import { type AutomationScheduled, automationFiles } from "../automation";
import { type ConversationAccess, ownPersonalAgent } from "../chat";
import { connectorFiles } from "../connectors";
import { createPermissionService } from "../organization";
import { skillCardFiles } from "../skills";
import type { FilesRouteCtx } from "./index";
import { fileNotFound } from "./saved";
import { parseReference, viewerQuery } from "./viewer-source";

/** These records have no byte reader, upload, copy, HTML token, attachment or write path. */
export function createCardResolver(
  core: Core,
  scheduled: AutomationScheduled,
  access: ConversationAccess,
): FileCardResolver {
  const perms = createPermissionService(core);
  const providers: Record<CardRoot, CardFileProvider> = {
    automation: automationFiles(scheduled, access),
    connector: connectorFiles,
    "skill-card": skillCardFiles,
  };
  async function read<T>(
    req: FastifyRequest,
    agentId: string,
    root: CardRoot,
    load: (provider: CardFileProvider, reader: CardReader) => Promise<T | null>,
  ): Promise<T> {
    const userId = authOf(req).userId;
    return core.db.withTenant(tenant(req), async (tx) => {
      try {
        await ownPersonalAgent(req, tx, perms, agentId);
        if (
          (root === "connector" && !(await perms.can(req, tx, "connector.connect"))) ||
          (root === "skill-card" && !(await perms.can(req, tx, "skill.use")))
        )
          throw fileNotFound();
        const answer = await load(providers[root], { req, agentId, userId, tx, perms });
        if (!answer) throw fileNotFound();
        return answer;
      } catch (err) {
        if (
          err instanceof HttpError &&
          (err.statusCode === 404 || err.statusCode === 403 || err.code === "agent_not_personal")
        )
          throw fileNotFound();
        throw err;
      }
    });
  }
  return {
    list: (req, agentId, root) =>
      read(req, agentId, root, (provider, reader) => provider.describeForFiles(reader)),
    card: (req, ref) =>
      read(req, ref.agentId, ref.root, (provider, reader) => provider.cardOf(reader, ref.id)),
    text: (req, ref) =>
      read(req, ref.agentId, ref.root, (provider, reader) => provider.textOf(reader, ref.id)),
  };
}

export function registerCardRoutes(app: App, ctx: FilesRouteCtx) {
  const user = { config: { authz: "user" as const }, onRequest: ctx.core.identity.requireUser };
  const tags = ["files"];
  const cards = () => {
    if (!ctx.fileRefs?.cards) throw fileNotFound();
    return ctx.fileRefs.cards;
  };
  app.get(
    "/agents/:id/files/cards",
    {
      ...user,
      schema: {
        tags,
        params: IdParams,
        querystring: z.strictObject({ root: CardRoot }),
        response: { 200: CardListAnswer },
      },
    },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return { entries: await cards().list(req, req.params.id, req.query.root) };
    },
  );
  app.get(
    "/files/card",
    { ...user, schema: { tags, querystring: viewerQuery, response: { 200: CardFile } } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return cards().card(req, parseReference(req.query.ref, CardFileRef));
    },
  );
  app.get(
    "/files/card/text",
    { ...user, schema: { tags, querystring: viewerQuery, response: { 200: CardTextAnswer } } },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      return { text: await cards().text(req, parseReference(req.query.ref, CardFileRef)) };
    },
  );
}
