import {
  AgentChannelRecordUpdate,
  BUILTIN_TOOLS,
  canonicalJson,
  Id,
  isApiConnector,
  isPerMemberMode,
  QuorumAmount,
  type QuorumGroup,
  QuorumObligation,
} from "@ocw/contracts";
import {
  agentTurns,
  approvalReviewBindings as bindings,
  botTasks,
  browserContexts,
  browserSessions,
  mcpServers,
  mcpServerTools,
  orgMembers,
  type Tx,
  tenantOf,
  vaultItems,
} from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { badRequest, HttpError } from "../../lib/errors";
import { inSite } from "../../lib/site";
import { watchedForTurn } from "../../lib/watched-target";
import { type ApprovalRow, activeApprovalTask, approvalParent, approvalSourceTurn } from "../approval";
import { accountAudience, apiToolFingerprint } from "../connectors";
import { decidePermission, loadPrincipalFacts, loadRules, orgResource } from "../organization";
import type { ToolCallRow } from "./kind";
import { seatProgress } from "./obligations";
import { approvalFactsFor, loadToolApprovalPolicies, type StoredPolicy } from "./policies";
import { amountDescriptors, reviewerGroups } from "./policy-roster";
import { amountFor, groupsFor } from "./quorum-policy";
import { applicablePolicies } from "./resolve";

type Turn = typeof agentTurns.$inferSelect;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const Review = z.strictObject({
  version: z.literal(1),
  context: digest,
  obligations: z.array(QuorumObligation).min(1).max(100),
  requesterRequired: z.boolean(),
  amount: QuorumAmount.nullable(),
  parentEventId: Id.nullable(),
  helperId: Id.nullable(),
  account: digest.nullable(),
  itemRevision: z.number().int().positive().nullable(),
  browserState: digest.nullable(),
});
// One versioned context header followed by each independently required obligation.
const StoredReview = z
  .tuple([Review.omit({ obligations: true })], QuorumObligation)
  .transform(([header, ...obligations]) => ({ ...header, obligations }))
  .pipe(Review);
export type FrozenReview = z.infer<typeof Review>;
const invalid = () => badRequest("A fresh action review is required.", "review_unavailable");
const hash = (data: unknown) => sha256Hex(canonicalJson(data));
const PREFIX = "review_v1.";
export const reviewMarker = (review: FrozenReview) => PREFIX + hash(review);
export function governed(t: Pick<ToolCallRow, "consentBinding">) {
  return t.consentBinding?.startsWith(PREFIX) === true;
}
export function eligibleFor(review: FrozenReview) {
  return [...new Set(review.obligations.flatMap((r) => r.groups.flatMap((g) => g.eligibleIds)))].sort();
}

export async function lockReviewSources(tx: Tx, eventId: string, approvalId: string) {
  const [hint] = await tx
    .select({ task: agentTurns.taskId })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId));
  if (hint?.task)
    await tx.select({ id: botTasks.id }).from(botTasks).where(eq(botTasks.id, hint.task)).for("share");
  await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(eq(agentTurns.eventId, eventId))
    .for("update");
  await lockPolicySnapshot(tx);
  const [binding] = await tx
    .select({ people: bindings.eligibleIds, user: bindings.userId })
    .from(bindings)
    .where(eq(bindings.approvalId, approvalId));
  if (binding)
    await tx
      .select({ id: orgMembers.userId })
      .from(orgMembers)
      .where(inArray(orgMembers.userId, [binding.user, ...binding.people]))
      .orderBy(asc(orgMembers.userId))
      .for("share");
}
export function legacyGroup(rule: StoredPolicy): QuorumGroup | null {
  switch (rule.approverKind) {
    case "requester":
      return null;
    case "admins":
      return { seats: 1, selectors: [{ kind: "org_role", role: "admin" }] };
    case "users":
      return { seats: 1, selectors: rule.approverUserIds.map((userId) => ({ kind: "user", userId })) };
    case "unit_leads":
      return { seats: 1, selectors: rule.scopePath.map((unitId) => ({ kind: "unit_lead", unitId })) };
  }
}

/** Recomputed at approval and consumption. Only API connectors add a tuple
 * element, preserving pre-existing hashes for every other transport. */
