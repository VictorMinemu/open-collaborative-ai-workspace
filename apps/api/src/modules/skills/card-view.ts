import { type SkillDraftBlockCode, SkillDraftCardView, skillFileBytes } from "@ocw/contracts";
import { approvalRequests, orgMembers, skillDrafts, skillVersions, type Tx } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { blockingOf, findingsOf, liveBlockOf, payloadOf, SKILL_SAVE_KIND, skillMdOf } from "./drafts";
import type { SkillsCtx } from "./index";

/**
 * The `skill_draft` card's per-viewer view (D-11, D-12, D-14; UI-SPEC § 7, R11), registered on the chat bridge's card
 * view registry when the skills module is created. The provider reads drafts by their card message in the viewer's own
 * transaction: the drafts' owner-only policy decides, so the person the draft was made for gets the view and every
 * other reader (another member, an admin, another organization) gets none (the field stays absent, `skillDraft` never
 * reaches them). The view is composed from the stored draft and its `skill.save` request; a blocking finding is named
 * by its code, file and line, never its text.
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

/** "1.4.2" → "1.5.0"; anything else → the next major after `seq`. */
export function nextSemver(current: { seq: number; version: string } | null): string {
  if (!current) return "1.0.0";
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(current.version);
  if (!m) return `${current.seq + 1}.0.0`;
  return `${m[1]}.${Number(m[2]) + 1}.0`;
}

/**
 * The view of one `skill_draft` card as `viewerId` sees it: only the person the draft was made for gets one (null for
 * everyone else, and for a card that is not a draft's). `mayDecide` while the request waits; `decided` once it is.
 */
export async function skillDraftCardView(
  tx: Tx,
  _ctx: SkillsCtx,
  p: { messageId: string; viewerId: string },
): Promise<SkillDraftCardView | null> {
  const [draft] = await tx
    .select({ row: skillDrafts, expired: sql<boolean>`${skillDrafts.expiresAt} <= now()` })
    .from(skillDrafts)
    .where(eq(skillDrafts.messageId, p.messageId))
    .limit(1);
  if (!draft || draft.row.ownerUserId !== p.viewerId) return null;
  const d = draft.row;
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
  const waiting = request.status === "pending" && !request.expired && !draft.expired;
  const open = d.state === "pending" || d.state === "blocked";

  // What stops a Save now: a blocking finding, a failed Save's code, or (still waiting) a name or cap reached since.
  let blocked: { code: SkillDraftBlockCode; path?: string; line?: number } | undefined;
  if (open && blocking) blocked = blocking;
  else if (open && request.resultCode && RESULT_BLOCKS[request.resultCode]) {
    blocked = { code: RESULT_BLOCKS[request.resultCode] as SkillDraftBlockCode };
  } else if (open && waiting) {
    const live = await liveBlockOf(tx, {
      ownerUserId: d.ownerUserId,
      name: payload.name,
      skillId: d.skillId,
    });
    if (live) blocked = { code: live };
  }

  const state: SkillDraftCardView["state"] =
    d.state === "saved" || d.state === "discarded" || d.state === "expired"
      ? d.state
      : !waiting && request.status === "pending"
        ? "expired"
        : blocked || d.state === "blocked"
          ? "blocked"
          : "pending";

  const [current] = d.baseVersionId
    ? await tx
        .select({ seq: skillVersions.seq, version: skillVersions.semver })
        .from(skillVersions)
        .where(eq(skillVersions.id, d.baseVersionId))
        .limit(1)
    : [];
  const [saved] = d.savedVersionId
    ? await tx
        .select({ skillId: skillVersions.skillId })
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
    current: current ?? null,
    next: nextSemver(current ?? null),
    changelog: payload.changelog,
    changedFiles: null,
    findings: findings.filter((f) => f.severity === "warn").slice(0, 50),
    ...(state === "blocked" && blocked ? { blocked } : {}),
    outsideContent: d.tainted,
    expiresAt: new Date(d.expiresAt).toISOString(),
    skillId: d.skillId ?? saved?.skillId ?? null,
    // Only a pending draft is decided from its card (a blocked one is fixed through Edit or drafted again).
    mayDecide: state === "pending" && waiting && d.ownerUserId === p.viewerId,
    ...(request.decidedBy && request.decidedAt
      ? {
          decided: {
            by: (decider?.name ?? "Former member").slice(0, 200),
            at: new Date(request.decidedAt).toISOString(),
            edited: false,
          },
        }
      : {}),
  });
  return parsed.success ? parsed.data : null;
}
