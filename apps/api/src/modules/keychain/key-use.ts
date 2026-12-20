import {
  AgentChannelHttpRequest,
  BUILTIN_TOOLS,
  isAiChatKind,
  KeyDestination,
  type KeyUseDecision,
  type KeyUseRefusal,
  type KeyUses,
  keyUseAction,
  ReusableScopes,
  TOOL_APPROVAL_LIMITS,
} from "@ocw/contracts";
import {
  toolCallApprovals as actions,
  agents,
  agentToolCalls,
  agentTurns,
  approvalRequests,
  botTasks,
  keyUseGrants as grants,
  keyUseEvents,
  orgMembers,
  keyUseRequests as requests,
  memberAccountShares as shares,
  type Tx,
  tenantOf,
  vaultItems,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, notFound } from "../../lib/errors";
import { audienceOf } from "../ai-chat";
import { activeApprovalTask, approvalParent, approvalSourceTurn } from "../approval";
import { currentTurn } from "../bot-capabilities";
import { accountAudience } from "../connectors";
import { confirmPrivateAction } from "../identity";
import { createPermissionService } from "../organization";
import {
  applicablePolicies,
  approvalFactsFor,
  loadToolApprovalPolicies,
  lockPolicySnapshot,
  reviewableArguments,
} from "../tool-approval";
import { hostAllowed, pathAllowed } from "./inject";
import { lockVaultItem } from "./revision";
import { appendKeyEvent, keyHistory } from "./use-history";
import { keyBinding, keyDigest, keyLifetime, keyScopes, matchesKeyUse } from "./use-matcher";

const tool = BUILTIN_TOOLS.httpRequest;
type Request = typeof requests.$inferSelect;
type Args = Omit<AgentChannelHttpRequest, "eventId" | "agentId">;
interface UseInput {
  eventId: string;
  vaultItemId: string;
  args: Args;
  /** Only the claim route supplies this, using the independent action decision. */
  approvalId?: string | null;
}
type ProofRequest = Parameters<typeof confirmPrivateAction>[1];
const changed = () => conflict("This request is no longer available.", "key_use_unavailable");
const refused = (reason: KeyUseRefusal = "key_use_unavailable") => ({ kind: "refused" as const, reason });
const iso = (v: string) => new Date(v).toISOString();
async function serverTime(tx: Tx) {
  const r = await tx.execute<{ ms: number }>(
    sql`select floor(extract(epoch from clock_timestamp())*1000)::bigint as ms`,
  );
  return Number(r.rows[0]?.ms);
}
export async function lockKeyUseSources(tx: Tx, eventId: string, itemId: string) {
  const { userId } = tenantOf(tx);
  if (!userId) return;
  const [hint] = await tx
    .select()
    .from(agentTurns)
    .where(and(eq(agentTurns.eventId, eventId), eq(agentTurns.userId, userId)));
  if (!hint) return;
  const source = await approvalSourceTurn(tx, hint);
  const parent = await approvalParent(tx, source.eventId);
  if (source.taskId)
    await tx.select({ id: botTasks.id }).from(botTasks).where(eq(botTasks.id, source.taskId)).for("share");
  const ids = [eventId, source.eventId, ...(parent ? [parent.turn.eventId] : [])];
  await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(and(inArray(agentTurns.eventId, ids), eq(agentTurns.userId, userId)))
    .orderBy(asc(agentTurns.eventId))
    .for("update");
  await lockPolicySnapshot(tx);
  await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(eq(orgMembers.userId, userId))
    .for("share");
  await lockVaultItem(tx, itemId);
}

