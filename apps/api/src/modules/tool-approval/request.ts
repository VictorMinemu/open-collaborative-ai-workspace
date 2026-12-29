import {
  isApprovableTool,
  localFolderApproval,
  type ReusableScope,
  TOOL_APPROVAL_LIMITS,
  TOOL_CALL_KIND,
  type ToolApprovalRefusal,
} from "@ocw/contracts";
import {
  agentToolCalls,
  agentTurns,
  approvalConsents,
  approvalRequests,
  connectorAccounts,
  conversations,
  memberAccountShares,
  messages,
  type Tx,
  tenantOf,
  toolCallApprovals,
} from "@ocw/db";
import { and, count, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import {
  type ApprovalRow,
  type ApprovalService,
  actionHash,
  predictAdaptive,
  predictApproval,
} from "../approval";
import { accountInAudience } from "../connectors";
import { loadPrincipalFacts } from "../organization";
import { type AdaptiveReservation, prepareAdaptiveReservation } from "./adaptive-claims";
import { adaptiveReviewForCall } from "./adaptive-review";
import {
  apiApprovalVersion,
  type FrozenReview,
  freezeReview,
  lockPolicySnapshot,
  prepareReview,
  reviewMarker,
} from "./binding";
import { chatPermission } from "./chat-permission";
import { findConsent, mayUseFirstGrant } from "./consents";
import { callAuthority, mayRemember, personalRuleFor } from "./eligibility";
import type { FolderApprovalPort } from "./folder";
import { expectedHelperGrant } from "./helper-grant";
import { botAccountInUse, currentRule, memberName, parseArgs, toolCallHashTuple, waitingForOf } from "./kind";
import { mandatoryReview } from "./obligations";
import { personalGate } from "./personal";
import type { ResolvedApproval } from "./resolve";
import { reviewableArguments } from "./risk";
import { mayUseScheduled, scheduledSelection } from "./scheduled";

/**
 * `approvalForCall` (07.5-07, D-01, D-02, D-04, P-05, APPROVE-02, APPROVE-04): the one decision of an agent action that
 * may need a person, called by the three agent-action routes (`/tool-calls`, `/connectors/call`, `/http-requests`,
 * 07.5-11) inside their claim transaction, opened as the turn's human. It never waits for a person and never calls out:
 * a call that needs approval becomes one pending request with its card (or the one already pending), and the bot is
 * told to stop; the approved call is found later only by the hash recomputed from the re-run turn (the model never
 * names an approval), and consumed once through the 07.2 primitive.
 */

export type ApprovalOutcome =
  | { kind: "none" }
  | { kind: "grant"; approvalId: string }
  | { kind: "consent"; scope: ReusableScope; approvalId: string }
  | { kind: "preference"; serverId: string }
  | { kind: "scheduled"; automationId: string }
  | { kind: "required"; approvalId: string; created: boolean; waitingFor: string; requesterName: string }
  | {
      kind: "refused";
      reason: ToolApprovalRefusal;
      /**
       * `approval_denied` only: who said no and their note, so the bot can tell its person (display name only, never
       * an email or an id; the note is the decider's own words, at most 280 characters).
       */
      denial?: ApprovalDenial;
    };

export interface ApprovalDenial {
  deciderName: string;
  note: string | null;
}

/** Where the tool comes from, as the claim records it (`agent_tool_calls.source_kind`, `source_id`, `target`). */
export interface ToolCallSource {
  kind: "builtin" | "mcp" | "plugin" | "vault";
  id: string | null;
  /** Domain or connector safe name; never a full URL with a query. */
  target: string | null;
}

export interface ApprovalForCallDeps {
  folders?: FolderApprovalPort;
  core?: Core;
  approvals: Pick<ApprovalService, "request" | "consumeGrant" | "decideConsented">;
}

export interface ApprovalForCallInput {
  /** Set only by the reviewed credential-free connector proxy. */
  inventory?: true;
  connectionId?: string;
  defaultAccount?: boolean;
  /** The delivered turn (only its ids are trusted: the row is re-read and locked here). */
  turn: { eventId: string; agentId: string };
  tool: string;
  /** The call's arguments; null when the cell did not send them (the turn did not flag the tool). */
  args: Record<string, unknown> | null;
  /** The cell's id of this call: a client retry with the same id returns the same request. */
  toolCallId: string | null;
  source: ToolCallSource;
  /**
   * 07.8 (D-11, D-13, P-06, P-18; ADR-0029): the member-session floor, for a call that runs with the requester's own
   * signed-in session (a signed-in browser act; a D-13 navigation or exec once member data is in the turn). The call
   * always needs a person, and that person is the requester alone: see `withFloor`. Additive: absent, 07.5 behaves
   * exactly as before.
   */
  floor?: "always";
  /** 07.8-14 (D-12 U-5, R8): the new request expires after this (shorter than the kind's 24 h only). */
  pendingTtlMs?: number;
}

const refused = (reason: ToolApprovalRefusal): ApprovalOutcome => ({ kind: "refused", reason });

/** The rule a call is decided by: a policy's, or the member-session floor's. */
type EffectiveRule = Omit<ResolvedApproval, "policyId"> & { policyId: string | null };

/** The member alone satisfies the personal floor. The separate policy obligations remain in the same hash. */
function withFloor(rule: ResolvedApproval | null, floor: "always" | undefined): EffectiveRule | null {
  if (floor !== "always") return rule;
  return {
    ...(rule?.quorumRules ? { quorumRules: rule.quorumRules } : {}),
    mode: "always",
    approverKind: "requester",
    approverUserIds: [],
    policyId: rule?.policyId ?? null,
    scopeUnitId: null,
    pattern: rule?.pattern ?? "",
  };
}

const GRANT_USE_SECS = TOOL_APPROVAL_LIMITS.grantUseMs / 1000;
const DENIED_SUPPRESS_SECS = TOOL_APPROVAL_LIMITS.deniedSuppressMs / 1000;

/** `approval_denied` with who decided (display name only) and their note. */
async function deniedBy(
  tx: Tx,
  d: { decidedBy: string | null; note: string | null },
): Promise<ApprovalOutcome> {
  const deciderName = (d.decidedBy ? await memberName(tx, d.decidedBy) : null) ?? "An approver";
  return { kind: "refused", reason: "approval_denied", denial: { deciderName, note: d.note } };
}

/** A transaction-scoped advisory lock on one key of this organization (released at commit or rollback). */
async function lockKey(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

async function evaluateApproval(
  tx: Tx,
  deps: ApprovalForCallDeps,
  c: ApprovalForCallInput,
): Promise<
  | ApprovalOutcome
  | { kind: "ready"; id: string; hash: string }
  | { kind: "automatic"; reserve: AdaptiveReservation }
> {
  const { organizationId } = tenantOf(tx);

  // 1. The turn, locked (its taint is read under the lock), in this organization only (RLS): an id of another
  //    organization, or another agent's turn, is no turn. Its conversation and human are resolved here too (no FK on
  //    the stored action's conversation, event and requester: WINDOWS 202).
  const [turn] = await tx
    .select()
    .from(agentTurns)
    .where(eq(agentTurns.eventId, c.turn.eventId))
    .for("update");
  if (!turn || turn.agentId !== c.turn.agentId || turn.userId !== tenantOf(tx).userId || turn.stoppedAt)
    return refused("policy_changed");

  if (c.tool === "ocw_local_folder") {
    const action = localFolderApproval.safeParse(c.args);
    if (
      !action.success ||
      !deps.folders ||
      c.floor !== "always" ||
      c.source.kind !== "builtin" ||
      c.source.id ||
      c.source.target ||
      turn.tainted ||
      turn.stoppedAt ||
      turn.sessionOutputRead ||
      turn.doneAt ||
      !(await deps.folders.proposal(tx, turn, action.data))
    )
      return refused("policy_changed");
  }

  const expected = await expectedHelperGrant(tx, turn);
  if (!expected) return refused("policy_changed");

  // 2. The rule that applies now (agent ∩ human, strictest wins). No rule, `never`, or `when_tainted` on a clean turn:
  //    no approval, and the arguments are never read.
  await lockPolicySnapshot(tx);
  const policyRule = await currentRule(tx, {
    agentId: turn.agentId,
    requestedForUserId: turn.userId,
    tool: c.tool,
  });
  const personal =
    isApprovableTool(c.tool) &&
    (c.source.kind === "mcp" || c.source.kind === "plugin" || c.tool === "ocw_http_request")
      ? await personalRuleFor(tx, { agentId: turn.agentId, userId: turn.userId }, c.tool)
      : undefined;
  const schedule = c.source.kind === "mcp" ? await scheduledSelection(tx, turn, c.tool) : null;
  const personalAsk = personalGate(personal);
  const mandatory = mandatoryReview(policyRule, turn, {
    floor: c.floor === "always",
    explicitAsk: personal?.preference === "ask",
    asksByDefault: personal?.asksByDefault === true,
  });
  if (policyRule?.quorumRules?.some((r) => r.mode !== "always")) return refused("policy_changed");
  const effective = withFloor(policyRule, c.floor);
  const policyAsks = effective && (effective.mode === "always" || turn.tainted);
  const extra = await adaptiveReviewForCall(
    deps.core,
    tx,
    turn,
    c,
    !!(
      policyRule ||
      personalAsk ||
      schedule ||
      c.floor ||
      mandatory.independent ||
      mandatory.requesterDecides
    ),
  );
  if (extra?.kind === "refuse") return refused("policy_changed");
  const adaptive = extra?.kind === "manual" ? extra : null;
  const requesterDecides = mandatory.requesterDecides || (extra?.kind === "ordinary" && !policyAsks);
  const independent = mandatory.independent;
  const rule = policyAsks ? effective : personalAsk || schedule || extra ? withFloor(null, "always") : null;
  if (!rule) return expected.pinned ? refused("policy_changed") : { kind: "none" };

  const [conv] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.id, turn.conversationId))
    .limit(1);
  const human = await loadPrincipalFacts(tx, { kind: "user", userId: turn.userId });
  if (!conv || human.deactivated) return refused("policy_changed");

  // 3. The exact arguments: sent, canonical and within bounds.
  if (c.args === null) return refused("policy_changed");
  const reviewed = reviewableArguments(c.args);
  if ("reason" in reviewed) return refused(reviewed.reason);
  const { canonical } = reviewed;
  const argumentsSha256 = sha256Hex(canonical);

  const authority = await callAuthority(
    tx,
    turn,
    c.tool,
    c.source.kind === "mcp" ? c.source.id : null,
    personal,
    c.connectionId ?? null,
  );
  let review: FrozenReview | null = null;
  if (independent) {
    try {
      review = await prepareReview(tx, turn, {
        tool: c.tool,
        sourceKind: c.source.kind,
        sourceId: c.source.id,
        target: c.source.target,
        args: c.args,
        requesterDecides,
        account: authority.binding,
      });
    } catch (error) {
      if (error instanceof HttpError) return refused("policy_changed");
      throw error;
    }
    if (!review) return refused("policy_changed");
  }
  const fallback =
    extra?.kind === "ordinary"
      ? sha256Hex(JSON.stringify(["inventory.once", c.source.id, authority.sourceEventId, authority.binding]))
      : authority.binding;
  const consentBinding = review ? reviewMarker(review) : (adaptive?.marker ?? fallback);
  // 07.26-16 (D-46): whose account runs the call is bound into the hash, read here exactly as `hashInput` reads it
  // (no input from the caller), so the grant lookup and the stored request use one value.
  const botAccount = await botAccountInUse(tx, {
    agentId: turn.agentId,
    sourceKind: c.source.kind,
    sourceId: c.source.id,
  });
  const tuple = {
    agentId: turn.agentId,
    requestedForUserId: turn.userId,
    conversationId: turn.conversationId,
    tool: c.tool,
    argumentsSha256,
    requesterDecides,
    botAccount,
    apiVersion: await apiApprovalVersion(tx, {
      sourceKind: c.source.kind,
      sourceId: c.source.id,
      tool: c.tool,
    }),
  };
  const hash = actionHash(
    TOOL_CALL_KIND,
    toolCallHashTuple({ ...tuple, consentBinding, connectionId: c.connectionId ?? null }),
  );
  if (expected.pinned && expected.pinned.hash !== hash) return refused("policy_changed");
  // Only a pre-upgrade grant that has no account atom may be spent on the current default.
  const legacyAccountlessGrant =
    !review && c.connectionId && c.defaultAccount && !botAccount
      ? actionHash(TOOL_CALL_KIND, toolCallHashTuple(tuple))
      : null;
  const toolCallId =
    c.toolCallId && c.toolCallId.length >= 1 && c.toolCallId.length <= 200 ? c.toolCallId : null;

  // 4. Serialise everything about this action (and this retry) in the organization: concurrent identical calls create
  //    one request, concurrent re-runs consume once (Pitfall 4). Always retry key first, then the hash.
  if (toolCallId) await lockKey(tx, `tool.call:${organizationId}:${turn.eventId}:${toolCallId}`);
  await lockKey(tx, `tool.call:${organizationId}:${hash}`);

  // An explicit refusal also survives a change of policy or connection. A person said no to exactly this in the last 24 h: no new card.
  const [denied] = await tx
    .select({ decidedBy: approvalRequests.decidedBy, note: approvalRequests.decisionNote })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(toolCallApprovals.agentId, turn.agentId),
        eq(toolCallApprovals.requestedForUserId, turn.userId),
        eq(toolCallApprovals.conversationId, turn.conversationId),
        eq(toolCallApprovals.tool, c.tool),
        eq(toolCallApprovals.argumentsSha256, argumentsSha256),
        eq(approvalRequests.status, "denied"),
        sql`${approvalRequests.decidedAt} > now() - make_interval(secs => ${DENIED_SUPPRESS_SECS})`,
      ),
    )
    .orderBy(desc(approvalRequests.decidedAt))
    .limit(1);
  // ADR-0150: the person already asked for this in the chat. Their newer word also replaces an earlier no: a denial
  // after the message withdraws it (`proveConsent`).
  const asksNow = (mode: string | undefined) =>
    mode === "always" || (mode === "when_tainted" && turn.tainted);
  const permitted = await chatPermission(
    tx,
    turn,
    { tool: c.tool, args: c.args, source: c.source, connectionId: c.connectionId ?? null, argumentsSha256 },
    !!(
      (policyRule &&
        (policyRule.quorumRules?.length || asksNow(policyRule.mode) || asksNow(policyRule.requesterMode))) ||
      personal?.preference === "ask" ||
      schedule ||
      extra ||
      review ||
      expected.pinned
    ),
  );
  // ADR-0151: what this run says goes to a colleague, so it learns that its owner refused and never their note.
  const noNote = review || adaptive || turn.originKind === "person_request";
  if (denied && !permitted) return noNote ? refused("approval_denied") : deniedBy(tx, denied);

  if (
    adaptive &&
    !adaptive.returning &&
    deps.core &&
    c.inventory &&
    !review &&
    !requesterDecides &&
    !botAccount
  ) {
    const reserve = await prepareAdaptiveReservation(deps.core, tx, turn, c, adaptive, hash);
    if (reserve) return { kind: "automatic", reserve };
  }

  const eligible =
    !extra && !review && !requesterDecides && (await mayRemember(tx, authority, c.tool, c.args, hash));

  // 5. An approved, unused grant for exactly this action, still inside its use window: consumed once, here.
  const [grant] = await tx
    .select({ id: approvalRequests.id, actionHash: approvalRequests.actionHash })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(toolCallApprovals.actionHash, approvalRequests.actionHash),
        or(
          eq(approvalRequests.actionHash, hash),
          legacyAccountlessGrant
            ? and(
                isNull(toolCallApprovals.connectionId),
                isNull(toolCallApprovals.consentBinding),
                eq(approvalRequests.actionHash, legacyAccountlessGrant),
              )
            : undefined,
        ),
        turn.privateKind === "helper"
          ? expected.pinned
            ? eq(approvalRequests.id, expected.pinned.id)
            : sql`false`
          : undefined,
        eq(approvalRequests.status, "approved"),
        isNull(approvalRequests.consumedAt),
        sql`${approvalRequests.decidedAt} + make_interval(secs => ${GRANT_USE_SECS}) > now()`,
        sql`${approvalRequests.expiresAt} > now()`,
      ),
    )
    .orderBy(desc(sql`${approvalRequests.actionHash}=${hash}`), desc(approvalRequests.decidedAt))
    .limit(1);
  if (adaptive && (grant || adaptive.returning) && (!grant || grant.id !== adaptive.returning))
    return refused("policy_changed");
  if (grant && (await mayUseFirstGrant(tx, grant.id, authority, eligible))) {
    return { kind: "ready", id: grant.id, hash: grant.actionHash };
  }

  // A cancelled first dispatch cannot fall through to another form of preapproval. A new human turn
  // may ask for its own review immediately, even while the original one-use window is still open.
  if (grant && authority.sourceEventId !== turn.eventId) return refused("policy_changed");

  if (eligible) {
    const automationId = mayUseScheduled(schedule, authority);
    if (automationId) return { kind: "scheduled", automationId };
    const consent = await findConsent(tx, authority, hash);
    if (consent) return { kind: "consent", ...consent };
    if (authority.connector?.personalAllow && c.source.id)
      return { kind: "preference", serverId: c.source.id };
  }

  if (expected.pinned) return refused("approval_used");

  // The source of a review is followed only while its grant is live. Once applied, the
  // rerun has its own event ID in the hash. Its immutable claim still proves an exact
  // replay. Use that evidence only to refuse, never to revive the original authority.
  const [usedHere] = await tx
    .select({ id: agentToolCalls.id })
    .from(agentToolCalls)
    .innerJoin(approvalRequests, eq(approvalRequests.id, agentToolCalls.approvalId))
    .leftJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(agentToolCalls.eventId, turn.eventId),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        or(
          eq(approvalRequests.actionHash, hash),
          review
            ? and(
                eq(approvalRequests.cardMessageId, turn.messageId),
                isNotNull(approvalRequests.consumedAt),
                eq(agentToolCalls.agentId, turn.agentId),
                eq(agentToolCalls.userId, turn.userId),
                eq(agentToolCalls.decision, "allowed"),
                eq(toolCallApprovals.tool, c.tool),
                eq(toolCallApprovals.argumentsSha256, argumentsSha256),
              )
            : undefined,
        ),
      ),
    )
    .limit(1);
  if (usedHere) return refused("approval_used");

  // 7. A one-time grant of exactly this action was just used (by another turn, e.g. a concurrent re-run): still inside its use
  //    window it is "used", not a reason for a second card. After the window the action may be asked for again.
  const [justUsed] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .leftJoin(approvalConsents, eq(approvalConsents.approvalId, approvalRequests.id))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(toolCallApprovals.actionHash, hash),
        isNull(approvalConsents.id),
        eq(approvalRequests.status, "applied"),
        sql`${approvalRequests.decidedAt} + make_interval(secs => ${GRANT_USE_SECS}) > now()`,
      ),
    )
    .limit(1);
  if (justUsed) return refused("approval_used");

  const requesterName = (await memberName(tx, turn.userId)) ?? "Former member";
  const required = async (approvalId: string, created: boolean): Promise<ApprovalOutcome> => ({
    kind: "required",
    approvalId,
    created,
    waitingFor:
      review || adaptive
        ? "the required reviewers"
        : await waitingForOf(tx, { requestedForUserId: turn.userId }, rule),
    requesterName,
  });

  // 8. A client retry of the same call (same event and tool call id) is answered by the request it made, whatever
  //    the arguments of the retry (the first one wins).
  if (toolCallId) {
    const [retry] = await tx
      .select({
        id: approvalRequests.id,
        status: approvalRequests.status,
        actionHash: approvalRequests.actionHash,
        live: sql<boolean>`${approvalRequests.expiresAt} > now()`,
        decidedBy: approvalRequests.decidedBy,
        note: approvalRequests.decisionNote,
      })
      .from(toolCallApprovals)
      .innerJoin(approvalRequests, eq(approvalRequests.resourceId, toolCallApprovals.id))
      .where(
        and(
          eq(approvalRequests.kind, TOOL_CALL_KIND),
          eq(toolCallApprovals.eventId, turn.eventId),
          eq(toolCallApprovals.toolCallId, toolCallId),
        ),
      )
      .limit(1);
    if (retry) {
      if ((adaptive || review) && retry.actionHash !== hash) return refused("policy_changed");
      if (retry.status === "pending" && retry.live) return required(retry.id, false);
      return retry.status === "denied"
        ? noNote
          ? refused("approval_denied")
          : deniedBy(tx, retry)
        : refused("approval_used");
    }
  }

  // 9. The same action already waits for a person: no second card.
  if (expected.ordinal >= 5) return refused("policy_changed");
  const [pending] = await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(toolCallApprovals.actionHash, hash),
        eq(approvalRequests.status, "pending"),
        gt(approvalRequests.expiresAt, sql`now()`),
      ),
    )
    .orderBy(desc(approvalRequests.createdAt))
    .limit(1);
  if (pending) {
    if (permitted && (await deps.approvals.decideConsented(tx, pending.id, permitted)))
      return { kind: "ready", id: pending.id, hash };
    return required(pending.id, false);
  }

  // 11. At most 5 pending per (agent, requester).
  const [open] = await tx
    .select({ n: count() })
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(approvalRequests.requestedByAgentId, turn.agentId),
        eq(approvalRequests.requestedForUserId, turn.userId),
        eq(approvalRequests.status, "pending"),
        gt(approvalRequests.expiresAt, sql`now()`),
      ),
    );
  if (!permitted && (open?.n ?? 0) >= TOOL_APPROVAL_LIMITS.pendingPerRequester)
    return refused("too_many_pending");

  // 12. One stored action and one request with its card, replying to the human's message (in its thread, if any).
  const [asked] = await tx
    .select({ threadId: messages.threadId })
    .from(messages)
    .where(eq(messages.id, turn.messageId))
    .limit(1);
  const [stored] = await tx
    .insert(toolCallApprovals)
    .values({
      organizationId,
      agentId: turn.agentId,
      requestedForUserId: turn.userId,
      conversationId: turn.conversationId,
      threadRootMessageId: asked?.threadId ?? null,
      eventId: turn.eventId,
      toolCallId,
      tool: c.tool,
      sourceKind: c.source.kind,
      sourceId: c.source.id,
      target: c.source.target ? c.source.target.slice(0, 255) : null,
      argumentsCanonical: canonical,
      connectionId: c.connectionId ?? null,
      argumentsSha256,
      actionHash: hash,
      tainted: turn.tainted,
      consentBinding,
      policyId: rule.policyId ?? null,
      requesterDecides,
    })
    .returning({ id: toolCallApprovals.id });
  if (!stored) throw new Error("tool call approval insert returned no row");
  // A prediction has no execution path. It is attached only when a real pending request is created.
  const shadowReason = await predictApproval(
    tx,
    { agentId: turn.agentId, userId: turn.userId, tool: c.tool },
    !eligible || personal?.preference === "ask" || !authority.connector?.scopes.length,
  );
  const request = await deps.approvals.request(tx, {
    ...(review ? { beforeHash: (current: Tx, row: ApprovalRow) => freezeReview(current, row, review) } : {}),
    ...(adaptive
      ? {
          beforeHash: async (current: Tx, row: ApprovalRow) => {
            await predictAdaptive(current, row, adaptive.row.id, adaptive.occurrence);
          },
        }
      : {}),
    shadowReason,
    kind: TOOL_CALL_KIND,
    resourceId: stored.id,
    requestedByAgentId: turn.agentId,
    requestedForUserId: turn.userId,
    eventId: turn.eventId,
    ...(c.pendingTtlMs !== undefined ? { ttlMs: c.pendingTtlMs } : {}),
    ...(permitted ? { consent: permitted } : {}),
    card: {
      agentId: turn.agentId,
      conversationId: turn.conversationId,
      inReplyToMessageId: turn.messageId,
      threadRootMessageId: asked?.threadId ?? null,
    },
  });
  if (request.actionHash !== hash) throw new Error("tool call approval hash mismatch");
  if (request.consented) return { kind: "ready", id: request.id, hash };
  return required(request.id, true);
}

