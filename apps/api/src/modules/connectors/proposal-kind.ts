import {
  type ApprovalField,
  type ApprovalHeadline,
  type ApprovalTag,
  type ApprovalView,
  CONNECTOR_PROPOSAL_LIMITS,
  type ConnectorProposalAuthHint,
  composeNoticeTitle,
  EventTypes,
} from "@ocw/contracts";
import { approvalRequests, connectorProposals, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import type { ApprovalKind, ApprovalRow, ApprovalService } from "../approval";
import { audienceAtom, audienceInput, mcpServerUsable, serverAudience } from "../mcp";
import { orgResource, type PermissionService } from "../organization";

/**
 * The `connector.add` approval kind (07.26 D-28, D-47, D-58): a member's proposal of an MCP server, decided by the
 * people the resolver allows `mcp.manage`. It is a `server_apply` kind whose `apply` only records the decision: the
 * server itself is created by the proposal's approve route (`createMcpServer` with the pinned URL, after a fresh
 * passing test), which stages its id on the proposal BEFORE deciding. The generic decision route stages nothing, so
 * an approval there ends `failed` with `test_required` and creates nothing; `settled` then requests again, so the
 * proposal stays reviewable (07.26-29). A denial (the reject route or the generic decision) rejects the proposal in
 * `settled`; a withdrawn, expired or otherwise decided proposal closes its request through `gone`.
 *
 * `connector_proposals` is proposer-only for every session (D-58). The hooks read and write the row under the
 * proposer's lens (`withProposer`), and only once the primitive has authorised the decision through `canDecide`. No
 * card: the request is reviewed in the inbox and Settings (a future card must set `inlineDecision: false`).
 */

export const CONNECTOR_ADD = "connector.add";
export const CONNECTOR_PROPOSAL_RESOURCE = "connector_proposal";
const TTL_MS = CONNECTOR_PROPOSAL_LIMITS.days * 24 * 60 * 60 * 1000;

export type ProposalRow = typeof connectorProposals.$inferSelect;

// ---------------------------------------------------------------- the proposer lens (memory/access.ts:55-65)

/**
 * Runs `fn` with `app.user_id` set to the proposer (transaction-local), then restores the previous value, so the
 * RESTRICTIVE `connector_proposals_proposer_only` policy shows that proposer's rows. Called only for the proposer's own
 * actions (create), the discovery job, and a decision the resolver already allowed (the kind's hooks and the approve
 * route after `mcp.manage`). Never to browse someone else's proposals: admins read through the DEFINER lens.
 */
export async function withProposer<T>(tx: Tx, proposerUserId: string, fn: () => Promise<T>): Promise<T> {
  const res = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
  const previous = ((res.rows[0] as { uid: string | null } | undefined)?.uid ?? "") as string;
  if (previous === proposerUserId) return fn();
  await tx.execute(sql`select set_config('app.user_id', ${proposerUserId}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${previous}, true)`);
  }
}

/** The proposal behind a `connector.add` request, read under its proposer's lens; null when it is gone. */
export async function proposalOfRequest(tx: Tx, row: ApprovalRow): Promise<ProposalRow | null> {
  const proposer = row.requestedForUserId;
  if (!proposer) return null;
  return withProposer(tx, proposer, async () => {
    const [p] = await tx
      .select()
      .from(connectorProposals)
      .where(and(eq(connectorProposals.id, row.resourceId), eq(connectorProposals.proposerUserId, proposer)))
      .limit(1);
    return p ?? null;
  });
}

// ---------------------------------------------------------------- shared wording (UI-SPEC § 7.3-7.5)

/** The host a proposal shows (lowercase, no port): the contract's `ConnectorHost`. */
export function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/u, "");
  } catch {
    return "unknown";
  }
}

/** The discovery hint as one sentence for the admin (§ 7.4): hosts and counts only. */
export function hintSentence(hint: ConnectorProposalAuthHint | undefined): string {
  if (!hint) return "Still checking…";
  switch (hint.kind) {
    case "oauth":
      return `Asks for sign-in at ${hint.host} (OAuth).`;
    case "none":
      return `Answers without sign-in and lists ${hint.tools} tools.`;
    case "unreachable":
      return "Couldn't reach it when it was proposed.";
  }
}