/** Reconstruct all authority after any wait. Neither a submitted handle nor a remembered decision chooses the actor. */
async function authority(tx: Tx, core: Core, input: UseInput) {
  const { userId, organizationId } = tenantOf(tx);
  if (!userId) return null;
  const [turn] = await tx
    .select()
    .from(agentTurns)
    .where(and(eq(agentTurns.eventId, input.eventId), eq(agentTurns.userId, userId)));
  if (!turn || turn.stoppedAt || !turn.tools.includes(tool)) return null;
  const source = await approvalSourceTurn(tx, turn);
  if (
    source.stoppedAt ||
    source.agentId !== turn.agentId ||
    source.userId !== turn.userId ||
    source.conversationId !== turn.conversationId ||
    !source.tools.includes(tool)
  )
    return null;
  const [item] = await tx
    .select()
    .from(vaultItems)
    .where(
      and(
        eq(vaultItems.id, input.vaultItemId),
        eq(vaultItems.ownerUserId, userId),
        eq(vaultItems.scope, "personal"),
      ),
    );
  if (!item || item.handle !== input.args.handle) return null;
  const parsed = AgentChannelHttpRequest.safeParse({
    ...input.args,
    eventId: turn.eventId,
    agentId: turn.agentId,
  });
  if (!parsed.success) return null;
  const url = new URL(input.args.url);
  const destination = KeyDestination.safeParse({ origin: url.origin, operation: input.args.method });
  if (
    !destination.success ||
    url.username ||
    url.password ||
    url.hash ||
    !hostAllowed(item.allowedHosts, url) ||
    !pathAllowed(item.allowedPathPrefix, url)
  )
    return null;
  const reviewed = reviewableArguments(input.args);
  if ("reason" in reviewed) return null;
  const { agentId, conversationKind, conversationId } = turn;
  const live = await currentTurn(
    tx,
    createPermissionService(core),
    { agentId, humanUserId: userId, conversationKind, conversationId },
    core.env,
    isAiChatKind(conversationKind) ? await audienceOf(tx, conversationId) : null,
  );
  if (!live.tools.includes(tool) || !live.keys.usable.some((k) => k.id === item.id)) return null;
  const readers = await accountAudience(tx, conversationId);
  if (!readers.includes(userId)) return null;
  const [share] = await tx
    .select({ id: shares.id })
    .from(shares)
    .where(
      and(
        eq(shares.userId, userId),
        eq(shares.resourceKind, "vault_item"),
        eq(shares.resourceId, item.id),
        eq(shares.conversationId, conversationId),
        isNull(shares.revokedAt),
      ),
    );
  const parent = await approvalParent(tx, source.eventId);
  const task = await activeApprovalTask(tx, source);
  if (
    (source.taskId && !task) ||
    (parent &&
      (!task ||
        parent.turn.stoppedAt ||
        parent.turn.taskId !== source.taskId ||
        parent.turn.agentId !== agentId ||
        parent.turn.userId !== userId ||
        parent.turn.conversationId !== conversationId))
  )
    return null;
  const [deadline] = task
    ? await tx.select({ at: botTasks.deadlineAt }).from(botTasks).where(eq(botTasks.id, task.id))
    : [];
  if (task && (!deadline || Date.parse(deadline.at) <= (await serverTime(tx)))) return null;
  const rules = applicablePolicies(
    await loadToolApprovalPolicies(tx),
    await approvalFactsFor(tx, { agentId, userId }),
    tool,
  );
  const tainted = turn.tainted || source.tainted || !!parent?.turn.tainted || !!task?.tainted;
  const key = core.env.OCW_ENCRYPTION_KEY;
  const binding = keyBinding(key, {
    organizationId,
    userId,
    agentId,
    conversationId,
    vaultItemId: item.id,
    revision: item.revision,
    readers,
    shareId: share?.id ?? null,
    taskId: source.taskId,
    helperId: parent?.id ?? null,
    parentId: parent?.turn.eventId ?? null,
    purpose: tool,
    origin: url.origin,
    operation: input.args.method,
    account: `${item.scope}:${item.kind}`,
    hosts: item.allowedHosts,
    path: item.allowedPathPrefix,
    actionHash: keyDigest(key, reviewed.canonical),
    policies: rules.map((r) => `${r.id}:${r.version}`),
    tainted,
  });
  const actionHash = keyDigest(key, [source.eventId, binding]);
  return {
    binding,
    actionHash,
    turn,
    source,
    item,
    tainted,
    organizationId,
    userId,
    destination: destination.data,
    canonical: reviewed.canonical,
    helper: parent ? { id: parent.id, name: parent.name } : null,
    task: deadline && task ? { id: task.id, expiresAt: iso(deadline.at) } : null,
    scopes: keyScopes(rules, !!task, tainted),
  };
}

async function expire(tx: Tx, core: Core, r: Request, at: number, g?: typeof grants.$inferSelect) {
  const now = new Date(at).toISOString();
  if (g) await tx.update(grants).set({ revokedAt: now }).where(eq(grants.id, g.id));
  await tx
    .update(requests)
    .set({ status: "expired", decidedAt: r.decidedAt ?? now })
    .where(eq(requests.id, r.id));
  await appendKeyEvent(tx, core, r, "expired", g?.id);
}
async function currentGrant(tx: Tx, r: Request) {
  const [grant] = await tx.select().from(grants).where(eq(grants.requestId, r.id)).for("update");
  return grant;
}

