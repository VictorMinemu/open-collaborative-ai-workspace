import { type SkillDraftBlockCode, SkillDraftCardView, skillFileBytes } from "@ocw/contracts";
import {
  agentChats,
  agents,
  approvalRequests,
  conversations,
  orgMembers,
  skillDrafts,
  skillVersions,
  type Tx,
} from "@ocw/db";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { draftUndoState } from "./changes";
import {
  blockingOf,
  currentVersionOf,
  draftCurrentAndNext,
  findingsOf,
  liveBlockOf,
  payloadOf,
  SKILL_SAVE_KIND,
  skillMdOf,
} from "./drafts";
import { growthDraftBinding } from "./growth-drafts";
import type { SkillsCtx } from "./index";

/**
 * The `skill_draft` card's per-viewer view (D-11, D-12, D-14; UI-SPEC § 7, R11), registered on the chat bridge's card
 * view registry when the skills module is created. The provider reads drafts by their card message in the viewer's own
 * transaction: the drafts' owner-only policy decides, so the person the draft was made for gets the view and every
 * other reader (another member, an admin, another organization) gets none (the field stays absent, `skillDraft` never
 * reaches them). The view is composed from the stored draft and its `skill.save` request; a blocking finding is named
 * by its code, file and line, never its text. The same view answers `GET /skill-drafts/:draftId` (draft-routes.ts).
 *
 * The six states (UI-SPEC § 7; 07.27-25, CD-3): `saved`, `discarded` and `expired` come from the closed row; an open
 * draft reads `expired` once the draft or its request ran out of time (the approval service refuses that Save itself,
 * `approval_expired`), `stale` when it is an update whose skill's version in use is no longer its base (or its Save
 * failed `skill_draft_stale`), `blocked` when something stops its Save (a blocking finding, a failed Save's cap or name,
 * or a name or cap reached since), else `pending`. Only a `pending` view may be decided, and only by its asker.
 */
export function registerSkillDraftCardView(ctx: SkillsCtx): void {
  ctx.core.chatAgent.registerCardView("skill_draft", {
    async viewsOf(tx, messageIds, viewerId) {
      const out = new Map<string, unknown>();
      if (messageIds.length === 0) return out;
      const rows = await tx
        .select({ messageId: skillDrafts.messageId })
        .from(skillDrafts)
        .where(and(inArray(skillDrafts.messageId, messageIds), eq(skillDrafts.ownerUserId, viewerId)));
      for (const r of rows) {
        if (!r.messageId) continue;
        const view = await skillDraftCardView(tx, ctx, { messageId: r.messageId, viewerId });
        if (view) out.set(r.messageId, view);
      }
      return out;
    },
  });
}

/** The draft's stored or result block, as the card names it. */
const RESULT_BLOCKS: Record<string, SkillDraftBlockCode> = {
  skill_cap_reached: "cap_reached",
  skill_version_cap: "cap_reached",
  skill_name_taken: "name_taken",
};

/** The view of the `skill_draft` card on `messageId` as `viewerId` sees it (null for everyone but its asker). */
export function skillDraftCardView(
  tx: Tx,
  ctx: SkillsCtx,
  p: { messageId: string; viewerId: string },
): Promise<SkillDraftCardView | null> {
  return draftView(tx, ctx, eq(skillDrafts.messageId, p.messageId), p.viewerId);
}

/** The view of draft `draftId` as `viewerId` sees it: the editor's Edit (null for everyone but its asker). */
export function skillDraftViewById(
  tx: Tx,
  ctx: SkillsCtx,
  p: { draftId: string; viewerId: string },
): Promise<SkillDraftCardView | null> {
  return draftView(tx, ctx, eq(skillDrafts.id, p.draftId), p.viewerId);
}

