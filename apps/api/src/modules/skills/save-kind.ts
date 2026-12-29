import { agents, orgMembers, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { type ApplyResult, type ApprovalKind, type ApprovalRow, actionHash } from "../approval";
import { draftChangedText } from "./changes";
import {
  blockingOf,
  closeSkillDraft,
  findingsOf,
  keptIsTrusted,
  loadSkillDraft,
  payloadOf,
  prepareStoredDraft,
  SKILL_SAVE_KIND,
  type SkillDraftRow,
  saveDraftAsVersion,
  skillDraftHash,
} from "./drafts";
import { growthDraftBinding, settleGrowthDraft } from "./growth-drafts";
import type { SkillsCtx } from "./index";
import { createPersonalSkill } from "./store";

export { SKILL_SAVE_KIND } from "./drafts";

/** A draft card waits as long as the draft itself (`STORE_SKILL_LIMITS.draftDays`, 14 days). */
const TTL_MS = 14 * 24 * 60 * 60 * 1000;

const GONE = "This skill draft is gone";
const gone = () => new HttpError(409, "skill_draft_gone", GONE);

/** The store's refusals a Save turns into a failed request (§ 3.4), never a throw. */
const STORE_REFUSALS: ReadonlySet<string> = new Set([
  "skill_cap_reached",
  "skill_name_taken",
  "skill_version_cap",
  "skill_not_maintainer",
  "skill_archived",
  "skill_not_found",
]);

async function agentNameOf(tx: Tx, agentId: string | null): Promise<string> {
  if (!agentId) return "Deleted bot";
  const [bot] = await tx.select({ name: agents.name }).from(agents).where(eq(agents.id, agentId)).limit(1);
  return bot?.name ?? "Deleted bot";
}

async function personNameOf(tx: Tx, userId: string | null): Promise<string> {
  if (!userId) return "Former member";
  const [person] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, userId))
    .limit(1);
  return person?.name ?? "Former member";
}

/** The request's draft, as the caller sees it: only its owner does (RLS owner pair), and only the request's own. */
async function draftOf(
  tx: Tx,
  ctx: SkillsCtx,
  row: ApprovalRow,
  lock = false,
): Promise<SkillDraftRow | null> {
  if (row.kind !== SKILL_SAVE_KIND || row.requestedForUserId === null) return null;
  const draft = await loadSkillDraft(tx, row.resourceId);
  if (!draft || draft.ownerUserId !== row.requestedForUserId) return null;
  if (
    draft.growthSuggestionId &&
    (draft.agentId !== row.requestedByAgentId ||
      (draft.approvalRequestId && draft.approvalRequestId !== row.id) ||
      !(await growthDraftBinding(tx, ctx, draft, lock)))
  )
    return null;
  return draft;
}

export async function checkEditedGrowthDraft(tx: Tx, ctx: SkillsCtx, d: SkillDraftRow, row: ApprovalRow) {
  if (!d.growthSuggestionId) return;
  if (
    !d.approvalRequestId ||
    d.approvalRequestId !== row.id ||
    d.id !== row.resourceId ||
    !(await growthDraftBinding(tx, ctx, d, true)) ||
    actionHash(SKILL_SAVE_KIND, await skillSaveKind(ctx).hashInput(tx, row)) !== row.actionHash
  )
    throw gone();
}

/** "New skill: {title}" / "Update to {title}" / "Your copy of {title}" (server-composed, never the agent's words). */
export function skillDraftCardTitle(
  draft: Pick<SkillDraftRow, "skillId" | "payload">,
  title: string,
): string {
  const copy = !draft.skillId && payloadOf(draft)?.keep;
  return (draft.skillId ? `Update to ${title}` : `${copy ? "Your copy of" : "New skill:"} ${title}`).slice(
    0,
    200,
  );
}

