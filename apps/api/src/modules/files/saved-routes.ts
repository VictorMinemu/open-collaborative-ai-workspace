import { CreateSavedFileRequest, SavedFile, SavedFileList, SavedQuota } from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { badRequest } from "../../lib/errors";
import type { FilesRouteCtx } from "./index";
import { createSavedFromAttachment, listSaved, savedMaxBytes, savedQuota } from "./saved";

/**
 * Phase 07.25 (D-03, D-07; UI-SPEC R13, § 12): the person's own Saved files, `/me/*` routes for a signed-in member only
 * (bots and devices never reach them). Lists and the quota read only the caller's rows (owner filter + owner-only RLS),
 * so there is nothing to decide beyond being signed in to the organization (`markDecided`), like the notices. Saving
 * an attachment is decided by chat's own read rule on that attachment (`readableAttachment`, in `saved.ts`). Reads are
 * `no-store`: Saved files are private to their owner.
 */
export function registerSavedRoutes(app: App, ctx: FilesRouteCtx): void {
  const { core } = ctx;
  const tags = ["files"];
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };

  app.get(
    "/me/saved-files",
    { ...user, schema: { tags, response: { 200: SavedFileList } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return { items: await listSaved(tx, authOf(req).userId) };
      });
    },
  );

  app.get(
    "/me/saved-files/quota",
    { ...user, schema: { tags, response: { 200: SavedQuota } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return savedQuota(tx, authOf(req).userId, savedMaxBytes(ctx));
      });
    },
  );

  // Save to Files (`{ attachmentId }`). Edit a copy (`{ fromAttachmentId, content, … }`) is plan 26's branch.
  app.post(
    "/me/saved-files",
    { ...user, schema: { tags, body: CreateSavedFileRequest, response: { 200: SavedFile } } },
    async (req) => {
      const body = req.body;
      if (!("attachmentId" in body))
        throw badRequest("Saving edited text isn't available yet", "not_supported");
      const { organizationId, userId, sessionId, clientKind } = authOf(req);
      const saved = await createSavedFromAttachment(
        ctx,
        { organizationId, userId, sessionId, clientKind },
        { attachmentId: body.attachmentId },
      );
      markDecided(req);
      return saved;
    },
  );
}