/** Prepares an owner permission only. An independently approved action and the ordinary call claim are still required. */
export async function prepareKeyUse(tx: Tx, core: Core, input: UseInput) {
  if (!tenantOf(tx).userId) return refused();
  await lockKeyUseSources(tx, input.eventId, input.vaultItemId);
  const live = await authority(tx, core, input);
  if (!live || live.turn.doneAt) return refused();
  const { binding, actionHash, item, source, organizationId, userId, canonical, tainted, destination } = live;
  // A return has exactly one destination, canonical action and source. Do not create an unrelated
  // pending request when a used or revoked continuation is retried after its turn became tainted.
  const [ret] = await tx.select().from(requests).where(eq(requests.continuationId, input.eventId));
  if (ret && ret.status === "unknown") return refused("key_use_unknown");
  if (ret && (ret.status !== "granted" || ret.binding !== binding || ret.actionHash !== actionHash))
    return refused();
  const [uncertain] = await tx
    .select({ id: requests.id })
    .from(requests)
    .innerJoin(actions, eq(actions.id, requests.actionRef))
    .where(
      and(
        eq(requests.status, "unknown"),
        eq(requests.vaultItemId, item.id),
        eq(requests.agentId, source.agentId),
        eq(requests.eventId, source.eventId),
        eq(actions.argumentsSha256, sha256Hex(canonical)),
      ),
    )
    .limit(1);
  if (uncertain) return refused("key_use_unknown");
  const prior = await tx
    .select()
    .from(requests)
    .where(eq(requests.binding, binding))
    .orderBy(desc(requests.createdAt), desc(requests.id))
    .for("update");
  const at = await serverTime(tx);
  for (const r of prior) {
    if (r.status === "unknown") return refused("key_use_unknown");
    if (r.status === "granted") {
      const g = await currentGrant(tx, r);
      if (!g || g.revokedAt || g.consumedAt) continue;
      if (!matchesKeyUse(g, binding, at, !!live.task)) {
        await expire(tx, core, r, at, g);
        continue;
      }
      if (ret && ret.id !== r.id) continue;
      if (r.continuationId && r.eventId === input.eventId && input.eventId !== r.continuationId)
        return refused();
      if (g.scope === "once" && input.approvalId !== undefined) {
        if (r.approvalId !== input.approvalId) return refused();
        if (!r.continuationId && r.approvalId) return refused("key_use_pending");
        if (r.continuationId !== input.eventId) return refused();
      }
      if (g.scope === "once" ? r.actionHash === actionHash : live.scopes.includes(g.scope))
        return { kind: "permitted" as const, requestId: r.id, grantId: g.id, binding, scope: g.scope };
    }
    if (r.status === "pending") {
      if (Date.parse(r.expiresAt) <= at) {
        await expire(tx, core, r, at);
        continue;
      }
      if (
        r.actionHash !== actionHash ||
        (input.approvalId !== undefined && r.approvalId !== input.approvalId)
      )
        return refused();
      return { kind: "pending" as const, id: r.id, actionHash: r.actionHash, created: false };
    }
    if (r.actionHash === actionHash) {
      if (r.status === "declined") return refused("key_use_declined");
      if (r.status !== "granted") return refused();
    }
  }
  const [action] = await tx
    .insert(actions)
    .values({
      organizationId,
      requestedForUserId: userId,
      agentId: source.agentId,
      conversationId: source.conversationId,
      eventId: source.eventId,
      tool,
      sourceKind: "vault",
      sourceId: item.id,
      target: new URL(destination.origin).hostname,
      argumentsCanonical: canonical,
      argumentsSha256: sha256Hex(canonical),
      actionHash,
      tainted,
      consentBinding: binding,
    })
    .returning({ id: actions.id });
  if (!action) throw changed();
  const [request] = await tx
    .insert(requests)
    .values({
      organizationId,
      userId,
      vaultItemId: item.id,
      revision: item.revision,
      agentId: source.agentId,
      conversationId: source.conversationId,
      eventId: source.eventId,
      taskId: source.taskId,
      helperId: live.helper?.id ?? null,
      binding,
      actionHash,
      ...destination,
      actionRef: action.id,
      approvalId: input.approvalId ?? null,
      reusableScopes: live.scopes,
      expiresAt: new Date(
        Math.min(at + 24 * 3600_000, live.task ? Date.parse(live.task.expiresAt) : Infinity),
      ).toISOString(),
    })
    .returning();
  if (!request) throw changed();
  await appendKeyEvent(tx, core, request, "pending");
  return { kind: "pending" as const, id: request.id, actionHash, created: true };
}