/**
 * 07.8-14 (D-13, P-18): the stored arguments of every approved, unused grant of `tool` for this bot, requester and
 * conversation that is still inside its use window. A browser action whose navigation the site lock stopped is approved
 * with its arguments plus the host it may reach (`navigateTo`); the bot's re-run repeats the action alone, so its route
 * finds that grant here and asks `approvalForCall` with exactly the stored arguments (the hash decides; nothing is
 * consumed here). Read in the caller's tenant transaction (RLS).
 */
export async function usableGrantArgs(
  tx: Tx,
  p: { agentId: string; requestedForUserId: string; conversationId: string; tool: string },
): Promise<Record<string, unknown>[]> {
  const rows = await tx
    .select({ argumentsCanonical: toolCallApprovals.argumentsCanonical })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(approvalRequests.actionHash, toolCallApprovals.actionHash),
        eq(approvalRequests.status, "approved"),
        isNull(approvalRequests.consumedAt),
        sql`${approvalRequests.decidedAt} + make_interval(secs => ${GRANT_USE_SECS}) > now()`,
        sql`${approvalRequests.expiresAt} > now()`,
        eq(toolCallApprovals.agentId, p.agentId),
        eq(toolCallApprovals.requestedForUserId, p.requestedForUserId),
        eq(toolCallApprovals.conversationId, p.conversationId),
        eq(toolCallApprovals.tool, p.tool),
      ),
    )
    .orderBy(desc(approvalRequests.decidedAt))
    .limit(20);
  return rows.map((r) => parseArgs(r));
}

