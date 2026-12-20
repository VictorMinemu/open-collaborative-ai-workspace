import { randomUUID } from "node:crypto";
import {
  Ok,
  PublicFileConfirmation,
  PublicFileDisclosure,
  PublicFileIssued,
  PublicFileLinks,
  PublicFileOffer,
  PublicFilePolicy,
  PublicFilePolicyChange,
  PublicFileRequest,
  PublicFileRevoke,
  PublicFileSelection,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type App, authOf, tenant } from "../../core";
import { auditedChange, reviewEvent, reviewRateLimit } from "../../lib/delegation-boundary";
import { privatePerson } from "../identity";
import { createPermissionService, userResource } from "../organization";
import type { FilesRouteCtx } from "./index";
import {
  issuePublicFileLink,
  listPublicFiles,
  previewPublicFileLink,
  publicOffer,
  revokePublicFileLink,
} from "./public-links";
import { changePublicPolicy, publicPolicy } from "./public-policy";

export function registerPublicFileRoutes(app: App, ctx: FilesRouteCtx) {
  const { core } = ctx,
    tags = ["files"];
  const perms = createPermissionService(core),
    preview = reviewRateLimit(app, "preview"),
    confirm = reviewRateLimit(app, "confirm");
  const user = {
    config: { authz: "user" as const },
    onRequest: [
      async (_req: FastifyRequest, reply: FastifyReply) => {
        reply.header("cache-control", "private, no-store").header("referrer-policy", "no-referrer");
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
  type Change = "public_files.policy" | "public_files.preview" | "public_files.issue" | "public_files.revoke";
  async function write<T>(
    req: FastifyRequest,
    action: Change,
    resourceId: string,
    fn: (tx: Tx) => Promise<T>,
  ) {
    const { userId } = await privatePerson(core, req);
    if (action === "public_files.preview") await preview(req);
    if (action === "public_files.issue") await confirm(req);
    const event = reviewEvent(action, { resourceId, requesterId: userId });
    return auditedChange(core, tenant(req), event, async (tx) => {
      if (action !== "public_files.revoke")
        await perms.assertCan(req, tx, "account.manage", userResource(userId, userId));
      const result = await fn(tx);
      if (action === "public_files.revoke") markDecided(req);
      await core.audit.record(tx, event);
      return result;
    });
  }
  app.get(
    "/files/public/policy",
    { ...user, schema: { tags, response: { 200: PublicFilePolicy } } },
    async (req) => read(req, (tx) => publicPolicy(ctx, tx, true)),
  );
  app.put(
    "/files/public/policy",
    { ...user, schema: { tags, body: PublicFilePolicyChange, response: { 200: PublicFilePolicy } } },
    async (req) =>
      write(req, "public_files.policy", authOf(req).organizationId, (tx) =>
        changePublicPolicy(ctx, tx, req, req.body),
      ),
  );
  app.post(
    "/files/public/offer",
    { ...user, schema: { tags, body: PublicFileSelection, response: { 200: PublicFileOffer } } },
    async (req) => read(req, (tx) => publicOffer(ctx, tx, req.body)),
  );
  app.post(
    "/files/public/preview",
    { ...user, schema: { tags, body: PublicFileRequest, response: { 200: PublicFileDisclosure } } },
    async (req) => {
      const id = randomUUID();
      return write(req, "public_files.preview", id, (tx) => previewPublicFileLink(ctx, tx, req.body, id));
    },
  );
  app.post(
    "/files/public/issue",
    { ...user, schema: { tags, body: PublicFileConfirmation, response: { 200: PublicFileIssued } } },
    async (req) =>
      write(req, "public_files.issue", req.body.receiptId, (tx) => issuePublicFileLink(ctx, tx, req.body)),
  );
  app.get(
    "/files/public/links",
    { ...user, schema: { tags, response: { 200: PublicFileLinks } } },
    async (req) => read(req, (tx) => listPublicFiles(ctx, tx)),
  );
  app.post(
    "/files/public/revoke",
    { ...user, schema: { tags, body: PublicFileRevoke, response: { 200: Ok } } },
    async (req) =>
      write(req, "public_files.revoke", req.body.linkId, (tx) =>
        revokePublicFileLink(ctx, tx, req.body.linkId),
      ),
  );
}
