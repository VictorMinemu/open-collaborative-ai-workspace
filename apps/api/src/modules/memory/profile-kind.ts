import {
  MEMORY_LIMITS,
  type MemoryFile,
  PROFILE_FILE_NAME,
  PROFILE_SECTIONS,
  parseProfileMarkdown,
} from "@ocw/contracts";
import { agents, orgMembers, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, HttpError } from "../../lib/errors";
import { completeOnboarding } from "../agent";
import type { ApplyResult, ApprovalKind, ApprovalRow } from "../approval";
import { type MemoryActor, proposalExists } from "./access";
import { headlineTags, loadProposal, MEMORY_PROPOSAL_RESOURCE, type ProposalRow } from "./approval-kind";
import { lockMemoryScope, type WriteFileOp } from "./files";
import { checkProfileText } from "./profile";

/**
 * Phase 07.26 (D-06, D-07, D-47, D-54, D-56; AGS4-01): the `memory.profile` approval kind, a personal agent's proposal
 * of its owner's `PROFILE.md`. Decided only by that owner (never an admin), shown as a platform-owned `profile` card with
 * no in-place Approve (D-61: the person saves it from the card's own Save, `POST /memory/profile-proposals/:id/save`,
 * which closes the request through `approvals.applyOwn`). When it is approved through the generic path, the file is
 * written AS THE OWNER (`{ kind: "user" }`, D-54), never as an `approved` agent write.
 *
 * Every hook reads the stored proposal (`memory_proposals`, immutable) through the transaction's lens: a personal
 * proposal is visible only to its owner (RLS), so for anyone else it reads as missing.
 */

export const MEMORY_PROFILE = "memory.profile";
const TTL_MS = MEMORY_LIMITS.proposalTtlDays * 24 * 60 * 60 * 1000;
const GONE_COPY = "This profile proposal no longer exists.";

export interface MemoryProfileKindDeps {
  core: Core;
  files: {
    writeFile(tx: Tx, actor: MemoryActor, op: WriteFileOp): Promise<MemoryFile | null>;
    changeTopics(tx: Tx, scopeId: string, path: string): Promise<string[]>;
  };
}

/** The personal agent that asked, when it is still a personal agent of the person the proposal was made for. */
async function ownAgent(tx: Tx, p: Pick<ProposalRow, "requestedByAgentId" | "requestedForUserId">) {
  if (!p.requestedByAgentId || !p.requestedForUserId) return null;
  const [bot] = await tx
    .select({
      name: agents.name,
      scope: agents.scope,
      ownerUserId: agents.ownerUserId,
      deletedAt: agents.deletedAt,
    })
    .from(agents)
    .where(eq(agents.id, p.requestedByAgentId))
    .limit(1);
  if (
    !bot ||
    bot.deletedAt !== null ||
    bot.scope !== "personal" ||
    bot.ownerUserId !== p.requestedForUserId
  ) {
    return null;
  }
  return bot;
}

export async function agentNameOf(tx: Tx, agentId: string | null): Promise<string> {
  if (!agentId) return "Deleted bot";
  const [bot] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1);
  return bot?.name ?? "Deleted bot";
}

export async function personNameOf(tx: Tx, userId: string | null): Promise<string> {
  if (!userId) return "Former member";
  const [person] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, userId))
    .limit(1);
  return person?.name ?? "Former member";
}

/**
 * Why the agent that asked can no longer have its proposal applied (the `memory.write` rule, approval-kind.ts): a
 * deleted bot, or one turned off since it asked. Null = it may.
 */
export async function requesterBlock(
  tx: Tx,
  row: Pick<ApprovalRow, "requestedByAgentId">,
): Promise<"bot_deleted" | "bot_disabled" | null> {
  if (!row.requestedByAgentId) return null;
  const [bot] = await tx
    .select({ status: agents.status, deletedAt: agents.deletedAt })
    .from(agents)
    .where(eq(agents.id, row.requestedByAgentId))
    .limit(1);
  if (!bot || bot.deletedAt !== null) return "bot_deleted";
  return bot.status === "disabled" ? "bot_disabled" : null;
}

/** How many of the fixed sections the proposed profile has. */
export function sectionCount(content: string): number {
  const { sections } = parseProfileMarkdown(content);
  return PROFILE_SECTIONS.filter((s) => sections[s.key] !== undefined).length;
}

/**
 * Writes the profile as its owner (D-54: the actor is always the person, never an `approved` agent write) and records
 * the save: `memory.profile_saved` (ids, the version and whether the person edited it; never the text) and the end of
 * the onboarding interview of (agent, owner). `create` without a live file (`baseVersion` null), else `update` on it.
 */