/** Only a live grant and its exact share can add a connector operation to a re-run delivered
 * inside another person's decision transaction. No account lookup under the approver's lens.
 * The proxy still selects the bound account and consumes the grant as the requester. */
export async function sharedConnectorGrant(
  tx: Tx,
  p: { agentId: string; userId: string; messageId: string; conversationId: string; judgedId: string },
): Promise<{ serverId: string; tool: string } | null> {
  const actor = tenantOf(tx).userId;
  if (!actor || actor === p.userId) return null;
  const [grant] = await tx
    .select({ serverId: toolCallApprovals.sourceId, tool: toolCallApprovals.tool })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .innerJoin(memberAccountShares, eq(memberAccountShares.resourceId, toolCallApprovals.connectionId))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(approvalRequests.mode, "grant"),
        eq(approvalRequests.actionHash, toolCallApprovals.actionHash),
        eq(approvalRequests.status, "approved"),
        eq(approvalRequests.cardMessageId, p.messageId),
        eq(approvalRequests.decidedBy, actor),
        eq(approvalRequests.requestedByAgentId, p.agentId),
        eq(approvalRequests.requestedForUserId, p.userId),
        isNull(approvalRequests.consumedAt),
        sql`${approvalRequests.decidedAt} + make_interval(secs => ${GRANT_USE_SECS}) > now()`,
        sql`${approvalRequests.expiresAt} > now()`,
        eq(toolCallApprovals.agentId, p.agentId),
        eq(toolCallApprovals.requestedForUserId, p.userId),
        eq(toolCallApprovals.conversationId, p.conversationId),
        eq(toolCallApprovals.sourceKind, "mcp"),
        eq(memberAccountShares.resourceKind, "connector"),
        eq(memberAccountShares.userId, p.userId),
        eq(memberAccountShares.conversationId, p.judgedId),
        isNull(memberAccountShares.revokedAt),
      ),
    )
    .limit(1);
  return grant?.serverId ? { serverId: grant.serverId, tool: grant.tool } : null;
}