export async function apiApprovalVersion(
  tx: Tx,
  a: { sourceKind: string; sourceId: string | null; tool: string },
) {
  if (a.sourceKind !== "mcp" || !a.sourceId) return null;
  const [server] = await tx
    .select({ transport: mcpServers.transport, safeName: mcpServers.safeName })
    .from(mcpServers)
    .where(eq(mcpServers.id, a.sourceId));
  if (!server || !isApiConnector(server.transport)) return null;
  const prefix = server.safeName + "__";
  if (!a.tool.startsWith(prefix)) throw invalid();
  const version = await apiToolFingerprint(tx, {
    serverId: a.sourceId,
    toolName: a.tool.slice(prefix.length),
  });
  return version ? hash(version) : null;
}

interface Action {
  tool: string;
  sourceKind: string;
  sourceId: string | null;
  target: string | null;
  args: Record<string, unknown>;
  requesterDecides: boolean;
  account: string | null;
}

async function sourceState(tx: Tx, a: Action, source: Turn, frozen?: FrozenReview) {
  let itemRevision: number | null = null;
  let connector: string | null = null;
  let browserState: string | null = null;
  if (a.tool === BUILTIN_TOOLS.browserAct && a.args.signedIn === true) {
    if (!a.requesterDecides || a.sourceKind !== "builtin") throw invalid();
    const id = Id.safeParse(a.args.contextId);
    if (!id.success) throw invalid();
    const site = String(a.args.sessionSite ?? "");
    const [page] = await tx
      .select()
      .from(browserContexts)
      .where(
        and(
          eq(browserContexts.id, id.data),
          eq(browserContexts.agentId, source.agentId),
          eq(browserContexts.requestedForUserId, source.userId),
          eq(browserContexts.conversationId, source.conversationId),
          isNull(browserContexts.closedAt),
        ),
      )
      .for("share");
    if (
      !page?.sessionId ||
      page.privateGeneration ||
      page.host !== a.args.host ||
      page.secure !== a.args.secure
    )
      throw invalid();
    // Reviewers can verify the opaque page association. Only the requester can inspect the matching session.
    connector = hash([page.id, page.host, page.secure, page.sessionId]);
    if (frozen && tenantOf(tx).userId !== source.userId) browserState = frozen.browserState;
    else {
      const [session] = await tx
        .select()
        .from(browserSessions)
        .where(
          and(
            eq(browserSessions.id, page.sessionId),
            eq(browserSessions.userId, source.userId),
            eq(browserSessions.agentId, source.agentId),
            eq(browserSessions.siteKey, site),
            eq(browserSessions.pending, false),
            sql`${browserSessions.expiresAt}>clock_timestamp()`,
          ),
        )
        .for("share");
      if (!session || !(inSite(site, page.host) || session.linkedHosts.includes(page.host))) throw invalid();
      browserState = hash([
        session.id,
        session.profileId,
        session.profileRevision,
        session.secretId,
        session.expiresAt,
      ]);
    }
    if (!browserState) throw invalid();
  }
  if (a.tool === BUILTIN_TOOLS.recordUpdate) {
    if (
      a.sourceKind !== "builtin" ||
      a.sourceId !== null ||
      !AgentChannelRecordUpdate.shape.changes.safeParse(a.args.changes).success
    )
      throw invalid();
    const bound = await watchedForTurn(tx, source);
    if (!bound) throw invalid();
    const { w, server } = bound;
    if (
      w.id !== a.args.watch ||
      w.conversationId !== source.conversationId ||
      !w.writeTool ||
      !w.snapshotHash ||
      w.snapshotHash !== a.args.base ||
      w.externalRef !== a.args.record ||
      server.id !== a.args.connector ||
      server.safeName !== a.target ||
      server.status !== "ready" ||
      (!isPerMemberMode(server.authMode) && !server.orgEnabled)
    )
      throw invalid();
    // Every claim must also pass the owning writer's preflight as the original requester.
    connector = hash([
      w.id,
      w.version,
      w.cardMessageId,
      w.externalRef,
      w.checkAsUserId,
      w.checkConnectionId,
      w.readTool,
      w.writeTool,
      w.noteTool,
      w.idArg,
      w.fields,
      w.snapshotHash,
      server.id,
      server.authMode,
      server.url,
      server.transport,
    ]);
  }
  if (a.sourceKind === "vault") {
    if (!a.sourceId) throw invalid();
    if (frozen && tenantOf(tx).userId !== source.userId) {
      // Other reviewers cannot read a personal key. Rotation invalidates the request in the owner's transaction.
      itemRevision = frozen.itemRevision;
    } else {
      const [item] = await tx
        .select({ revision: vaultItems.revision, handle: vaultItems.handle })
        .from(vaultItems)
        .where(eq(vaultItems.id, a.sourceId))
        .for("share");
      if (!item || item.handle !== a.args.handle) throw invalid();
      itemRevision = item.revision;
    }
  }
  if (a.sourceKind === "mcp") {
    if (!a.sourceId) throw invalid();
    const [r] = await tx
      .select({ s: mcpServers, t: mcpServerTools })
      .from(mcpServers)
      .innerJoin(mcpServerTools, eq(mcpServerTools.serverId, mcpServers.id))
      .where(and(eq(mcpServers.id, a.sourceId), eq(mcpServerTools.openclawName, a.tool)));
    if (!r?.s.orgEnabled || r.s.status !== "ready" || a.tool !== `${r.s.safeName}__${r.t.name}`)
      throw invalid();
    const version = isApiConnector(r.s.transport)
      ? await apiToolFingerprint(tx, { serverId: r.s.id, toolName: r.t.name })
      : null;
    if (isApiConnector(r.s.transport) && !version) throw invalid();
    connector = hash([
      r.s.id,
      r.s.updatedAt,
      r.s.authMode,
      r.s.url,
      r.s.transport,
      r.t.name,
      r.t.inputSchema,
      r.t.destructive,
      r.t.readOnly,
      ...(version ? [version.versionId, version.sha256, version.method, version.pathTemplate] : []),
    ]);
  }
  return { itemRevision, connector, browserState };
}