export async function writeProfileAsOwner(
  tx: Tx,
  deps: MemoryProfileKindDeps,
  a: {
    agentId: string | null;
    owner: { kind: "user"; userId: string };
    scopeId: string;
    fileId: string | null;
    baseVersion: number | null;
    content: string;
    edited: boolean;
    review?: boolean;
  },
): Promise<MemoryFile> {
  const ownerUserId = a.owner.userId;
  const op: WriteFileOp =
    a.fileId === null || a.baseVersion === null
      ? { op: "create", scopeId: a.scopeId, path: PROFILE_FILE_NAME, content: a.content }
      : { op: "update", fileId: a.fileId, content: a.content, expectedVersion: a.baseVersion };
  const file = await deps.files.writeFile(tx, a.owner, op);
  if (!file) throw new Error("profile write returned no file");
  const { agentId } = a;
  await deps.core.audit.record(tx, {
    action: "memory.profile_saved",
    actorKind: "user",
    actorId: ownerUserId,
    userId: ownerUserId,
    ...(agentId ? { agentId } : {}),
    resourceType: "memory_file",
    resourceId: file.id,
    metadata: { agentId, scopeId: file.scopeId, version: file.version, edited: a.edited },
  });
  if (agentId && !a.review) await completeOnboarding(tx, deps.core, { agentId, ownerUserId });
  return file;
}

export async function styleReviewAllowed(tx: Tx, core: Core, row: ApprovalRow, p: ProposalRow, lock = false) {
  if (!p.growthSuggestionId) return true;
  if (
    !p.requestedForUserId ||
    row.requestedForUserId !== p.requestedForUserId ||
    !p.requestedByAgentId ||
    !p.conversationId ||
    p.tainted ||
    !["pending", "approved"].includes(row.status)
  )
    return false;
  const binding = await core.growthGuard?.binding(
    tx,
    {
      suggestionId: p.growthSuggestionId,
      ownerUserId: p.requestedForUserId,
      action: "style",
      approvalRequestId: row.id,
    },
    lock,
  );
  if (!binding || binding.agentId !== p.requestedByAgentId) return false;
  if (lock) await lockMemoryScope(tx, p.scopeId);
  const files = await tx.execute<{ id: string; version: number; outside: boolean }>(sql`
 select f.id,f.version, f.outside_content or exists(select from app.memory_file_revisions r where r.file_id=f.id and r.outside_content) as outside
 from app.memory_files f where f.scope_id=${p.scopeId} and lower(f.path)=lower(${PROFILE_FILE_NAME}) and f.deleted_at is null`);
  const live = files.rows[0];
  return !live?.outside && (live?.id ?? null) === p.fileId && (live?.version ?? null) === p.baseVersion;
}

