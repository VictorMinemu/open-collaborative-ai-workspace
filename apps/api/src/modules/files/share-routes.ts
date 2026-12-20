import { randomUUID } from "node:crypto";
import {
  FileShareAccess,
  FileShareAccessRequest,
  FileShareChoices,
  FileShareConfirm,
  FileShareRequest,
  FileShareReview,
  FileShareRevoke,
  FileShareSource,
  FileShareSourceRequest,
  IdParams,
  Ok,
  SharedFile,
  SharedFileEdit,
  SharedFileList,
  SharedFilePage,
  SharedFileVersion,
  ShareFolderContents,
  ShareFolders,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type App, tenant } from "../../core";
import { auditedChange, reviewEvent, reviewRateLimit } from "../../lib/delegation-boundary";
import { privatePerson } from "../identity";
import { createPermissionService, userResource } from "../organization";
import type { FilesRouteCtx } from "./index";
import { textWriteGuards } from "./saved-routes";
import { shareChoices } from "./share-audience";
import { confirmShare, previewShare } from "./share-grants";
import { fileAccess, reduceShare } from "./share-revoke";
import { decideShareSource } from "./share-sources";
import { editShared } from "./shared-edit";
import { shareFolderContents, shareFolders } from "./shared-folders";
import { listShared, sharedDetail } from "./shared-list";

export function registerShareRoutes(app: App, ctx: FilesRouteCtx) {
  const { core } = ctx,
    tags = ["files"];
  const perms = createPermissionService(core);
  const user = {
    config: { authz: "user" as const },
    onRequest: [
      async (_: FastifyRequest, reply: FastifyReply) => {
        reply.header("Cache-Control", "private, no-store");
      },
      core.identity.requireUser,
    ],
  };
  async function read<T>(req: FastifyRequest, fn: (tx: Tx) => Promise<T>) {
    const { userId } = await privatePerson(core, req);
    return core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
      return fn(tx);
    });
  }
  const preview = reviewRateLimit(app, "preview"),
    apply = reviewRateLimit(app, "confirm");
  async function write<T>(
    req: FastifyRequest,
    action: "file_share.preview" | "file_share.confirm" | "file_share.revoke",
    id: string,
    fn: (tx: Tx) => Promise<T>,
  ) {
    const { userId } = await privatePerson(core, req);
    if (action !== "file_share.revoke") await (action === "file_share.confirm" ? apply : preview)(req);
    const event = reviewEvent(action, { resourceId: id, requesterId: userId });
    return auditedChange(core, tenant(req), event, async (tx) => {
      if (action !== "file_share.revoke")
        await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
      const result = await fn(tx);
      if (action === "file_share.revoke") markDecided(req);
      await core.audit.record(tx, event);
      return result;
    });
  }
  app.patch(
    "/files/shared/:id",
    {
      ...user,
      ...textWriteGuards,
      schema: { tags, params: IdParams, body: SharedFileEdit, response: { 200: SharedFile } },
    },
    async (req) => {
      await privatePerson(core, req);
      const result = await editShared(ctx, tenant(req), req.params.id, req.body);
      markDecided(req);
      return result;
    },
  );
  app.get(
    "/files/shared",
    { ...user, schema: { tags, querystring: SharedFilePage, response: { 200: SharedFileList } } },
    async (req) => read(req, (tx) => listShared(ctx, tx, req.query)),
  );
  app.get(
    "/files/shared/:id",
    {
      ...user,
      schema: { tags, params: IdParams, querystring: SharedFileVersion, response: { 200: SharedFile } },
    },
    async (req) =>
      read(req, async (tx) => {
        const item = await sharedDetail(ctx, tx, { root: "shared", itemId: req.params.id, ...req.query });
        await core.audit.record(
          tx,
          reviewEvent("file_share.read", { resourceId: req.params.id, revision: item.file.ref.version }),
        );
        return item.file;
      }),
  );
  app.get(
    "/files/shares/choices",
    { ...user, schema: { tags, response: { 200: FileShareChoices } } },
    async (req) => read(req, (tx) => shareChoices(ctx, tx)),
  );
  app.post(
    "/files/shares/preview",
    { ...user, schema: { tags, body: FileShareRequest, response: { 200: FileShareReview } } },
    async (req) => {
      const id = randomUUID();
      return write(req, "file_share.preview", id, (tx) => previewShare(ctx, tx, req.body, id));
    },
  );
  app.post(
    "/files/shares/confirm",
    { ...user, schema: { tags, body: FileShareConfirm, response: { 200: FileShareRevoke } } },
    async (req) =>
      write(req, "file_share.confirm", req.body.receiptId, (tx) => confirmShare(ctx, tx, req.body)),
  );
  app.post(
    "/files/shares/access",
    { ...user, schema: { tags, body: FileShareAccessRequest, response: { 200: FileShareAccess } } },
    async (req) => read(req, (tx) => fileAccess(ctx, tx, req.body)),
  );
  app.post(
    "/files/shares/narrow",
    { ...user, schema: { tags, body: FileShareRevoke, response: { 200: FileShareRevoke } } },
    async (req) =>
      write(req, "file_share.revoke", req.body.grantId, (tx) => reduceShare(ctx, tx, req.body, true)),
  );
  app.post(
    "/files/shares/revoke",
    { ...user, schema: { tags, body: FileShareRevoke, response: { 200: Ok } } },
    async (req) =>
      write(req, "file_share.revoke", req.body.grantId, async (tx) => {
        await reduceShare(ctx, tx, req.body, false);
        return { ok: true as const };
      }),
  );
  app.get(
    "/files/shares/folders",
    { ...user, schema: { tags, response: { 200: ShareFolders } } },
    async (req) => read(req, shareFolders),
  );
  app.get(
    "/files/shares/folders/:id",
    { ...user, schema: { tags, params: IdParams, response: { 200: ShareFolderContents } } },
    async (req) => read(req, (tx) => shareFolderContents(ctx, tx, req.params.id)),
  );
  app.post(
    "/files/shares/source",
    { ...user, schema: { tags, body: FileShareSourceRequest, response: { 200: FileShareSource } } },
    async (req) =>
      read(req, async (tx) => {
        const { item, canEdit } = await decideShareSource(ctx, tx, req.body.ref);
        return { item, canEdit };
      }),
  );
}