/** Derive the operation only from live server facts. The immutable digest never contains a voter-provided selector or total. */
export async function prepareReview(
  tx: Tx,
  turn: Turn,
  a: Action,
  frozen?: FrozenReview,
): Promise<FrozenReview | null> {
  const source = await approvalSourceTurn(tx, turn);
  const { agentId, userId, conversationId } = source;
  const rules = applicablePolicies(
    await loadToolApprovalPolicies(tx),
    await approvalFactsFor(tx, { agentId, userId }),
    a.tool,
  ).sort((x, y) => x.id.localeCompare(y.id));
  const independent = rules.some(
    (r) =>
      r.quorum ||
      (a.requesterDecides &&
        r.approverKind !== "requester" &&
        (r.mode === "always" || (r.mode === "when_tainted" && source.tainted))),
  );
  if (!independent) return null;
  if (
    source.stoppedAt ||
    turn.stoppedAt ||
    turn.agentId !== agentId ||
    turn.userId !== userId ||
    turn.conversationId !== conversationId
  )
    throw invalid();
  const person = await loadPrincipalFacts(tx, { kind: "user", userId });
  if (!decidePermission(person, orgResource(), await loadRules(tx), "org.read").allowed) throw invalid();
  const task = await activeApprovalTask(tx, source);
  if (source.taskId && !task) throw invalid();
  const parent = await approvalParent(tx, source.eventId);
  const viewer = tenantOf(tx).userId;
  const parentEventId = frozen && viewer !== userId ? frozen.parentEventId : (parent?.turn.eventId ?? null);
  const helperId = frozen && viewer !== userId ? frozen.helperId : (parent?.id ?? null);
  if (parentEventId) {
    const [p] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, parentEventId));
    if (
      !p ||
      p.stoppedAt ||
      !task ||
      p.taskId !== task.id ||
      p.agentId !== agentId ||
      p.userId !== userId ||
      p.conversationId !== conversationId
    )
      throw invalid();
  }
  const readers = await accountAudience(tx, conversationId);
  if (!readers.includes(userId)) throw invalid();
  const { itemRevision, connector, browserState } = await sourceState(tx, a, source, frozen);
  let amount: FrozenReview["amount"] = null,
    requesterRequired = a.requesterDecides;
  const obligations: FrozenReview["obligations"] = [];
  for (const r of rules) {
    if (r.mode !== "always" && !(r.mode === "when_tainted" && source.tainted)) continue;
    if (r.quorum) {
      if (r.quorum.amount) {
        const descriptor = (await amountDescriptors(tx)).get(a.tool);
        if (
          !descriptor ||
          descriptor.serverId !== a.sourceId ||
          r.source?.sourceVersion !== descriptor.sourceVersion ||
          r.source.serverId !== descriptor.serverId
        )
          throw invalid();
        amount = amountFor(descriptor, a.args);
      }
      const groups = await reviewerGroups(tx, groupsFor(r.quorum, amount), r.scopeUnitId, [userId]);
      obligations.push({ policyId: r.id, groups });
    }
    const legacy = legacyGroup(r);
    if (legacy) {
      const groups = await reviewerGroups(tx, [legacy], r.scopeUnitId, [userId], false, true);
      obligations.push({ policyId: r.id, groups });
    } else if (!r.quorum) requesterRequired = true;
  }
  const context = hash({
    version: 1,
    organizationId: source.organizationId,
    userId,
    agentId,
    conversationId,
    readers,
    eventId: source.eventId,
    taskId: source.taskId,
    taskTainted: !!task?.tainted,
    parentEventId,
    helperId,
    tainted: source.tainted,
    memberData: source.memberData,
    sessionOutputRead: source.sessionOutputRead,
    tool: a.tool,
    args: hash(a.args),
    sourceKind: a.sourceKind,
    sourceId: a.sourceId,
    target: a.target,
    itemRevision,
    account: a.account,
    connector,
    browserState,
    amount,
    requesterRequired,
    policies: rules.map((r) => [
      r.id,
      r.version,
      r.scopeUnitId,
      r.scopePath,
      r.toolPattern,
      r.mode,
      r.approverKind,
      r.approverUserIds,
      r.quorum ?? null,
      r.source ?? null,
    ]),
  });
  const result = Review.parse({
    version: 1,
    context,
    requesterRequired,
    amount,
    obligations,
    helperId,
    parentEventId,
    itemRevision,
    browserState,
    account: a.account,
  });
  if (eligibleFor(result).length > 100) throw invalid();
  return result;
}

