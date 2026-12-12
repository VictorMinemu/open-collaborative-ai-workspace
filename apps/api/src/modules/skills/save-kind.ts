import { agents, orgMembers, skills, skillVersions, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import type { ApplyResult, ApprovalKind, ApprovalRow } from "../approval";
import { isSkillMaintainer } from "./access";
import { nextSemver } from "./card-view";
import {
  blockingOf,
  closeSkillDraft,
  findingsOf,
  loadSkillDraft,
  payloadOf,
  prepareSkillDraft,
  SKILL_SAVE_KIND,
  type SkillDraftRow,
  skillDraftHash,
} from "./drafts";
import type { SkillsCtx } from "./index";
import { createPersonalSkill, createSkillVersion, type SkillVersionInput } from "./store";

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
export function skillSaveKind(ctx: SkillsCtx): ApprovalKind {
  return {
    kind: SKILL_SAVE_KIND,
    mode: "server_apply",
    resourceType: "skill_draft",
    ttlMs: TTL_MS,

    async hashInput(tx, row) {
      const draft = await draftOf(tx, row);
      const payload = draft ? payloadOf(draft) : null;
      if (!draft || !payload) throw gone();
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
      if (!draft || !payload) throw gone();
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

    /**
     * D-12, D-14: Save. Re-reads the draft as the decider (its owner): past its expiry `skill_draft_expired`; a blocking
     * finding, stored or found again by a fresh scan, `skill_blocked`. Then the person's personal skill v1 (origin
     * `agent`, author the person, the drafting agent beside her, flagged when the turn had read outside content) or,
     * for an update, the next version of the skill she maintains. A store refusal (`skill_cap_reached`,
     * `skill_name_taken`, `skill_version_cap`, …) is a result code: the service rolls this savepoint back and marks the
     * request `failed` with it, so nothing is written.
     */
    async apply(tx, row): Promise<ApplyResult> {
      const draft = await draftOf(tx, row);
      const payload = draft ? payloadOf(draft) : null;
      if (!draft || !payload) return { ok: false, code: "skill_draft_gone" };
      const expired = await tx.execute(sql`select ${draft.expiresAt}::timestamptz <= now() as expired`);
      if ((expired.rows[0] as { expired: boolean } | undefined)?.expired) {
        return { ok: false, code: "skill_draft_expired" };
      }
      if (blockingOf(findingsOf(draft))) return { ok: false, code: "skill_blocked" };
      const fresh = await prepareSkillDraft({ ...payload, changelog: payload.changelog ?? undefined });
      if (!fresh || fresh.prepared.blocked) return { ok: false, code: "skill_blocked" };
      const { prepared } = fresh;
      const version = {
        files: prepared.files,
        frontmatter: prepared.frontmatter,
        manifestSha256: prepared.manifestSha256,
        findings: prepared.findings,
        origin: "agent" as const,
        authorUserId: draft.ownerUserId,
        authorAgentId: draft.agentId,
        outsideContent: draft.tainted,
      };
      try {
        let versionId: string;
        if (draft.skillId) {
          versionId = await saveUpdate(tx, ctx, draft, payload.changelog, version);
        } else {
          ({ versionId } = await createPersonalSkill(tx, ctx, {
            ownerUserId: draft.ownerUserId,
            name: payload.name,
            title: payload.title,
            description: payload.description,
            version,
            actorUserId: draft.ownerUserId,
          }));
        }
        await closeSkillDraft(tx, { draftId: draft.id, state: "saved", savedVersionId: versionId });
        return { ok: true };
      } catch (err) {
        if (err instanceof HttpError && STORE_REFUSALS.has(err.code)) return { ok: false, code: err.code };
        throw err;
      }
    },

    // Discard closes the draft; a Save that could not apply leaves it blocked (expired when it ran out of time).
    async settled(tx, row) {
      const draft = await draftOf(tx, row);
      if (!draft) return;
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

/**
 * An update draft's Save (07.27-25 completes update mode: stale bases, review for shared skills): the next version of a
 * skill the person still maintains, semver one minor up from the version the draft started from. A personal skill's
 * version is stable at once (D-04); any other skill's version moves no pointer here.
 */
async function saveUpdate(
  tx: Tx,
  ctx: SkillsCtx,
  draft: SkillDraftRow,
  changelog: string | null,
  version: Omit<SkillVersionInput, "semver" | "changelog">,
): Promise<string> {
  const skillId = draft.skillId;
  if (!skillId || changelog === null) throw new HttpError(409, "skill_not_found", "Skill not found");
  if (!(await isSkillMaintainer(tx, ctx.perms, { skillId, userId: draft.ownerUserId }))) {
    throw new HttpError(409, "skill_not_maintainer", "You no longer maintain this skill");
  }
  const [skill] = await tx
    .select({ scope: skills.scope, state: skills.state })
    .from(skills)
    .where(eq(skills.id, skillId))
    .limit(1);
  if (!skill) throw new HttpError(409, "skill_not_found", "Skill not found");
  if (skill.state !== "active") throw new HttpError(409, "skill_archived", "This skill is archived");
  const [base] = draft.baseVersionId
    ? await tx
        .select({ seq: skillVersions.seq, version: skillVersions.semver })
        .from(skillVersions)
        .where(eq(skillVersions.id, draft.baseVersionId))
        .limit(1)
    : [];
  const { versionId } = await createSkillVersion(tx, ctx, {
    ...version,
    skillId,
    semver: nextSemver(base ?? null),
    changelog,
  });
  if (skill.scope === "personal") {
    await tx
      .update(skills)
      .set({ stableVersionId: versionId, updatedAt: sql`now()` })
      .where(eq(skills.id, skillId));
  }
  return versionId;
}