/**
 * `skill.save` [07.27-10, -25] (D-11, D-12, D-14): the Save of a `skill_draft` card, one-use and hash-bound to the
 * exact stored draft, decided only by the person the draft was made for (never an admin, never the agent) and applied
 * by the server. Never auto-approved: the approval service has no auto path for it.
 *
 * - `hashInput` reads the STORED draft (its payload hashed again), so any change of the payload after the card was
 *   posted makes the service answer its own 409 `approval_action_changed` before anything runs.
 * - `card`: the platform `skill_draft` card (`cardKind`), no inline Approve: Save and Discard decide the linked request
 *   through `POST /cards/:messageId/decision`; its exact view is the decider's own (`card-view.ts`), so the link says
 *   `display: "exact"`.
 */
export function skillSaveKind(ctx: SkillsCtx): ApprovalKind {
  return {
    kind: SKILL_SAVE_KIND,
    mode: "server_apply",
    resourceType: "skill_draft",
    ttlMs: TTL_MS,

    async gone(tx, row) {
      return (await ctx.core.growthGuard?.closed(tx, row.id)) ? "memory_review_closed" : null;
    },
    async sameAction(tx, row) {
      const draft = await draftOf(tx, ctx, row);
      const payload = draft ? payloadOf(draft) : null;
      return draft && payload && !draft.growthSuggestionId
        ? [draft.skillId, draft.baseVersionId, skillDraftHash(payload)]
        : [row.id];
    },
    /** ADR-0160: a change is judged by the lines it adds and removes, not by the skill around them. */
    async consentText(tx, row) {
      const draft = await draftOf(tx, ctx, row);
      const text = draft && (await draftChangedText(tx, ctx, draft));
      return text === null ? null : { text };
    },
    async hashInput(tx, row) {
      const draft = await draftOf(tx, ctx, row);
      const payload = draft ? payloadOf(draft) : null;
      if (!draft || !payload) throw gone();
      const review = draft.growthSuggestionId ? await growthDraftBinding(tx, ctx, draft) : null;
      if (draft.growthSuggestionId && !review) throw gone();
      return [
        SKILL_SAVE_KIND,
        draft.id,
        draft.ownerUserId,
        draft.agentId,
        draft.skillId ?? null,
        draft.baseVersionId ?? null,
        skillDraftHash(payload),
        ...(review
          ? ["memory-growth-v1", draft.growthSuggestionId, review.runId, review.digest, draft.conversationId]
          : []),
      ];
    },

    // D-14: only the person the draft was made for decides it (an admin never; the agent never).
    async canDecide(tx, deciderUserId, row) {
      if (row.requestedForUserId !== deciderUserId) return false;
      return (await draftOf(tx, ctx, row)) !== null;
    },

    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },

    async isPrivate() {
      return true;
    },

    async view(tx, row) {
      const draft = await draftOf(tx, ctx, row);
      const payload = draft ? payloadOf(draft) : null;
      if (!draft || !payload) return { type: "fields", title: GONE, fields: [] };
      // Never the body: the person reads it on the card itself (their own per-viewer view).
      return {
        type: "fields",
        title: skillDraftCardTitle(draft, payload.title),
        fields: [
          { label: "Name", value: payload.name },
          { label: "Files", value: String(payload.files.length + 1) },
        ],
      };
    },

    async headline(tx, row) {
      const draft = await draftOf(tx, ctx, row);
      const payload = draft ? payloadOf(draft) : null;
      const agent = await agentNameOf(tx, row.requestedByAgentId);
      const person = await personNameOf(tx, row.requestedForUserId);
      const requester = `${agent} for ${person}`.slice(0, 200);
      if (!draft || !payload) return { title: GONE, context: null, requester, tags: [] };
      return {
        title: skillDraftCardTitle(draft, payload.title),
        context: draft.skillId ? "Your skill" : "Personal skill",
        requester,
        tags: [],
      };
    },

    async card(tx, row) {
      const draft = await draftOf(tx, ctx, row);
      const payload = draft ? payloadOf(draft) : null;
      if (!draft || !payload) throw gone();
      const agent = await agentNameOf(tx, draft.agentId);
      const title = draft.growthSuggestionId ? "Skill suggestion" : skillDraftCardTitle(draft, payload.title);
      // The summary is the message's plain text (search, notifications): the title only, never the body.
      return {
        card: { kind: "generic", title, summary: title, status: "pending", fields: [], actions: [] },
        cardKind: "skill_draft",
        inlineDecision: false,
        warnings: draft.tainted
          ? [`${agent} wrote this after reading outside content. Check every line before you save.`]
          : [],
      };
    },

    // The decider's card view shows the whole draft: Save on the card approves exactly what is hashed.
    async link() {
      return { display: "exact" };
    },

    /**
     * D-12, D-14: Save, as the person deciding (the draft's owner). Re-reads the draft: past its expiry
     * `skill_draft_expired`; a blocking finding, stored or found again by a fresh scan, `skill_blocked`. A new draft
     * becomes the person's personal skill v1 (origin `agent`, author the person, the drafting agent beside her, flagged
     * when the turn had read outside content). An update becomes the next version of her personal skill through
     * `saveDraftAsVersion` (maintainer, archived and stale re-checked under the skill's row lock). Every refusal is a
     * result code: the service rolls this savepoint back and marks the request `failed` with it, so nothing is written.
     */
    async apply(tx, row, { deciderUserId }): Promise<ApplyResult> {
      const draft = await draftOf(tx, ctx, row, true);
      const payload = draft ? payloadOf(draft) : null;
      if (!draft || !payload) return { ok: false, code: "skill_draft_gone" };
      const expired = await tx.execute(sql`select ${draft.expiresAt}::timestamptz <= now() as expired`);
      if ((expired.rows[0] as { expired: boolean } | undefined)?.expired) {
        return { ok: false, code: "skill_draft_expired" };
      }
      if (blockingOf(findingsOf(draft))) return { ok: false, code: "skill_blocked" };

      if (draft.skillId) {
        const saved = await saveDraftAsVersion(tx, ctx, { draft, deciderUserId });
        if (!saved.ok) return { ok: false, code: saved.code };
        await closeSkillDraft(tx, { draftId: draft.id, state: "saved", savedVersionId: saved.versionId });
        await settleGrowthDraft(tx, ctx, draft, "applied");
        return { ok: true };
      }

      const fresh = await prepareStoredDraft(tx, ctx, payload);
      if (!fresh || fresh.prepared.blocked) return { ok: false, code: "skill_blocked" };
      const { prepared } = fresh;
      // ADR-0160: a copy of text the person did not write stays marked as such.
      const outsideContent = draft.tainted || !(await keptIsTrusted(tx, payload, draft.ownerUserId));
      try {
        const { versionId } = await createPersonalSkill(tx, ctx, {
          ownerUserId: draft.ownerUserId,
          name: payload.name,
          title: payload.title,
          description: payload.description,
          version: {
            files: prepared.files,
            frontmatter: prepared.frontmatter,
            manifestSha256: prepared.manifestSha256,
            findings: prepared.findings,
            origin: "agent",
            authorUserId: draft.ownerUserId,
            authorAgentId: draft.agentId,
            outsideContent,
          },
          actorUserId: draft.ownerUserId,
        });
        await closeSkillDraft(tx, { draftId: draft.id, state: "saved", savedVersionId: versionId });
        await settleGrowthDraft(tx, ctx, draft, "applied");
        return { ok: true };
      } catch (err) {
        if (err instanceof HttpError && STORE_REFUSALS.has(err.code)) return { ok: false, code: err.code };
        throw err;
      }
    },

    // Discard closes the draft `discarded`; a Save that could not apply leaves it `blocked` (`expired` when it ran out of
    // time; a stale update reads `stale` from the request's result code).
    async settled(tx, row) {
      const draft = await draftOf(tx, ctx, row, true);
      if (!draft) return;
      await settleGrowthDraft(tx, ctx, draft, row.status === "denied" ? "declined" : "stale");
      if (row.status === "denied") await closeSkillDraft(tx, { draftId: draft.id, state: "discarded" });
      else if (row.status === "failed") {
        await closeSkillDraft(tx, {
          draftId: draft.id,
          state: row.resultCode === "skill_draft_expired" ? "expired" : "blocked",
        });
      }
    },
  };
}