async function draftView(
  tx: Tx,
  ctx: SkillsCtx,
  where: SQL,
  viewerId: string,
): Promise<SkillDraftCardView | null> {
  const [draft] = await tx
    .select({ row: skillDrafts, expired: sql<boolean>`${skillDrafts.expiresAt} <= now()` })
    .from(skillDrafts)
    .where(where)
    .limit(1);
  // RLS shows a draft to its owner only; the viewer check is the second wall.
  if (!draft || draft.row.ownerUserId !== viewerId) return null;
  const d = draft.row;
  if (d.growthSuggestionId && !(await growthDraftBinding(tx, ctx, d))) return null;
  const requestId = d.approvalRequestId;
  if (!requestId) return null;
  const payload = payloadOf(d);
  if (!payload) return null;
  const [request] = await tx
    .select({
      status: approvalRequests.status,
      kind: approvalRequests.kind,
      resultCode: approvalRequests.resultCode,
      decidedBy: approvalRequests.decidedBy,
      decidedAt: approvalRequests.decidedAt,
      expired: sql<boolean>`${approvalRequests.expiresAt} <= now()`,
    })
    .from(approvalRequests)
    .where(eq(approvalRequests.id, requestId))
    .limit(1);
  if (!request || request.kind !== SKILL_SAVE_KIND) return null;

  const findings = findingsOf(d);
  const blocking = blockingOf(findings);
  const secretPaths = new Set(findings.filter((f) => f.code === "secret").map((f) => f.path));
  const open = d.state === "pending" || d.state === "blocked";
  const waiting = open && request.status === "pending" && !request.expired && !draft.expired;

  // What stops a Save now: a blocking finding, a failed Save's code, or (still waiting) a name or cap reached since.
  let blocked: { code: SkillDraftBlockCode; path?: string; line?: number } | undefined;
  if (open && blocking) blocked = blocking;
  else if (open && request.resultCode && RESULT_BLOCKS[request.resultCode]) {
    blocked = { code: RESULT_BLOCKS[request.resultCode] as SkillDraftBlockCode };
  } else if (waiting) {
    const live = await liveBlockOf(tx, {
      ownerUserId: d.ownerUserId,
      name: payload.name,
      skillId: d.skillId,
    });
    if (live) blocked = { code: live };
  }

  // An update whose skill moved on since it was drafted (or whose Save found so).
  const stale =
    open &&
    d.skillId !== null &&
    (request.resultCode === "skill_draft_stale" ||
      (waiting && (await currentVersionOf(tx, d.skillId)) !== d.baseVersionId));

  const state: SkillDraftCardView["state"] =
    d.state === "saved" || d.state === "discarded" || d.state === "expired"
      ? d.state
      : request.status === "pending" && !waiting
        ? "expired"
        : stale
          ? "stale"
          : blocked || d.state === "blocked" || request.status === "failed"
            ? "blocked"
            : "pending";

  const { current, next, changedFiles } = await draftCurrentAndNext(tx, d);
  const [saved] = d.savedVersionId
    ? await tx
        .select({ skillId: skillVersions.skillId, origin: skillVersions.origin })
        .from(skillVersions)
        .where(eq(skillVersions.id, d.savedVersionId))
        .limit(1)
    : [];
  const [decider] = request.decidedBy
    ? await tx
        .select({ name: orgMembers.displayName })
        .from(orgMembers)
        .where(eq(orgMembers.userId, request.decidedBy))
        .limit(1)
    : [];

  const source = await sourceOf(tx, d);
  const { undone, undo } = await draftUndoState(tx, d);

  const parsed = SkillDraftCardView.safeParse({
    draftId: d.id,
    mode: d.skillId ? "update" : "new",
    state,
    title: payload.title,
    name: payload.name,
    description: payload.description,
    body: payload.body,
    files: [
      { path: "SKILL.md", bytes: skillFileBytes(skillMdOf(payload)) },
      // D-28, D-34: an extra file holding a secret is listed by path and size only, never with its text.
      ...payload.files.map((f) => ({
        path: f.path,
        bytes: skillFileBytes(f.text),
        ...(secretPaths.has(f.path) ? {} : { text: f.text }),
      })),
    ],
    current,
    next,
    changelog: payload.changelog,
    changedFiles,
    findings: findings.filter((f) => f.severity === "warn").slice(0, 50),
    ...(state === "blocked" && blocked ? { blocked } : {}),
    outsideContent: d.tainted,
    expiresAt: new Date(d.expiresAt).toISOString(),
    skillId: d.skillId ?? saved?.skillId ?? null,
    // Only a pending draft is decided from its card (a blocked or stale one is fixed through Edit or drafted again).
    mayDecide: state === "pending" && waiting && d.ownerUserId === viewerId,
    ...(request.decidedBy && request.decidedAt
      ? {
          decided: {
            by: (decider?.name ?? "Former member").slice(0, 200),
            at: new Date(request.decidedAt).toISOString(),
            // Saved through Edit (the form or the working copy: origin `editor`), not the card's own Save (`agent`).
            edited: saved !== undefined && saved.origin !== "agent",
          },
        }
      : {}),
    ...(source ? { source } : {}),
    ...(payload.keep ? { partial: true, ...(d.skillId ? {} : { copy: true }) } : {}),
    ...(state === "saved" ? { undone, mayUndo: undo !== null } : {}),
  });
  return parsed.success ? parsed.data : null;
}

/**
 * The drafting agent's name and the chat's title, as the asker reads them (her own transaction: an agent or a chat RLS
 * hides from her is simply not named). An agent chat's title, else the conversation's name, else null.
 */
async function sourceOf(
  tx: Tx,
  d: { agentId: string; conversationId: string },
): Promise<{ agentName: string; chatTitle: string | null } | null> {
  const [agent] = await tx
    .select({ name: agents.name })
    .from(agents)
    .where(eq(agents.id, d.agentId))
    .limit(1);
  if (!agent?.name) return null;
  const [chat] = await tx
    .select({ title: agentChats.title, name: conversations.name })
    .from(conversations)
    .leftJoin(agentChats, eq(agentChats.conversationId, conversations.id))
    .where(eq(conversations.id, d.conversationId))
    .limit(1);
  const title = (chat?.title ?? chat?.name ?? "").trim();
  return { agentName: agent.name.slice(0, 200), chatTitle: title === "" ? null : title.slice(0, 200) };
}
