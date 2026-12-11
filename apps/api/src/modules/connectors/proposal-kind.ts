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
import { connectorProposals, orgMembers, type Tx } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { createNoticeWriter } from "../../lib/notices";
import type { ApprovalKind, ApprovalRow } from "../approval";
import { orgResource, type PermissionService } from "../organization";

/**
 * The `connector.add` approval kind (07.26 D-28, D-47, D-58): a member's proposal of an MCP server, decided by the
 * people the resolver allows `mcp.manage`. It is a `server_apply` kind whose `apply` only records the decision: the
 * server itself is created by the proposal's approve route (`createMcpServer` with the pinned URL, after a fresh
 * passing test), which stages its id on the proposal BEFORE deciding. The generic decision route stages nothing, so
 * an approval there ends `failed` with `test_required` and creates nothing.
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
  directory: "Checked by OCW",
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

// ---------------------------------------------------------------- the kind

export function createConnectorAddKind(deps: { core: Core; perms: PermissionService }): ApprovalKind {
  const { core, perms } = deps;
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
      return [p.id, p.urlKey, p.proposerUserId];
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
        { label: "What OCW saw", value: hintSentence(storedHint(p.authHint) ?? undefined) },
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
      await notices().write(tx, {
        userId: proposer,
        kind: "connector.approved",
        title: composeNoticeTitle("connector.approved", { host: hostOfUrl(p.url) }),
        link: { kind: "connector", serverId },
        dedupeKey: `connector.approved:${p.id}`,
      });
      await core.realtime.appendEvent(tx, `user:${proposer}`, EventTypes.connectorProposalUpdated, {
        proposalId: p.id,
      });
      return { ok: true };
    },
  };
}
