import { type SearchMeaningState, SearchReindexResponse, SearchSettingsView } from "@ocw/contracts";
import { z } from "zod";
import { type App, authOf, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import { createPermissionService } from "../organization";
import type { SearchRouteDeps } from "./index";
import { indexProgress, startReindex } from "./reindex";

export function registerSearchSettingsRoutes(
  app: App,
  { core, preHandler, embeddings, reranker }: SearchRouteDeps,
): void {
  const manage = {
    config: { authz: "user" as const },
    preHandler: [...preHandler, createPermissionService(core).requirePermission("provider.manage")],
  };
  // Inference is one operator service for this process. Cache only its last known model ids for outage status.
  let lastModel: string | undefined;
  let lastReranker: string | undefined;
  let since: string | undefined;
  app.get(
    "/search/settings",
    { ...manage, schema: { tags: ["search"], response: { 200: SearchSettingsView } } },
    async (req) => {
      const [model, rerank] = await Promise.all([embeddings?.modelInfo(), reranker?.modelInfo?.()]);
      const state: SearchMeaningState = !embeddings ? "not_set_up" : model ? "working" : "unreachable";
      const checkedAt = new Date().toISOString();
      if (model) lastModel = model;
      if (rerank) lastReranker = rerank;
      since = state === "unreachable" ? (since ?? checkedAt) : undefined;
      const progress = await core.db.withTenant(tenant(req), (tx) =>
        indexProgress(tx, authOf(req).organizationId, lastModel ?? "", state),
      );
      return SearchSettingsView.parse({
        meaning: { state, checkedAt, since, embeddingsModel: lastModel, rerankerModel: lastReranker },
        ...progress,
        rateLimitPerMinute: core.env.OCW_SEARCH_RATE_LIMIT_PER_MINUTE,
      });
    },
  );
  app.post(
    "/search/reindex",
    {
      ...manage,
      schema: {
        tags: ["search"],
        body: z.strictObject({}).optional(),
        response: { 202: SearchReindexResponse },
      },
    },
    async (req, reply) => {
      if (!embeddings) throw new HttpError(422, "not_set_up", "Set up meaning search first.");
      const model = await embeddings.modelInfo();
      if (!model) throw new HttpError(503, "unreachable", "The meaning search service is unavailable.");
      await core.db.withTenant(tenant(req), (tx) => startReindex(tx, core, authOf(req), model));
      return reply.code(202).send({ started: true });
    },
  );
}