/** The discovery chip of an inbox row (§ 7.3), at most 40 characters. */
function hintChip(hint: ConnectorProposalAuthHint | undefined): string {
  if (!hint) return "Checking…";
  switch (hint.kind) {
    case "oauth":
      return clip(`Sign-in · ${hint.host}`, 40);
    case "none":
      return `No sign-in · ${hint.tools} tools`;
    case "unreachable":
      return "Couldn't check it";
  }
}

const SOURCE_LABEL: Readonly<Record<ProposalRow["source"], string>> = {
  directory: "Checked by Tandem",
  registry: "Not reviewed",
  url: "From a URL",
};

/** `text` in at most `max` characters, ending in an ellipsis when it was cut. */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** The stored hint, kept only when it is one of the closed shapes. */
export function storedHint(raw: unknown): ConnectorProposalAuthHint {
  if (!raw || typeof raw !== "object") return null;
  const h = raw as { kind?: unknown; host?: unknown; tools?: unknown };
  if (h.kind === "unreachable") return { kind: "unreachable" };
  if (h.kind === "none" && typeof h.tools === "number") return { kind: "none", tools: h.tools };
  if (h.kind === "oauth" && typeof h.host === "string") return { kind: "oauth", host: h.host };
  return null;
}

/** Display names of these members (tenant RLS), by user id. */
export async function memberNames(tx: Tx, userIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ userId: orgMembers.userId, name: orgMembers.displayName })
    .from(orgMembers)
    .where(inArray(orgMembers.userId, ids));
  return new Map(rows.map((r) => [r.userId, r.name]));
}

const titleOf = (p: ProposalRow) => clip(`Add ${hostOfUrl(p.url)}?`, 200);

/** The people who decide (and hear about) proposals: the members the resolver allows `mcp.manage`, sorted. */
export function proposalDeciders(tx: Tx, perms: PermissionService): Promise<string[]> {
  return perms.usersAllowed(tx, {
    candidates: "members",
    permission: "mcp.manage",
    resourceFor: () => orgResource(),
  });
}

/**
 * Lock order of every proposal outcome (approve, reject, withdraw, expire), the order a decision already takes: the
 * `connector.add` request row first (`approvals.decide` locks it), then the `user:` streams the outcome appends to
 * (the proposer and the deciders, ascending, before the first append), then the proposal row.
 */
export async function lockRequestRow(tx: Tx, requestId: string | null): Promise<void> {
  if (!requestId) return;
  await tx
    .select({ id: approvalRequests.id })
    .from(approvalRequests)
    .where(eq(approvalRequests.id, requestId))
    .for("update");
}

/** Locks the `user:` streams of a proposal's outcome: its proposer, these deciders and anyone else named, ascending. */
export async function lockOutcomeStreams(core: Core, tx: Tx, userIds: readonly string[]): Promise<void> {
  await core.realtime.lockStreams(
    tx,
    [...new Set(userIds)].sort().map((id) => `user:${id}`),
  );
}

/**
 * Records a rejection (D-28) of a pending proposal: status `rejected` with the reason (≤ 280, plain text), decided by
 * `deciderUserId`; audit `connector.rejected { proposalId }` (never the reason), the proposer's `connector.rejected`
 * notice (the reason as its body) and `connector_proposal.updated` on their stream. Written under the proposer's lens,
 * only once a decider was allowed (`canDecide` or the reject route's resolver check); false when it was no longer
 * pending (nothing written). The caller holds the outcome's locks (`lockOutcomeStreams`).
 */
export async function recordRejection(
  core: Core,
  tx: Tx,
  p: ProposalRow,
  input: { deciderUserId: string; reason: string | null },
): Promise<boolean> {
  const reason = input.reason?.trim().slice(0, CONNECTOR_PROPOSAL_LIMITS.notes) || null;
  const updated = await withProposer(tx, p.proposerUserId, () =>
    tx
      .update(connectorProposals)
      .set({
        status: "rejected",
        reason,
        decidedBy: input.deciderUserId,
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
      })
      .where(and(eq(connectorProposals.id, p.id), eq(connectorProposals.status, "pending")))
      .returning({ id: connectorProposals.id }),
  );
  if (updated.length === 0) return false;
  await core.audit.record(tx, {
    action: "connector.rejected",
    resourceType: CONNECTOR_PROPOSAL_RESOURCE,
    resourceId: p.id,
    metadata: { proposalId: p.id },
  });
  await (core.notices ?? createNoticeWriter(core)).write(tx, {
    userId: p.proposerUserId,
    kind: "connector.rejected",
    title: composeNoticeTitle("connector.rejected", { host: hostOfUrl(p.url) }),
    body: reason,
    link: { kind: "connector_proposal", proposalId: p.id },
    dedupeKey: `connector.rejected:${p.id}`,
  });
  await core.realtime.appendEvent(tx, `user:${p.proposerUserId}`, EventTypes.connectorProposalUpdated, {
    proposalId: p.id,
  });
  return true;
}