async function lockedRequest(tx: Tx, id: string) {
  const [hint] = await tx.select().from(requests).where(eq(requests.id, id));
  if (!hint) throw notFound();
  await lockKeyUseSources(tx, hint.eventId, hint.vaultItemId);
  await tx.select({ id: requests.id }).from(requests).where(eq(requests.id, id)).for("update");
  const [r] = await tx.select().from(requests).where(eq(requests.id, id));
  if (!r) throw changed();
  return r;
}
export async function currentKeyUse(tx: Tx, core: Core, r: Request) {
  if (!r.actionRef) return null;
  const [action] = await tx.select().from(actions).where(eq(actions.id, r.actionRef));
  if (
    !action ||
    action.sourceId !== r.vaultItemId ||
    action.eventId !== r.eventId ||
    action.agentId !== r.agentId ||
    action.requestedForUserId !== r.userId ||
    action.tool !== tool ||
    action.actionHash !== r.actionHash ||
    action.consentBinding !== r.binding
  )
    return null;
  let args: Args;
  try {
    args = JSON.parse(action.argumentsCanonical);
  } catch {
    return null;
  }
  const live = await authority(tx, core, { eventId: r.eventId, vaultItemId: r.vaultItemId, args });
  if (
    !live ||
    live.actionHash !== r.actionHash ||
    live.binding !== r.binding ||
    live.item.revision !== r.revision ||
    r.taskId !== live.source.taskId ||
    r.helperId !== (live.helper?.id ?? null) ||
    live.source.conversationId !== r.conversationId ||
    live.destination.origin !== r.origin ||
    live.destination.operation !== r.operation
  )
    return null;
  if (r.approvalId) {
    const [review] = await tx.select().from(approvalRequests).where(eq(approvalRequests.id, r.approvalId));
    if (
      !review ||
      review.requestedForUserId !== r.userId ||
      review.requestedByAgentId !== r.agentId ||
      review.eventId !== r.eventId ||
      review.kind !== "tool.call" ||
      review.resultCode ||
      Date.parse(review.expiresAt) <= (await serverTime(tx))
    )
      return null;
    const [actionReview] = await tx.select().from(actions).where(eq(actions.id, review.resourceId));
    if (
      !actionReview ||
      actionReview.sourceId !== r.vaultItemId ||
      actionReview.sourceKind !== "vault" ||
      actionReview.tool !== tool ||
      actionReview.argumentsCanonical !== live.canonical ||
      actionReview.actionHash !== review.actionHash
    )
      return null;
    if (
      !["pending", "approved"].includes(review.status) &&
      !(review.status === "applied" && r.status === "granted")
    )
      return null;
  }
  return live;
}
async function pending(tx: Tx, id: string, hash: string) {
  const r = await lockedRequest(tx, id);
  const [item] = await tx.select().from(vaultItems).where(eq(vaultItems.id, r.vaultItemId));
  if (
    r.status !== "pending" ||
    r.actionHash !== hash ||
    item?.revision !== r.revision ||
    Date.parse(r.expiresAt) <= (await serverTime(tx))
  )
    throw changed();
  return r;
}
export async function declineKeyUse(tx: Tx, core: Core, id: string, hash: string) {
  const r = await pending(tx, id, hash);
  await tx
    .update(requests)
    .set({ status: "declined", decidedAt: sql`clock_timestamp()` })
    .where(eq(requests.id, id));
  await appendKeyEvent(tx, core, r, "declined");
}

