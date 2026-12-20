import {
  AttachmentLink,
  CreateSavedFileRequest,
  Id,
  IdParams,
  SavedFile,
  SavedFileList,
  SavedQuota,
  SavedRestoreRequest,
  SavedRevisionsAnswer,
  SavedRevisionText,
  UpdateSavedFileRequest,
} from "@ocw/contracts";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { privatePerson } from "../identity";
import type { FilesRouteCtx } from "./index";
import {
  createSavedFromAttachment,
  createSavedFromText,
  deleteSaved,
  fillSavedForTest,
  getSaved,
  listSaved,
  readSavedRevision,
  restoreSavedRevision,
  type SavedViewer,
  savedLink,
  savedMaxBytes,
  savedQuota,
  savedTextTooLarge,
  textTooLarge,
  updateSaved,
} from "./saved";
import { listSavedRevisions } from "./saved-revisions";

/**
 * The JSON body of a text write (07.25-26): 1 MiB of text escapes to at most 6 bytes a byte (`\u00XX`), so these routes
 * take up to 6 MiB and judge the text itself (`text_too_large` past `FILE_LIMITS.textEditMaxBytes`), as the sandbox's
 * people's write does.
 */
const TEXT_WRITE_BODY_LIMIT = 6 * 1024 * 1024;

/** Over the limit is 413 `text_too_large` before the schema, whether counted in characters, bytes or body size. */
export const textWriteGuards = {
  bodyLimit: TEXT_WRITE_BODY_LIMIT,
  preValidation: async (req: { body: unknown }) => {
    if (savedTextTooLarge(req.body)) throw textTooLarge();
  },
  errorHandler: (err: unknown) => {
    if ((err as { code?: string }).code === "FST_ERR_CTP_BODY_TOO_LARGE") throw textTooLarge();
    throw err;
  },
};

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

  const version = z.coerce.number().int().positive().max(2147483647);
  app.get(
    "/files/saved/:id/revisions",
    {
      ...user,
      schema: {
        tags,
        params: IdParams,
        querystring: z.strictObject({ cursor: version.optional() }),
        response: { 200: SavedRevisionsAnswer },
      },
    },
    async (req, reply) => {
      markDecided(req);
      reply.header("cache-control", "no-store");
      return core.db.withTenant(tenant(req), async (tx) => {
        const { userId } = authOf(req);
        await getSaved(tx, userId, req.params.id);
        return listSavedRevisions(tx, userId, req.params.id, req.query.cursor);
      });
    },
  );
  app.get(
    "/files/saved/:id/revisions/:version",
    {
      ...user,
      schema: { tags, params: z.strictObject({ id: Id, version }), response: { 200: SavedRevisionText } },
    },
    async (req, reply) => {
      markDecided(req);
      reply.header("cache-control", "no-store");
      return readSavedRevision(ctx, viewerOf(req), req.params.id, req.params.version);
    },
  );
  app.post(
    "/files/saved/:id/restore",
    { ...user, schema: { tags, params: IdParams, body: SavedRestoreRequest, response: { 200: SavedFile } } },
    async (req) => {
      markDecided(req);
      return restoreSavedRevision(ctx, viewerOf(req), req.params.id, req.body);
    },
  );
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

  // Save to Files (`{ attachmentId }`, the bytes copied server-side) or Edit a copy (`{ fromAttachmentId, content,
  // name, folder?, acknowledgeSecrets? }`, 07.25-26: the edited text of a readable text attachment as a new file).
  app.post(
    "/me/saved-files",
    {
      ...user,
      ...textWriteGuards,
      schema: { tags, body: CreateSavedFileRequest, response: { 200: SavedFile } },
    },
    async (req) => {
      const body = req.body;
      if ("kind" in body) await privatePerson(core, req);
      const saved =
        "attachmentId" in body
          ? await createSavedFromAttachment(ctx, viewerOf(req), { attachmentId: body.attachmentId })
          : await createSavedFromText(ctx, viewerOf(req), body);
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
      ...textWriteGuards,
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

  /**
   * TEST-ONLY (07.25-26, UI-SPEC § 11.9; registered only when the test routes flag is on: by default only when
   * NODE_ENV=test, and on the e2e stack, which turns it on; refused in production, like 07.24's question expiry): one Saved row of the caller counting
   * `bytes` against their quota, so e2e reaches "Almost full" and the refusal without uploading a gigabyte. A signed-in
   * member, their own Saved files only.
   */
  if (core.env.OCW_TEST_ROUTES === "on") {
    app.post(
      "/test/saved-files/fill",
      {
        ...user,
        schema: {
          hide: true,
          tags: ["test"],
          body: z.strictObject({ bytes: z.number().int().positive() }),
          response: { 200: SavedFile },
        },
      },
      async (req) => {
        const saved = await fillSavedForTest(ctx, viewerOf(req), req.body.bytes);
        markDecided(req);
        return saved;
      },
    );
  }
}