/**
 * A fresh `connector.add` request for a pending proposal whose request was closed without a decision on it (a
 * generic approval without a test, D-47): made for the proposer, by no agent, expiring with the proposal (never
 * later), stored on the proposal. No notice: the admins were told when it was proposed.
 */
export async function requestAgain(
  tx: Tx,
  approvals: ApprovalService,
  p: ProposalRow,
): Promise<string | null> {
  const left = new Date(p.expiresAt).getTime() - Date.now();
  if (left <= 0) return null;
  const request = await approvals.request(tx, {
    kind: CONNECTOR_ADD,
    resourceId: p.id,
    requestedByAgentId: null,
    requestedForUserId: p.proposerUserId,
    eventId: null,
    ttlMs: left,
  });
  await withProposer(tx, p.proposerUserId, () =>
    tx
      .update(connectorProposals)
      .set({ approvalRequestId: request.id, updatedAt: sql`now()` })
      .where(and(eq(connectorProposals.id, p.id), eq(connectorProposals.status, "pending"))),
  );
  return request.id;
}

// ---------------------------------------------------------------- the kind

export function createConnectorAddKind(deps: {
  core: Core;
  perms: PermissionService;
  /** The service this kind is registered on (a generic approval without a test requests again through it). */
  approvals: ApprovalService;
}): ApprovalKind {
  const { core, perms, approvals } = deps;
  const notices = () => core.notices ?? createNoticeWriter(core);

  return {
    kind: CONNECTOR_ADD,
    mode: "server_apply",
    resourceType: CONNECTOR_PROPOSAL_RESOURCE,
    ttlMs: TTL_MS,

    // The proposal's identity and its pinned URL; never `server_id`, which the approve route stages before deciding.
    async hashInput(tx, row) {
      const p = await proposalOfRequest(tx, row);
      if (!p) throw conflict("This proposal no longer exists", "proposal_not_found");
      const tuple = [p.id, p.urlKey, p.proposerUserId];
      return p.serverId
        ? [...tuple, audienceAtom(audienceInput(await serverAudience(tx, p.serverId)))]
        : tuple;
    },

    async canDecide(tx, deciderUserId) {
      return (await perms.decide(tx, { kind: "user", userId: deciderUserId }, "mcp.manage", orgResource()))
        .allowed;
    },

    audience: (tx) => proposalDeciders(tx, perms),

    // The decision note may name the proposer's reasons: audited as its length only.
    isPrivate: async () => true,

    async applyTopics(_tx, row) {
      return row.requestedForUserId ? [`user:${row.requestedForUserId}`] : [];
    },

    async view(tx, row): Promise<ApprovalView> {
      const p = await proposalOfRequest(tx, row);
      if (!p) {
        return {
          type: "fields",
          title: "This proposal no longer exists",
          fields: [{ label: "Result", value: "proposal_not_found" }],
        };
      }
      const names = await memberNames(tx, [p.proposerUserId]);
      const fields: ApprovalField[] = [
        { label: "Address", value: clip(p.url, 500) },
        { label: "Proposed by", value: clip(names.get(p.proposerUserId) ?? "A member", 500) },
        {
          label: "Source",
          value: clip(
            p.source === "registry" && p.registryName
              ? `${SOURCE_LABEL.registry} · ${p.registryName}${p.registryVersion ? ` ${p.registryVersion}` : ""}`
              : SOURCE_LABEL[p.source],
            500,
          ),
        },
        { label: "What Tandem saw", value: hintSentence(storedHint(p.authHint) ?? undefined) },
      ];
      const note = p.note?.trim();
      if (note) fields.push({ label: "Why", value: clip(note, 500) });
      return { type: "fields", title: titleOf(p), fields };
    },

    async headline(tx, row): Promise<ApprovalHeadline> {
      const p = await proposalOfRequest(tx, row);
      if (!p) return { title: "This proposal no longer exists", context: null, requester: "", tags: [] };
      const name = (await memberNames(tx, [p.proposerUserId])).get(p.proposerUserId) ?? "A member";
      const tags: ApprovalTag[] = [
        { label: SOURCE_LABEL[p.source], tone: "neutral" },
        { label: hintChip(storedHint(p.authHint) ?? undefined), tone: "neutral" },
      ];
      return {
        title: titleOf(p),
        context: clip(`Proposed by ${name}`, 120),
        requester: clip(name, 200),
        tags,
      };
    },

    /**
     * Records an approval the approve route prepared: the server it created is staged on the proposal. Without one
     * (the generic decision route, or a stale staging) nothing is created and the request fails `test_required`.
     */
    async apply(tx, row, { deciderUserId }) {
      const proposer = row.requestedForUserId;
      const p = await proposalOfRequest(tx, row);
      if (!proposer || !p) return { ok: false, code: "proposal_not_found" };
      if (p.status !== "pending") return { ok: false, code: "already_decided" };
      if (!p.serverId) return { ok: false, code: "test_required" };
      const serverId = p.serverId;
      const updated = await withProposer(tx, proposer, () =>
        tx
          .update(connectorProposals)
          .set({ status: "approved", decidedBy: deciderUserId, decidedAt: sql`now()`, updatedAt: sql`now()` })
          .where(and(eq(connectorProposals.id, p.id), eq(connectorProposals.status, "pending")))
          .returning({ id: connectorProposals.id }),
      );
      if (updated.length === 0) return { ok: false, code: "already_decided" };
      await core.audit.record(tx, {
        action: "connector.approved",
        resourceType: CONNECTOR_PROPOSAL_RESOURCE,
        resourceId: p.id,
        metadata: { proposalId: p.id, serverId },
      });
      const available = await mcpServerUsable(tx, serverId, proposer);
      await notices().write(tx, {
        userId: proposer,
        kind: "connector.approved",
        title: available
          ? composeNoticeTitle("connector.approved", { host: hostOfUrl(p.url) })
          : "Your connector proposal was approved for another team.",
        ...(available ? { link: { kind: "connector" as const, serverId } } : {}),
        dedupeKey: `connector.approved:${p.id}`,
      });
      await core.realtime.appendEvent(tx, `user:${proposer}`, EventTypes.connectorProposalUpdated, {
        proposalId: p.id,
      });
      // The follow-up (the Connect card in the chat it came from, plan 28): ids only, once per proposal.
      await core.jobs.sendInTx(
        tx,
        "connector_proposal.approved",
        { organizationId: tenantOf(tx).organizationId, proposalId: p.id },
        { singletonKey: p.id },
      );
      return { ok: true };
    },

    /**
     * After a decision that left the request `denied` or `failed` (D-28, D-47), on the proposal's current request only:
     * a denial (the reject route, or the generic decision) rejects the proposal with the note as its reason; a generic
     * approval without a test (`test_required`) requests again, so the proposal stays reviewable.
     */
    async settled(tx, row, { deciderUserId }) {
      const p = await proposalOfRequest(tx, row);
      if (p?.status !== "pending" || p.approvalRequestId !== row.id) return;
      if (row.status === "denied") {
        await lockOutcomeStreams(core, tx, [
          p.proposerUserId,
          deciderUserId,
          ...(await proposalDeciders(tx, perms)),
        ]);
        await recordRejection(core, tx, p, { deciderUserId, reason: row.decisionNote });
      } else if (row.status === "failed" && row.resultCode === "test_required") {
        await requestAgain(tx, approvals, p);
      }
    },

    /** A request whose proposal was withdrawn, expired or decided elsewhere can never be applied again. */
    async gone(tx, row) {
      const p = await proposalOfRequest(tx, row);
      if (!p || p.status === "withdrawn") return "proposal_withdrawn";
      if (p.status === "expired") return "proposal_expired";
      if (p.approvalRequestId !== row.id) return "proposal_superseded";
      if (p.status !== "pending") return "already_decided";
      return null;
    },
  };
}