export function createMemoryProfileKind(deps: MemoryProfileKindDeps): ApprovalKind {
  const kind: ApprovalKind = {
    kind: MEMORY_PROFILE,
    mode: "server_apply",
    resourceType: MEMORY_PROPOSAL_RESOURCE,
    ttlMs: TTL_MS,

    async sameAction(tx, row) {
      const p = await loadProposal(tx, row);
      return p && !p.growthSuggestionId ? [p.scopeId, p.baseVersion, p.content, p.reason] : [row.id];
    },
    async hashInput(tx, row) {
      const p = await loadProposal(tx, row);
      if (!p) throw conflict(GONE_COPY, "scope_gone");
      const review =
        p.growthSuggestionId && p.requestedForUserId
          ? await deps.core.growthGuard?.binding(
              tx,
              { ownerUserId: p.requestedForUserId, suggestionId: p.growthSuggestionId, action: "style" },
              false,
            )
          : null;
      if (p.growthSuggestionId && (!review || review.agentId !== p.requestedByAgentId))
        throw conflict(GONE_COPY, "scope_gone");
      // The suggested name (`reason`) is bound into the hash with the text: a decision covers both.
      return [
        "memory.profile",
        p.id,
        p.requestedByAgentId ?? null,
        p.requestedForUserId ?? null,
        p.scopeId,
        p.baseVersion ?? null,
        sha256Hex(p.content),
        p.reason ?? null,
        ...(review
          ? [
              "memory-growth-v1",
              p.growthSuggestionId,
              review.runId,
              review.digest,
              p.conversationId,
              p.fileId,
            ]
          : []),
      ];
    },

    // D-06: only the person the profile is about, and only for their own personal agent (admins never).
    async canDecide(tx, deciderUserId, row) {
      if (row.requestedForUserId !== deciderUserId) return false;
      const p = await loadProposal(tx, row);
      if (!p || p.requestedForUserId !== deciderUserId) return false;
      return (await ownAgent(tx, p)) !== null && (await styleReviewAllowed(tx, deps.core, row, p));
    },

    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },

    async gone(tx, row) {
      if (await deps.core.growthGuard?.closed(tx, row.id)) return "memory_review_closed";
      if ((await requesterBlock(tx, row)) === "bot_deleted") return "bot_deleted";
      return (await proposalExists(tx, row)) ? null : "scope_gone";
    },

    async isPrivate() {
      return true;
    },

    async view(tx, row) {
      const p = await loadProposal(tx, row);
      if (!p || !(await styleReviewAllowed(tx, deps.core, row, p)))
        return { type: "fields", title: GONE_COPY, fields: [{ label: "Result", value: "scope_gone" }] };
      const agent = await agentNameOf(tx, p.requestedByAgentId);
      // Never the section text: the person reads it on the card itself (their own per-viewer view).
      return {
        type: "fields",
        title: `Your profile for ${agent}`.slice(0, 200),
        fields: [
          { label: "Agent", value: agent },
          { label: "Sections", value: String(sectionCount(p.content)) },
          { label: "Suggested name", value: p.reason ?? "None" },
        ],
      };
    },

    async headline(tx, row) {
      const p = await loadProposal(tx, row);
      const agent = await agentNameOf(tx, p?.requestedByAgentId ?? row.requestedByAgentId);
      const person = await personNameOf(tx, p?.requestedForUserId ?? row.requestedForUserId);
      const requester = `${agent} for ${person}`.slice(0, 200);
      if (!p || !(await styleReviewAllowed(tx, deps.core, row, p)))
        return { title: GONE_COPY, context: null, requester: "Member", tags: [] };
      const n = sectionCount(p.content);
      const context = `${n} ${n === 1 ? "section" : "sections"}${p.reason ? ` · suggests the name «${p.reason}»` : ""}`;
      return {
        title: `Your profile for ${agent}`.slice(0, 200),
        context: context.slice(0, 120),
        requester,
        tags: headlineTags([], p.tainted),
      };
    },

    async card(tx, row) {
      const p = await loadProposal(tx, row);
      if (!p) throw conflict(GONE_COPY, "scope_gone");
      const agent = await agentNameOf(tx, p.requestedByAgentId);
      // The summary never holds profile text: card frames ride realtime to every reader of the conversation.
      return {
        card: {
          kind: "generic",
          title: p.growthSuggestionId ? "How to talk to you" : "This is what I understood",
          summary: `Your profile for ${agent}`,
          status: "pending",
          fields: [],
          actions: [],
        },
        cardKind: "profile",
        inlineDecision: false,
        warnings: p.tainted
          ? [`${agent} wrote this after reading outside content. Check every line before you save.`]
          : [],
      };
    },

    // The approval link carries `kind` and `expiresAt` (and no display: approving happens through Save, never here).
    async link() {
      return {};
    },

    async applyTopics(tx, row) {
      const p = await loadProposal(tx, row);
      if (!p) return [];
      const topics = await deps.files.changeTopics(tx, p.scopeId, p.path);
      const owner = p.requestedForUserId ? `user:${p.requestedForUserId}` : null;
      return owner && !topics.includes(owner) ? [...topics, owner] : topics;
    },

    async settled(tx, row) {
      const p = await loadProposal(tx, row);
      if (p?.growthSuggestionId)
        await deps.core.growthGuard?.settle(
          tx,
          p.growthSuggestionId,
          row.id,
          row.status === "denied" ? "declined" : "stale",
        );
    },
    async apply(tx, row): Promise<ApplyResult> {
      const p = await loadProposal(tx, row);
      if (!p?.requestedForUserId || !(await styleReviewAllowed(tx, deps.core, row, p, true)))
        return { ok: false, code: "scope_gone" };
      const blocked = await requesterBlock(tx, row);
      if (blocked) return { ok: false, code: blocked };
      // D-07: the same re-checks as the save route, before anything is written (a blocked card approved here fails).
      const check = checkProfileText(p.content);
      if (!check.ok) return { ok: false, code: check.code };
      try {
        await writeProfileAsOwner(tx, deps, {
          agentId: p.requestedByAgentId,
          owner: { kind: "user", userId: p.requestedForUserId },
          scopeId: p.scopeId,
          fileId: p.fileId,
          baseVersion: p.baseVersion,
          content: p.content,
          edited: false,
          review: !!p.growthSuggestionId,
        });
        if (p.growthSuggestionId)
          await deps.core.growthGuard?.settle(tx, p.growthSuggestionId, row.id, "applied");
        return { ok: true };
      } catch (err) {
        if (err instanceof HttpError) {
          return { ok: false, code: err.statusCode === 409 ? "stale_base" : err.code };
        }
        throw err;
      }
    },
  };
  return kind;
}
