import { agents, orgMembers, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { ApplyResult, ApprovalKind, ApprovalRow } from "../approval";
import { loadSkillDraft, payloadOf, SKILL_SAVE_KIND, type SkillDraftRow, skillDraftHash } from "./drafts";
import type { SkillsCtx } from "./index";

export { SKILL_SAVE_KIND } from "./drafts";

/** A draft card waits as long as the draft itself (`STORE_SKILL_LIMITS.draftDays`, 14 days). */
const TTL_MS = 14 * 24 * 60 * 60 * 1000;

const GONE = "This skill draft is gone";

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
async function draftOf(tx: Tx, row: ApprovalRow): Promise<SkillDraftRow | null> {
  if (row.kind !== SKILL_SAVE_KIND || row.requestedForUserId === null) return null;
  const draft = await loadSkillDraft(tx, row.resourceId);
  if (!draft || draft.ownerUserId !== row.requestedForUserId) return null;
  return draft;
}

/** "New skill: {title}" / "Update to {title}" (server-composed, never the agent's words for the card). */
export function skillDraftCardTitle(draft: Pick<SkillDraftRow, "skillId">, title: string): string {
  return (draft.skillId ? `Update to ${title}` : `New skill: ${title}`).slice(0, 200);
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
export function skillSaveKind(_ctx: SkillsCtx): ApprovalKind {
  return {
    kind: SKILL_SAVE_KIND,
    mode: "server_apply",
    resourceType: "skill_draft",
    ttlMs: TTL_MS,

    async hashInput(tx, row) {
      const draft = await draftOf(tx, row);
      const payload = draft ? payloadOf(draft) : null;
      if (!draft || !payload) throw new Error(GONE);
      return [
        SKILL_SAVE_KIND,
        draft.id,
        draft.ownerUserId,
        draft.agentId,
        draft.skillId ?? null,
        draft.baseVersionId ?? null,
        skillDraftHash(payload),
      ];
    },

    // D-14: only the person the draft was made for decides it (an admin never; the agent never).
    async canDecide(tx, deciderUserId, row) {
      if (row.requestedForUserId !== deciderUserId) return false;
      return (await draftOf(tx, row)) !== null;
    },

    async audience(_tx, row) {
      return row.requestedForUserId ? [row.requestedForUserId] : [];
    },

    async isPrivate() {
      return true;
    },

    async view(tx, row) {
      const draft = await draftOf(tx, row);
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
      const draft = await draftOf(tx, row);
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
      const draft = await draftOf(tx, row);
      const payload = draft ? payloadOf(draft) : null;
      if (!draft || !payload) throw new Error(GONE);
      const agent = await agentNameOf(tx, draft.agentId);
      const title = skillDraftCardTitle(draft, payload.title);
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

    async apply(): Promise<ApplyResult> {
      // 07.27-10 Task 2 creates the skill here.
      return { ok: false, code: "skill_not_saved" };
    },
  };
}
