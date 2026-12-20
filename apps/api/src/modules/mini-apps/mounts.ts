import { randomBytes, randomUUID } from "node:crypto";
import {
  miniAppLimits as limits,
  MiniAppMount,
  type MiniAppMountRef,
  type MiniAppScope,
  type MiniAppSnapshot,
  type MiniAppView,
  topic,
} from "@ocw/contracts";
import { miniAppMounts as mounts, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { lockApp, lockAppSources, type MiniAppAccess, resolveMiniAppAccess, sameScope } from "./access";
import { type AppUser, appAudit, appFailure, type MiniApps, unavailable } from "./context";
import { lockIssuance } from "./invalidations";
import { appHash } from "./mini-app-version";
import { readCollection } from "./read";

export function mountTopic(id: string) {
  return topic("map", id);
}

export async function currentSession(tx: Tx, user: AppUser) {
  const { sessionId, clientKind } = user;
  const tenant = tenantOf(tx);
  if (
    !sessionId ||
    !clientKind ||
    tenant.sessionId !== sessionId ||
    tenant.userId !== user.userId ||
    tenant.organizationId !== user.organizationId
  )
    throw unavailable();
  const [present] = (
    await tx.execute<{ allowed: boolean }>(
      sql`select app.mini_app_live_session(${sessionId}::uuid,${clientKind}) as allowed`,
    )
  ).rows;
  if (!present?.allowed) throw unavailable();
  return sessionId;
}

/** Drop entire undeclared source subtrees, including authored labels, controls and conditions.
 * Nodes retain their original order, with only surviving parent indices rewritten. */
export function projectView(view: MiniAppView, allowed: ReadonlySet<string>): MiniAppView {
  const out: MiniAppView = [];
  const indices = new Map<number, number>();
  for (const [index, node] of view.entries()) {
    if (node.alias && !allowed.has(node.alias)) continue;
    const parent = node.parent === null ? null : indices.get(node.parent);
    if (parent === undefined) continue;
    indices.set(index, out.length);
    out.push({ ...node, parent });
  }
  if (!out.length)
    return [
      { tag: "p", parent: null },
      { tag: "#text", parent: 0, text: "This source is unavailable." },
    ];
  return out;
}

export async function memberSnapshot(tx: Tx, ctx: MiniApps, access: MiniAppAccess, mountId: string) {
  const sources = Array.from(access.collections.values());
  const view = projectView(access.compiled.view, new Set(access.collections.keys()));
  const collections = sources.map((c) => ({
    alias: c.alias,
    label: c.label,
    mode: c.mode,
    operations: c.operations,
    fields: c.fields.map(({ default: _, ...field }) => ({
      ...field,
      writable: field.writable && (c.operations.includes("create") || c.operations.includes("update")),
    })),
  }));
  const snapshot: MiniAppSnapshot = { scope: access.scope, view, collections, pages: {} };
  const perPage = Math.min(
    limits.pageRows,
    Math.max(
      1,
      Math.floor(
        (limits.initBytes - Buffer.byteLength(JSON.stringify(snapshot)) - 2048) /
          Math.max(1, sources.length) /
          (limits.rowBytes + 256),
      ),
    ),
  );
  for (const c of sources) {
    if (!c.operations.includes("query")) continue;
    snapshot.pages[c.alias] = await readCollection(
      tx,
      ctx,
      access,
      {
        op: "ocw.db.query",
        alias: c.alias,
        query: {
          limit: perPage,
          ...(c.operations.includes("count") ? { count: true } : {}),
        },
      },
      mountId,
    );
  }
  return snapshot;
}

/** A topic id alone authorizes nothing. HTTP calls additionally need the one host's independent handle. */
export async function verifyMount(
  tx: Tx,
  ctx: MiniApps,
  user: AppUser,
  mountId: string,
  ref?: MiniAppMountRef,
) {
  const sessionId = await currentSession(tx, user);
  const [mount] = await tx
    .select()
    .from(mounts)
    .where(
      and(
        eq(mounts.id, mountId),
        eq(mounts.userId, user.userId),
        eq(mounts.sessionId, sessionId),
        isNull(mounts.closedAt),
        gt(mounts.expiresAt, sql`clock_timestamp()`),
      ),
    );
  if (
    !mount ||
    (ref &&
      (ref.mountId !== mount.id ||
        mount.handleHash !== appHash("mount-handle", [ref.handle, user.clientKind])))
  )
    throw unavailable();
  const access = await resolveMiniAppAccess(tx, ctx, { userId: user.userId }, mount.appId);
  if (
    mount.releaseId !== access.scope.releaseId ||
    mount.accessHash !== access.accessHash ||
    mount.audienceRevision !== access.app.audienceRevision ||
    (ref && !sameScope(ref.scope, access.scope))
  )
    throw unavailable();
  return { mount, access };
}

export async function openMiniAppMount(ctx: MiniApps, user: AppUser, scope: MiniAppScope) {
  const { core } = ctx;
  const { appId, releaseId } = scope;
  const mountId = randomUUID();
  const handle = randomBytes(32).toString("base64url");
  try {
    const opened = await core.db.withTenant(user, async (tx) => {
      const before = await lockAppSources(tx, ctx, { userId: user.userId }, scope);
      await lockIssuance(tx);
      await lockApp(tx, appId);
      const sessionId = await currentSession(tx, user);
      const access = await resolveMiniAppAccess(tx, ctx, { userId: user.userId }, scope);
      if (before && before !== access.accessHash) throw unavailable();
      const subscriptions = Array.from(access.collections.values())
        .filter((c) => c.operations.includes("subscribe"))
        .slice(0, limits.subscriptions)
        .map((c) => c.alias)
        .sort();
      const boardRights = Array.from(access.collections.values()).flatMap((c) =>
        c.source.kind === "board"
          ? [
              {
                channelId: c.source.channelId,
                alias: c.alias,
                write: c.operations.some((op) => op === "create" || op === "update"),
              },
            ]
          : [],
      );
      const [row] = await tx
        .insert(mounts)
        .values({
          id: mountId,
          appId,
          releaseId,
          sessionId,
          boardRights,
          organizationId: user.organizationId,
          userId: user.userId,
          handleHash: appHash("mount-handle", [handle, user.clientKind]),
          accessHash: access.accessHash,
          audienceRevision: access.app.audienceRevision,
          subscriptions,
          expiresAt: sql`clock_timestamp()+interval '5 minutes'`,
        })
        .returning({ expiresAt: mounts.expiresAt });
      if (!row) throw unavailable();
      const lastSeq = await core.realtime.lastSeq(tx, mountTopic(mountId));
      const snapshot = await memberSnapshot(tx, ctx, access, mountId);
      await appAudit(tx, ctx, user, "opened", appId, { releaseId });
      return MiniAppMount.parse({
        mountId,
        scope,
        handle,
        snapshot,
        expiresAt: new Date(row.expiresAt).toISOString(),
        lastSeq,
      });
    });
    await recheckDelivery(ctx, user, opened);
    return opened;
  } catch (error) {
    appFailure(error);
  }
}

export async function recheckDelivery(ctx: MiniApps, user: AppUser, ref: MiniAppMountRef) {
  await ctx.core.db.withTenant(user, async (tx) => {
    await verifyMount(tx, ctx, user, ref.mountId, ref);
  });
}

export async function renewMiniAppMount(ctx: MiniApps, user: AppUser, ref: MiniAppMountRef) {
  const renewed = await ctx.core.db.withTenant(user, async (tx) => {
    await lockApp(tx, ref.scope.appId);
    const { mount } = await verifyMount(tx, ctx, user, ref.mountId, ref);
    const [row] = await tx
      .update(mounts)
      .set({ expiresAt: sql`clock_timestamp()+interval '5 minutes'` })
      .where(
        and(
          eq(mounts.id, ref.mountId),
          isNull(mounts.closedAt),
          gt(mounts.expiresAt, sql`clock_timestamp()`),
        ),
      )
      .returning({ expiresAt: mounts.expiresAt });
    if (!row) throw unavailable();
    return {
      expiresAt: new Date(row.expiresAt).toISOString(),
      lastCall: mount.lastCall,
      lastSeq: await ctx.core.realtime.lastSeq(tx, mountTopic(ref.mountId)),
    };
  });
  await recheckDelivery(ctx, user, ref);
  return renewed;
}

export async function closeMiniAppMount(ctx: MiniApps, user: AppUser, ref: MiniAppMountRef) {
  return ctx.core.db.withTenant(user, async (tx) => {
    await lockApp(tx, ref.scope.appId);
    await verifyMount(tx, ctx, user, ref.mountId, ref);
    await tx
      .update(mounts)
      .set({ closedAt: sql`clock_timestamp()` })
      .where(and(eq(mounts.id, ref.mountId), isNull(mounts.closedAt)));
    ctx.core.realtime.invalidateAfterCommit(tx, [mountTopic(ref.mountId)]);
    await appAudit(tx, ctx, user, "closed", ref.scope.appId, { releaseId: ref.scope.releaseId });
    return { ok: true as const };
  });
}