export async function freezeReview(tx: Tx, row: ApprovalRow, review: FrozenReview) {
  if (!row.requestedForUserId || row.requestedForUserId !== tenantOf(tx).userId) throw invalid();
  const { obligations, ...header } = review;
  await tx.insert(bindings).values({
    organizationId: row.organizationId,
    userId: row.requestedForUserId,
    approvalId: row.id,
    commitment: hash(review),
    eligibleIds: eligibleFor(review),
    obligations: [header, ...obligations],
    requesterRequired: review.requesterRequired,
  });
}

/** All groups stay inside their original audience. A newly appointed reviewer never replaces someone in a pending request. */
export async function liveReview(tx: Tx, t: ToolCallRow, row: ApprovalRow) {
  if (!governed(t)) return null;
  const [stored] = await tx.select().from(bindings).where(eq(bindings.approvalId, row.id));
  if (!stored || stored.invalidatedAt || stored.userId !== t.requestedForUserId) return null;
  const parsed = StoredReview.safeParse(stored.obligations);
  if (!parsed.success) return null;
  const snapshot = parsed.data;
  if (
    stored.commitment !== hash(snapshot) ||
    reviewMarker(snapshot) !== t.consentBinding ||
    snapshot.requesterRequired !== stored.requesterRequired ||
    hash(stored.eligibleIds) !== hash(eligibleFor(snapshot))
  )
    return null;
  const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, t.eventId));
  if (
    !turn ||
    turn.userId !== stored.userId ||
    turn.agentId !== t.agentId ||
    turn.conversationId !== t.conversationId
  )
    return null;
  let current: FrozenReview | null;
  try {
    current = await prepareReview(
      tx,
      turn,
      { ...t, args: JSON.parse(t.argumentsCanonical), account: snapshot.account },
      snapshot,
    );
  } catch (error) {
    if (error instanceof HttpError || error instanceof z.ZodError || error instanceof SyntaxError)
      return null;
    throw error;
  }
  if (
    !current ||
    current.context !== snapshot.context ||
    current.obligations.length !== snapshot.obligations.length
  )
    return null;
  const obligations = snapshot.obligations.map((o, i) => ({
    ...o,
    groups: o.groups.map((g, j) => ({
      ...g,
      eligibleIds: g.eligibleIds.filter((id) => current?.obligations[i]?.groups[j]?.eligibleIds.includes(id)),
    })),
  }));
  for (const o of obligations) {
    const capacity = seatProgress(o.groups, stored.eligibleIds);
    if (capacity.completed !== capacity.required) return null;
  }
  const live = { ...snapshot, obligations };
  return { review: live, eligible: eligibleFor(live), confirmed: stored.confirmedAt !== null };
}

/** Per-tenant transaction fence. This covers insertion of a new restriction, which no existing row lock can catch. */
export async function lockPolicySnapshot(tx: Tx) {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended(${`tool-policy:${tenantOf(tx).organizationId}`},0))`,
  );
}
