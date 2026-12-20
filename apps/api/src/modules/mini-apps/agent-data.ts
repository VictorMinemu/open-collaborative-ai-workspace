import { checkedAppRow, type MiniAppChange, type MiniAppRead, type MiniAppScope } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { orgResource } from "../organization";
import { activeCollection, lockApp, lockAppSources, resolveMiniAppAccess } from "./access";
import { type MiniApps, unavailable } from "./context";
import { lockIssuance } from "./invalidations";
import { appHash } from "./mini-app-version";
import { readCollection } from "./read";
import { mutateMiniApp } from "./write";

export interface AppTurnActor {
  eventId: string;
  userId: string;
  agentId: string;
  readers: readonly string[];
  solo: boolean;
  turnBoardId?: string;
  turnMessageId: string;
}

async function requireAudience(
  tx: Tx,
  ctx: MiniApps,
  actor: AppTurnActor,
  scope: MiniAppScope,
  collectionId: string | null,
) {
  const readers = Array.from(new Set(actor.readers)).sort();
  if (!readers.includes(actor.userId)) throw unavailable();
  const decisions = await ctx.perms.usersDecider(tx, readers);
  if (decisions.allowed(readers, "mini_app.use", orgResource).length !== readers.length) throw unavailable();
  const { rows } = await tx.execute<{ covered: boolean }>(sql`
    select app.mini_app_turn_coverage(${actor.eventId}::uuid,${scope.appId}::uuid,${scope.releaseId}::uuid,
      ${collectionId}::uuid,${"{" + readers.join(",") + "}"}::uuid[]) as covered
  `);
  if (!rows[0]?.covered) throw unavailable();
}

/** A reference is a pointer to the current reviewed generation. There is no
 * implicit grant to the person, bot, channel or anyone who later sees the card. */
export async function miniAppForReply(tx: Tx, ctx: MiniApps, actor: AppTurnActor, scope: MiniAppScope) {
  await lockIssuance(tx);
  await lockApp(tx, scope.appId);
  const access = await resolveMiniAppAccess(tx, ctx, actor, scope);
  await requireAudience(tx, ctx, actor, scope, null);
  return { appId: scope.appId, versionId: access.version.id, releaseId: scope.releaseId };
}

/** Resolve before the read or mutation and again immediately before the result.
 * Recipient grants cover the exact collection, including a zero-row page. */
async function accessForTurn(
  tx: Tx,
  ctx: MiniApps,
  actor: AppTurnActor,
  scope: MiniAppScope,
  call: MiniAppRead | MiniAppChange,
) {
  const before = await lockAppSources(tx, ctx, actor, scope, call.alias);
  await lockIssuance(tx);
  await lockApp(tx, scope.appId);
  const access = await resolveMiniAppAccess(tx, ctx, actor, scope);
  if (before && access.accessHash !== before) throw unavailable();
  const op =
    call.op === "ocw.db.get"
      ? "get"
      : call.op === "ocw.db.query"
        ? "query"
        : call.op === "ocw.db.create"
          ? "create"
          : call.op === "ocw.db.update"
            ? "update"
            : "delete";
  const collection = activeCollection(access, call.alias, op);
  if (
    collection.source.kind === "submissions" ||
    (collection.mode === "personal" && (!actor.solo || actor.readers.length !== 1))
  )
    throw unavailable();
  await requireAudience(tx, ctx, actor, scope, collection.id);
  return { access, collection };
}

export async function readMiniAppForTurn(
  tx: Tx,
  ctx: MiniApps,
  actor: AppTurnActor,
  scope: MiniAppScope,
  call: MiniAppRead,
) {
  const { access } = await accessForTurn(tx, ctx, actor, scope, call);
  const page = await readCollection(tx, ctx, access, call);
  if ((await accessForTurn(tx, ctx, actor, scope, call)).access.accessHash !== access.accessHash)
    throw unavailable();
  return page;
}

type AppActionOrigin = {
  eventId: string;
  messageId: string;
  conversationId: string;
  createdAt: string;
  originKind: string | null;
  taskId: string | null;
  subagentId: string | null;
  parentEventId: string | null;
  tainted: boolean;
};

/** A server-held proof travels in the canonical approval action. The plugin
 * receives only the original, typed operation. It cannot choose this digest. */
export async function changeMiniAppForTurn(
  tx: Tx,
  ctx: MiniApps,
  actor: AppTurnActor,
  scope: MiniAppScope,
  call: MiniAppChange,
  origin: AppActionOrigin,
  toolCallId: string | null,
) {
  const { access, collection } = await accessForTurn(tx, ctx, actor, scope, call);
  if (collection.source.kind === "board" && (origin.tainted || call.op !== "ocw.db.create"))
    throw unavailable();
  if (call.op === "ocw.db.create" && !checkedAppRow(collection, call.values, true)) throw unavailable();
  const organizationId = tenantOf(tx).organizationId;
  const binding = appHash("agent-change", {
    organizationId,
    agentId: actor.agentId,
    userId: actor.userId,
    origin,
    scope,
    collectionId: collection.id,
    readers: actor.readers,
    access: access.accessHash,
    operation: appHash("change", call),
  });
  // Key retries by trusted event and client call, independent of the supplied
  // release or values. Changing one of them cannot turn a retry into a new write.
  const key = appHash("agent-receipt", [
    organizationId,
    actor.userId,
    actor.agentId,
    origin.eventId,
    toolCallId ?? appHash("implicit", call),
  ]);
  const id = [
    key.slice(0, 8),
    key.slice(8, 12),
    "4" + key.slice(13, 16),
    "8" + key.slice(17, 20),
    key.slice(20, 32),
  ].join("-");
  const confirm = { issuedAt: new Date(origin.createdAt).toISOString(), id };
  return {
    binding,
    async apply() {
      const fresh = await accessForTurn(tx, ctx, actor, scope, call);
      if (fresh.access.accessHash !== access.accessHash) throw unavailable();
      const receipt = await mutateMiniApp(tx, ctx, actor, scope, call, confirm);
      if ((await accessForTurn(tx, ctx, actor, scope, call)).access.accessHash !== access.accessHash)
        throw unavailable();
      return receipt;
    },
  };
}
