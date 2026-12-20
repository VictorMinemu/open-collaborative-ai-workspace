import { checkedMiniAppView, MiniAppManifest, type MiniAppScope, sameAppScope } from "@ocw/contracts";
import { miniAppHeads, miniAppReleases, miniApps, miniAppVersions, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { appAuthority, type MiniAppActor } from "./authority";
import { appStorage, type MiniApps, unavailable } from "./context";
import { appHash } from "./mini-app-version";

export async function activeActor(
  tx: Tx,
  ctx: MiniApps,
  actor: MiniAppActor,
  need: "draft" | "use" | "publish" | "share" = "use",
) {
  appStorage(ctx);
  if (actor.userId !== tenantOf(tx).userId) throw unavailable();
  const permissions = await appAuthority(tx, ctx.perms, actor);
  if (!permissions[need]) throw unavailable();
  return permissions;
}

// Serializes release, mutation, preview and audience updates. A row lock would require
// table UPDATE rights on every read, including ordinary grantees.
export async function lockApp(tx: Tx, appId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${"mini-app:" + tenantOf(tx).organizationId + ":" + appId},0))`,
  );
}

export function checkedVersion(row: typeof miniAppVersions.$inferSelect) {
  const manifest = MiniAppManifest.safeParse(row.manifest);
  if (!manifest.success) throw unavailable();
  const view = checkedMiniAppView(manifest.data, row.view);
  if (!view) throw unavailable();
  const { sourceHash, schemaHash, bindingHash, digest } = row;
  const version = {
    abi: manifest.data.abi,
    provenance: "outside_content" as const,
    sourceHash,
    schemaHash,
    bindingHash,
    manifest: manifest.data,
    view,
  };
  if (appHash("version", version) !== digest) throw unavailable();
  return { ...version, digest };
}

export async function releaseAt(tx: Tx, appId: string, releaseId?: string) {
  const [record] = await tx
    .select({ app: miniApps, release: miniAppReleases, head: miniAppHeads, version: miniAppVersions })
    .from(miniApps)
    .innerJoin(miniAppHeads, eq(miniAppHeads.appId, miniApps.id))
    .innerJoin(
      miniAppReleases,
      and(
        eq(miniAppReleases.appId, miniApps.id),
        eq(miniAppReleases.id, releaseId ?? miniAppHeads.releaseId),
      ),
    )
    .innerJoin(miniAppVersions, eq(miniAppVersions.id, miniAppReleases.versionId))
    .where(eq(miniApps.id, appId));
  if (!record) return null;
  const { release, version, head } = record;
  const scope = { appId, releaseId: release.id, generation: release.generation, digest: version.digest };
  return {
    ...record,
    scope,
    compiled: checkedVersion(version),
    active: head.active && head.releaseId === release.id,
  };
}

export function sameScope(left: MiniAppScope | null, right: MiniAppScope | null) {
  if (!left || !right) return left === right;
  return sameAppScope(left, right);
}

import type { MiniAppCollection, MiniAppOperation } from "@ocw/contracts";
import { miniAppCollections } from "@ocw/db";
import { lockMiniAppBoards } from "../chat";
import { type BoardAccess, liveBoard } from "./board";
import { appGrants } from "./grant-data";

/** A shell grant is necessary even for an administrator. Data grants are independently scoped
 * to the stable collection id and restricted by the current released descriptor. */
export async function resolveMiniAppAccess(
  tx: Tx,
  ctx: MiniApps,
  actor: MiniAppActor,
  wanted: string | MiniAppScope,
) {
  const permissions = await activeActor(tx, ctx, actor);
  const appId = typeof wanted === "string" ? wanted : wanted.appId;
  const current = await releaseAt(tx, appId);
  if (!current?.active || (typeof wanted !== "string" && !sameScope(wanted, current.scope)))
    throw unavailable();
  const grants = await appGrants(tx, appId);
  if (!grants.length) throw unavailable();
  const live = await tx
    .select()
    .from(miniAppCollections)
    .where(and(eq(miniAppCollections.appId, appId), eq(miniAppCollections.active, true)));
  const collections = new Map<string, MiniAppCollection>();
  const boards = new Map<string, BoardAccess>();
  for (const c of current.compiled.manifest.collections) {
    if (!live.some((l) => l.id === c.id && l.source === c.source.kind && l.mode === c.mode))
      throw unavailable();
    const rights = grants.flatMap((g) =>
      g.collections.filter((r) => r.id === c.id && r.recipient === (c.source.kind === "submissions")),
    );
    if (!rights.length || (actor.agentId && c.source.kind === "submissions")) continue;
    let source = c;
    if (c.source.kind === "board") {
      const live = await liveBoard(tx, ctx, actor, c, current.release.bindings);
      if (!live) continue;
      source = live.collection;
      boards.set(c.alias, live.board);
    }
    const operations = source.operations.filter((op) => {
      if (c.source.kind === "submissions") return ["get", "query", "count"].includes(op);
      if (["update", "create", "delete"].includes(op)) return rights.some((r) => r.write);
      if (op === "export") return rights.some((r) => r.export);
      return true;
    });
    if (operations.length) collections.set(c.alias, { ...source, operations });
  }
  const accessHash = appHash("authority", {
    actor: {
      userId: actor.userId,
      agentId: actor.agentId ?? null,
      turnBoardId: actor.turnBoardId ?? null,
      ...(actor.agentId ? { turnMessageId: actor.turnMessageId ?? null, readers: actor.readers ?? [] } : {}),
    },
    scope: current.scope,
    bindings: current.compiled.bindingHash,
    boards: Array.from(boards.values()).map((b) => b.expected),
    grants,
    collections: Array.from(collections.values()),
  });
  return { ...current, actor, permissions, collections, boards, accessHash };
}

export type MiniAppAccess = Awaited<ReturnType<typeof resolveMiniAppAccess>>;

export function activeCollection(access: MiniAppAccess, alias: string, op: MiniAppOperation) {
  const collection = access.collections.get(alias);
  if (!collection?.operations.includes(op)) throw unavailable();
  return collection;
}

/** Read only enough to find the approved source set before waiting on a conversation.
 * The caller re-resolves all grants once it has the release lock. Never widen that set during a wait. */
export async function lockAppSources(
  tx: Tx,
  ctx: MiniApps,
  actor: MiniAppActor,
  scope: MiniAppScope,
  alias?: string,
) {
  const current = await releaseAt(tx, scope.appId);
  if (!current?.active || !sameScope(current.scope, scope)) throw unavailable();
  if (
    !current.compiled.manifest.collections.some(
      (c) => c.source.kind === "board" && (!alias || alias === c.alias),
    )
  )
    return null;
  const access = await resolveMiniAppAccess(tx, ctx, actor, scope);
  const channels = Array.from(access.collections.values()).flatMap((c) =>
    c.source.kind === "board" && (!alias || c.alias === alias) ? [c.source.channelId] : [],
  );
  if (alias && !channels.length) throw unavailable();
  await lockMiniAppBoards(tx, channels);
  return access.accessHash;
}