/**
 * 07.40 review MD-01: the organization-held shared account (company, team or named people) that a live grant of this
 * re-run is bound to, when the turn is delivered inside another person's decision transaction (the approver's lens
 * reads no offers for the asker). Only the approver of that exact card, only an unconsumed grant inside its use window,
 * and only an account whose audience still holds the asker (`accountInAudience`, the server's own audience included).
 * The conversation rule still applies on top; the proxy re-resolves and consumes the grant as the requester.
 */
export async function sharedAccountGrant(
  tx: Tx,
  p: { agentId: string; userId: string; messageId: string; conversationId: string },
): Promise<{
  serverId: string;
  tool: string;
  account: { accountId: string; custody: "org"; audienceKind: "company" | "units" | "people" };
} | null> {
  const actor = tenantOf(tx).userId;
  if (!actor || actor === p.userId) return null;
  const [grant] = await tx
    .select({
      serverId: toolCallApprovals.sourceId,
      tool: toolCallApprovals.tool,
      accountId: connectorAccounts.id,
      audienceKind: connectorAccounts.audienceKind,
    })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .innerJoin(
      connectorAccounts,
      and(
        eq(connectorAccounts.id, toolCallApprovals.connectionId),
        eq(connectorAccounts.organizationId, toolCallApprovals.organizationId),
      ),
    )
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(approvalRequests.mode, "grant"),
        eq(approvalRequests.actionHash, toolCallApprovals.actionHash),
        eq(approvalRequests.status, "approved"),
        eq(approvalRequests.cardMessageId, p.messageId),
        eq(approvalRequests.decidedBy, actor),
        eq(approvalRequests.requestedByAgentId, p.agentId),
        eq(approvalRequests.requestedForUserId, p.userId),
        isNull(approvalRequests.consumedAt),
        sql`${approvalRequests.decidedAt} + make_interval(secs => ${GRANT_USE_SECS}) > now()`,
        sql`${approvalRequests.expiresAt} > now()`,
        eq(toolCallApprovals.agentId, p.agentId),
        eq(toolCallApprovals.requestedForUserId, p.userId),
        eq(toolCallApprovals.conversationId, p.conversationId),
        eq(toolCallApprovals.sourceKind, "mcp"),
        eq(connectorAccounts.serverId, toolCallApprovals.sourceId),
        eq(connectorAccounts.custody, "org"),
        inArray(connectorAccounts.audienceKind, ["company", "units", "people"]),
        ne(connectorAccounts.status, "pending"),
      ),
    )
    .limit(1);
  if (!grant?.serverId) return null;
  if (!(await accountInAudience(tx, { accountId: grant.accountId, userId: p.userId }))) return null;
  const audienceKind = grant.audienceKind;
  if (audienceKind !== "company" && audienceKind !== "units" && audienceKind !== "people") return null;
  return {
    serverId: grant.serverId,
    tool: grant.tool,
    account: { accountId: grant.accountId, custody: "org", audienceKind },
  };
}