export async function decideKeyUse(
  tx: Tx,
  core: Core,
  req: ProofRequest,
  id: string,
  decision: KeyUseDecision,
) {
  if (decision.decision === "decline") {
    await declineKeyUse(tx, core, id, decision.actionHash);
    return null;
  }
  const r = await pending(tx, id, decision.actionHash);
  const live = await currentKeyUse(tx, core, r);
  const { scope } = decision;
  if (!live || (scope !== "once" && (!r.reusableScopes.includes(scope) || !live.scopes.includes(scope))))
    throw changed();
  await confirmPrivateAction(core, req, await keyUseAction(id, r.revision, r.actionHash, scope));
  const at = await serverTime(tx);
  if (at >= Date.parse(r.expiresAt)) throw changed();
  const [grant] = await tx
    .insert(grants)
    .values({
      organizationId: r.organizationId,
      userId: r.userId,
      requestId: r.id,
      binding: r.binding,
      scope,
      expiresAt: keyLifetime(scope, at, live.task?.expiresAt ?? null, r.expiresAt),
    })
    .returning();
  if (!grant) throw changed();
  await tx
    .update(requests)
    .set({ status: "granted", decidedAt: new Date(at).toISOString() })
    .where(eq(requests.id, id));
  await appendKeyEvent(tx, core, r, "granted", grant.id);
  return r.id;
}
export async function revokeKeyUse(tx: Tx, core: Core, id: string) {
  const [hint] = await tx.select().from(grants).where(eq(grants.id, id));
  if (!hint) throw notFound();
  const r = await lockedRequest(tx, hint.requestId);
  const grant = await currentGrant(tx, r);
  if (!grant || grant.id !== id) throw notFound();
  if (grant.revokedAt) return;
  if (grant.consumedAt || r.status !== "granted") throw changed();
  await tx.update(grants).set({ revokedAt: sql`clock_timestamp()` }).where(eq(grants.id, id));
  await tx.update(requests).set({ status: "revoked" }).where(eq(requests.id, r.id));
  await appendKeyEvent(tx, core, r, "revoked", grant.id);
}

export async function listKeyUses(tx: Tx, core: Core, cursor?: string): Promise<KeyUses> {
  const rows = await tx
    .select({ r: requests, agentName: agents.name })
    .from(requests)
    .innerJoin(agents, eq(agents.id, requests.agentId))
    .where(inArray(requests.status, ["pending", "granted"]))
    .orderBy(desc(requests.createdAt), desc(requests.id));
  const pending: KeyUses["pending"] = [],
    allowed: KeyUses["allowed"] = [];
  for (const { r, agentName } of rows) {
    const live = await currentKeyUse(tx, core, r);
    const [g] =
      r.status === "granted" ? await tx.select().from(grants).where(eq(grants.requestId, r.id)) : [];
    const at = await serverTime(tx);
    if (
      !live ||
      (r.status === "pending" && at >= Date.parse(r.expiresAt)) ||
      (r.status === "granted" && (!g || !matchesKeyUse(g, r.binding, at, !!live.task)))
    ) {
      // Conditional update first. A concurrent approval or revoke wins its own transition.
      const [ended] = await tx
        .update(requests)
        .set({ status: "expired", decidedAt: r.decidedAt ?? new Date(at).toISOString() })
        .where(and(eq(requests.id, r.id), eq(requests.status, r.status)))
        .returning();
      if (ended) {
        if (g)
          await tx
            .update(grants)
            .set({ revokedAt: new Date(at).toISOString() })
            .where(eq(grants.id, g.id));
        await appendKeyEvent(tx, core, r, "expired", g?.id);
      }
      continue;
    }
    const common = {
      id: r.id,
      agent: { id: r.agentId, name: agentName },
      item: { id: r.vaultItemId, revision: r.revision, name: live.item.name },
      helper: live.helper,
      task: live.task,
      tainted: live.tainted,
      destination: live.destination,
      createdAt: iso(r.createdAt),
    };
    if (g)
      allowed.push({
        ...common,
        status: "granted",
        grantId: g.id,
        scope: g.scope,
        expiresAt: g.expiresAt ? iso(g.expiresAt) : null,
      });
    else
      pending.push({
        ...common,
        status: "pending",
        expiresAt: iso(r.expiresAt),
        actionHash: r.actionHash,
        reusableScopes: ReusableScopes.parse(r.reusableScopes).filter((s) => live.scopes.includes(s)),
      });
  }
  return { pending, allowed, ...(await keyHistory(tx, cursor)) };
}

type Permitted = Extract<Awaited<ReturnType<typeof prepareKeyUse>>, { kind: "permitted" }>;
/** After the allowed ordinary claim. The source and grant have been locked and all live checks
 * were run immediately before the same transaction's claim changed the turn's output marks. */
