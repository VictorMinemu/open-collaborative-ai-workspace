import {
  AttachmentLink,
  CreateSavedFileRequest,
  IdParams,
  SavedFile,
  SavedFileList,
  SavedQuota,
  UpdateSavedFileRequest,
} from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { badRequest } from "../../lib/errors";
import type { FilesRouteCtx } from "./index";
import {
  createSavedFromAttachment,
  deleteSaved,
  getSaved,
  listSaved,
  type SavedViewer,
  savedLink,
  savedMaxBytes,
  savedQuota,
  updateSaved,
} from "./saved";

/**
 * Phase 07.25 (D-03, D-07; UI-SPEC R13, § 12): the person's own Saved files, `/me/*` routes for a signed-in member only
 * (bots and devices never reach them). Lists and the quota read only the caller's rows (owner filter + owner-only RLS),
 * so there is nothing to decide beyond being signed in to the organization (`markDecided`), like the notices. Saving
 * an attachment is decided by chat's own read rule on that attachment (`readableAttachment`, in `saved.ts`). Reads are
 * `no-store`: Saved files are private to their owner.
 *
 * 07.25-26 (D-07, D-37, D-38, D-47; UI-SPEC R13, § 4.5): one file is opened, fetched (a presigned link, the attachment
 * link's shape), renamed, moved and deleted by its owner only: anyone else's id, another organization's and an unknown
 * one all answer 404 `file_not_found`. Owner reads and links are not audited (D-37); changes are (`saved.ts`).
 */
export function registerSavedRoutes(app: App, ctx: FilesRouteCtx): void {
  const { core } = ctx;
  const tags = ["files"];
  const user = { config: { authz: "user" as const }, onRequest: core.identity.requireUser };
  const viewerOf = (req: Parameters<typeof authOf>[0]): SavedViewer => {
    const { organizationId, userId, sessionId, clientKind } = authOf(req);
    return { organizationId, userId, sessionId, clientKind };
  };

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

  app.get(
    "/me/saved-files/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: SavedFile } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return getSaved(tx, authOf(req).userId, req.params.id);
      });
    },
  );

  app.get(
    "/me/saved-files/:id/link",
    { ...user, schema: { tags, params: IdParams, response: { 200: AttachmentLink } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        markDecided(req);
        return savedLink(ctx, tx, authOf(req).userId, req.params.id);
      });
    },
  );

  app.patch(
    "/me/saved-files/:id",
    {
      ...user,
      schema: { tags, params: IdParams, body: UpdateSavedFileRequest, response: { 200: SavedFile } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const saved = await updateSaved(ctx, viewerOf(req), req.params.id, req.body);
      markDecided(req);
      return saved;
    },
  );

  app.delete("/me/saved-files/:id", { ...user, schema: { tags, params: IdParams } }, async (req, reply) => {
    await deleteSaved(ctx, viewerOf(req), req.params.id);
    markDecided(req);
    return reply.code(204).send();
  });
}