/** A grant is staged only for this claim transaction. A failed final check cannot be retried on the prepared value. */
export interface PreparedApproval {
  readonly outcome: ApprovalOutcome;
  /** Present only on the credential-free adapter. This cannot be consumed as a grant. */
  readonly reserveAdaptiveCall?: AdaptiveReservation;
  consume(tx: Tx): Promise<ApprovalOutcome>;
}
export async function prepareApprovalForCall(
  tx: Tx,
  deps: ApprovalForCallDeps,
  c: ApprovalForCallInput,
): Promise<PreparedApproval> {
  const result = await evaluateApproval(tx, deps, c);
  const outcome: ApprovalOutcome =
    result.kind === "ready"
      ? { kind: "grant", approvalId: result.id }
      : result.kind === "automatic"
        ? { kind: "none" }
        : result;
  let spent = false;
  return {
    outcome,
    ...(result.kind === "automatic" ? { reserveAdaptiveCall: result.reserve } : {}),
    async consume(current) {
      if (result.kind === "automatic") return refused("policy_changed");
      if (current !== tx || spent) return refused("approval_used");
      spent = true;
      if (result.kind !== "ready") return outcome;
      const used = await deps.approvals.consumeGrant(tx, {
        id: result.id,
        kind: TOOL_CALL_KIND,
        actionHash: result.hash,
      });
      return used.ok ? outcome : refused("approval_used");
    },
  };
}
export async function approvalForCall(
  tx: Tx,
  deps: ApprovalForCallDeps,
  c: ApprovalForCallInput,
): Promise<ApprovalOutcome> {
  return (await prepareApprovalForCall(tx, deps, c)).consume(tx);
}
