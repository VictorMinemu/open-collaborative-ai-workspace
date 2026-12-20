import { randomBytes, randomUUID } from "node:crypto";
import {
  Id,
  miniAppLimits as limits,
  MINI_APP_PUBLIC_PATH,
  MiniAppDone,
  MiniAppImpactRequest,
  MiniAppLinkReveal,
  MiniAppPublicActivation,
  MiniAppPublicControl,
  type MiniAppPublicLink,
  MiniAppPublicState,
  type MiniAppScope,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { App } from "../../core";
import { activeActor, lockApp, releaseAt, type resolveMiniAppAccess, sameScope } from "./access";
import { type AppUser, appAudit, appFailure, limit, type MiniApps, stale, unavailable } from "./context";
import { reviewRow } from "./impact";
import { lockIssuance } from "./invalidations";
import { appUser, memberRoute } from "./member-route";
import { appHash } from "./mini-app-version";
import { currentSession } from "./mounts";
import { currentPublicPolicy, requirePublicPolicy } from "./public-policy";
import { publicBinding, publicDescriptor, reviewPublicProjection } from "./public-preview";
import { recheckRoster } from "./quorum";

type Source = NonNullable<Awaited<ReturnType<typeof releaseAt>>>;
type Listed = {
  review_id: string;
  link_id: string | null;
  revision: number | null;
  mode: "read" | "submit";
  destination: string;
  expires_at: string;
  can_rotate: boolean;
};
type Request =
  | { op: "activate"; body: MiniAppPublicActivation }
  | { op: "rotate" | "revoke"; body: MiniAppPublicControl };

export function publicHandleHash(value: string) {
  return appHash("public-link", value);
}

async function list(tx: Tx, scope: MiniAppScope, generation: number) {
  const { rows } = await tx.execute<Listed>(sql`
    select * from app.mini_app_public_list(${scope.appId}::uuid,${scope.releaseId}::uuid,${generation})
  `);
  return rows;
}

function linkOf(record: Listed): MiniAppPublicLink {
  if (!record.link_id || !record.revision) throw unavailable();
  return {
    id: record.link_id,
    revision: record.revision,
    canRotate: record.can_rotate,
    mode: record.mode,
    active: true,
    expiresAt: new Date(record.expires_at).toISOString(),
  };
}

export async function publicManagement(
  tx: Tx,
  ctx: MiniApps,
  current: Source,
  userId: string,
  live: Awaited<ReturnType<typeof resolveMiniAppAccess>> | null,
) {
  const state = await currentPublicPolicy(tx, ctx);
  if (!state || !current.active) return { enabled: false, collections: [], approved: [], links: [] };
  const rights = await activeActor(tx, ctx, { userId }, "share");
  if (!rights.publish) throw unavailable();
  const records = await list(tx, current.scope, state.generation);
  const collections = current.compiled.manifest.collections.flatMap((c) => {
    const candidate = publicDescriptor(c);
    if (!candidate) return [];
    if (candidate.mode === "read") {
      const readable = live?.collections.get(c.alias);
      if (!readable?.operations.includes("get") || !readable.operations.includes("query")) return [];
    }
    return [candidate];
  });
  return MiniAppPublicState.parse({
    enabled: true,
    collections,
    links: records.flatMap((r) => (r.link_id ? [linkOf(r)] : [])),
    approved: records.flatMap((r) =>
      r.link_id
        ? []
        : [
            {
              previewId: r.review_id,
              expiresAt: new Date(r.expires_at).toISOString(),
              mode: r.mode,
              destination: r.destination,
            },
          ],
    ),
  });
}

async function managePublic(tx: Tx, ctx: MiniApps, user: AppUser, request: Request) {
  const { scope } = request.body;
  const { appId, releaseId } = scope;
  const { userId } = user;
  await lockIssuance(tx);
  await lockApp(tx, appId);
  await currentSession(tx, user);
  const rights = await activeActor(tx, ctx, { userId }, "share");
  const current = await releaseAt(tx, appId);
  if (!rights.publish || !current?.active || !sameScope(scope, current.scope)) throw unavailable();
  const { generation, hash } = await requirePublicPolicy(tx, ctx);
  const records = await list(tx, scope, generation);
  const record = records.find((row) =>
    request.op === "activate"
      ? !row.link_id && row.review_id === request.body.previewId
      : row.link_id === request.body.linkId && row.revision === request.body.revision,
  );
  if (!record) throw stale();
  const handle = request.op === "revoke" ? null : randomBytes(32).toString("base64url");
  const digest = handle ? publicHandleHash(handle) : null;
  if (request.op !== "revoke") {
    if (!record.can_rotate) throw unavailable();
    const review = await reviewRow(tx, record.review_id);
    if (
      review.kind !== "public" ||
      review.requestedBy !== userId ||
      review.status !== "approved" ||
      review.appId !== appId ||
      review.baseReleaseId !== releaseId ||
      review.audienceRevision !== current.app.audienceRevision
    )
      throw stale();
    await recheckRoster(tx, ctx, review);
  }
  let linkId: string;
  if (request.op === "activate") {
    if (records.filter((r) => r.link_id).length >= limits.versions) throw limit();
    const review = await reviewRow(tx, request.body.previewId);
    const original = MiniAppImpactRequest.parse(review.request);
    if (original.kind !== "public" || review.dataRevision !== current.app.dataRevision) throw stale();
    const { binding } = await reviewPublicProjection(tx, ctx, userId, current, original, review);
    if (
      appHash("verified-projection", binding) !==
      appHash("verified-projection", publicBinding.parse(review.bindings).public)
    )
      throw stale();
    linkId = randomUUID();
    const result = await tx.execute<{ ok: boolean }>(sql`
      select app.activate_mini_app_public(${appId}::uuid,${releaseId}::uuid,${review.id}::uuid,${generation},
        ${hash},${binding.accessHash},${linkId}::uuid,${digest}) as ok
    `);
    if (!result.rows[0]?.ok) throw stale();
  } else {
    linkId = request.body.linkId;
    const result = await tx.execute<{ ok: boolean }>(sql`
      select app.change_mini_app_public(${appId}::uuid,${releaseId}::uuid,${linkId}::uuid,${request.body.revision},
        ${generation},${hash},${digest}) as ok
    `);
    if (!result.rows[0]?.ok) throw stale();
  }
  const action = { activate: "public_activated", rotate: "public_rotated", revoke: "public_revoked" }[
    request.op
  ];
  await appAudit(tx, ctx, user, action, appId, { linkId, releaseId });
  if (!handle) return { ok: true as const };
  const origin = ctx.core.env.miniAppPublicOrigin;
  const active = (await list(tx, scope, generation)).find((r) => r.link_id === linkId);
  if (!origin || !active) throw unavailable();
  return MiniAppLinkReveal.parse({ url: origin + MINI_APP_PUBLIC_PATH + "#" + handle, link: linkOf(active) });
}

export function registerPublicControls(app: App, ctx: MiniApps) {
  const path = "/mini-apps/:appId/public/";
  const options = { ...memberRoute(ctx, "share"), bodyLimit: limits.requestBytes };
  const schema = { tags: ["mini-apps"], params: z.strictObject({ appId: Id }) };
  async function run(user: AppUser, appId: string, request: Request) {
    if (request.body.scope.appId !== appId) throw unavailable();
    try {
      return await ctx.core.db.withTenant(user, (tx) => managePublic(tx, ctx, user, request));
    } catch (error) {
      appFailure(error);
    }
  }
  app.post(
    path + "activate",
    {
      ...options,
      schema: { ...schema, body: MiniAppPublicActivation, response: { 200: MiniAppLinkReveal } },
    },
    async (req) =>
      MiniAppLinkReveal.parse(await run(appUser(req), req.params.appId, { op: "activate", body: req.body })),
  );
  app.post(
    path + "rotate",
    { ...options, schema: { ...schema, body: MiniAppPublicControl, response: { 200: MiniAppLinkReveal } } },
    async (req) =>
      MiniAppLinkReveal.parse(await run(appUser(req), req.params.appId, { op: "rotate", body: req.body })),
  );
  app.post(
    path + "revoke",
    { ...options, schema: { ...schema, body: MiniAppPublicControl, response: { 200: MiniAppDone } } },
    async (req) =>
      MiniAppDone.parse(await run(appUser(req), req.params.appId, { op: "revoke", body: req.body })),
  );
}