export async function claimKeyUse(tx: Tx, core: Core, permission: Permitted, claimId: string) {
  const [r] = await tx.select().from(requests).where(eq(requests.id, permission.requestId)).for("update");
  if (!r || r.userId !== tenantOf(tx).userId || r.status !== "granted" || r.binding !== permission.binding)
    throw changed();
  const g = await currentGrant(tx, r);
  const [call] = await tx.select().from(agentToolCalls).where(eq(agentToolCalls.id, claimId));
  if (
    !g ||
    g.id !== permission.grantId ||
    g.scope !== permission.scope ||
    !matchesKeyUse(g, r.binding, await serverTime(tx), !!r.taskId) ||
    !call ||
    call.decision !== "allowed" ||
    call.sourceKind !== "vault" ||
    call.tool !== tool ||
    call.userId !== r.userId ||
    call.agentId !== r.agentId ||
    call.sourceId !== r.vaultItemId ||
    (g.scope === "once" && (call.eventId !== r.continuationId || call.approvalId !== r.approvalId))
  )
    throw changed();
  if (g.scope === "once") {
    const [spent] = await tx
      .update(grants)
      .set({ consumedAt: sql`clock_timestamp()`, claimId })
      .where(and(eq(grants.id, g.id), isNull(grants.consumedAt), isNull(grants.revokedAt)))
      .returning({ id: grants.id });
    if (!spent) throw changed();
    await tx.update(requests).set({ status: "consumed" }).where(eq(requests.id, r.id));
  }
  await appendKeyEvent(tx, core, r, "claimed", g.id, claimId);
}

export async function finishKeyUse(
  tx: Tx,
  core: Core,
  claimId: string,
  result: "consumed" | "failed" | "unknown",
) {
  const [claim] = await tx
    .select()
    .from(keyUseEvents)
    .where(and(eq(keyUseEvents.claimId, claimId), eq(keyUseEvents.result, "claimed")));
  if (!claim?.grantId) return;
  const [request] = await tx.select().from(requests).where(eq(requests.id, claim.requestId)).for("update");
  if (!request) return;
  const [previous] = await tx
    .select({ id: keyUseEvents.id })
    .from(keyUseEvents)
    .where(
      and(eq(keyUseEvents.claimId, claimId), inArray(keyUseEvents.result, ["consumed", "failed", "unknown"])),
    );
  if (previous) return;
  if (result === "unknown") {
    await tx.update(requests).set({ status: "unknown" }).where(eq(requests.id, claim.requestId));
    await tx
      .update(grants)
      .set({ revokedAt: sql`clock_timestamp()` })
      .where(and(eq(grants.id, claim.grantId), isNull(grants.consumedAt), isNull(grants.revokedAt)));
  }
  await appendKeyEvent(tx, core, request, result, claim.grantId, claimId);
}

/** Resolve the one pending return from stored facts as the live owner, never from bot arguments. */
export async function keyReturnFor(tx: Tx, core: Core, id: string) {
  const r = await lockedRequest(tx, id);
  if (r.status !== "granted" || r.continuationId || r.userId !== tenantOf(tx).userId) return null;
  const live = await currentKeyUse(tx, core, r);
  // The original turn normally reports /done while the owner is still reviewing.
  // It cannot call again (prepareKeyUse). Only a new, hash-bound return may run.
  // currentKeyUse still rejects Stop, a closed task, lost authority and stale bindings.
  if (!live?.source.tools.includes(tool)) return null;
  const [approval] = r.approvalId
    ? await tx.select().from(approvalRequests).where(eq(approvalRequests.id, r.approvalId)).for("update")
    : [];
  if (
    r.approvalId &&
    (approval?.status !== "approved" || !approval.cardMessageId || !approval.decidedAt || approval.consumedAt)
  )
    return null;
  const g = await currentGrant(tx, r);
  const at = await serverTime(tx);
  if (!g || !matchesKeyUse(g, r.binding, at, !!live.task)) return null;
  const end = Math.min(
    Date.parse(r.expiresAt),
    g.expiresAt ? Date.parse(g.expiresAt) : Infinity,
    approval?.decidedAt
      ? Date.parse(approval.decidedAt) + TOOL_APPROVAL_LIMITS.grantUseMs
      : at + TOOL_APPROVAL_LIMITS.grantUseMs,
  );
  if (end <= at) return null;
  return {
    r,
    live,
    approvalId: approval?.id ?? null,
    messageId: approval?.cardMessageId ?? live.source.messageId,
    useBy: new Date(end).toISOString(),
  };
}
