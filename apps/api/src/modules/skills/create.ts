import {
  type CreateSkillRequest,
  type PreparedSkillVersion,
  prepareSkillVersion,
  type SkillFinding,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import {
  closeSkillDraft,
  KNOWN_OCW_TOOLS,
  keptIsTrusted,
  loadSkillDraft,
  payloadOf,
  prepareStoredDraft,
  SKILL_SAVE_KIND,
  type SkillDraftRow,
} from "./drafts";
import { growthDraftBinding, settleGrowthDraft } from "./growth-drafts";
import { type SkillsCtx, systemSkills } from "./index";
import { INTERNAL_SKILL_NAMES } from "./loader";
import { checkEditedGrowthDraft } from "./save-kind";
import { notFound } from "./skill-detail";
import { createPersonalSkill } from "./store";

/**
 * Phase 07.27-26 (D-12, D-13, D-28, D-33, D-35; UI-SPEC R7, § 3): a person's new personal skill from the Skills form.
 * Everything runs in her own tenant transaction (owner-only rows under her RLS, never a personal-owner override): the
 * API writes `SKILL.md` from the fields, prepares and scans it like any version, and stores v1 through the store's one
 * path (`createPersonalSkill`: caps, name, install for the creator, audits with ids only). With `draftId` the same act
 * closes her agent's `skill_draft` card as saved: `approvals.applyOwn` records that she did it herself, with her
 * changes; nobody decides on her behalf and nothing is auto-approved. Skill text never reaches a log or an audit row.
 */

const SKILL_MD = "SKILL.md";

/** A refusal named by closed codes and positions only (never a value of the request). */
export const skillInvalid = (message: string, details?: Record<string, unknown>) =>
  new HttpError(400, "skill_invalid", message, details);

/** One blocking finding as a refusal names it: its code, file and line (D-28, D-35). */
export type BlockingFinding = { code: SkillFinding["code"]; path: string; line?: number };

/** 422 `skill_blocked` with the blocking findings, `{ code, path, line }` only. */
export function skillBlocked(findings: readonly SkillFinding[]): HttpError {
  const blocking: BlockingFinding[] = findings
    .filter((f) => f.severity === "block")
    .map((f) =>
      f.line === undefined ? { code: f.code, path: f.path } : { code: f.code, path: f.path, line: f.line },
    );
  return new HttpError(422, "skill_blocked", "This skill can't be saved: fix what's listed", {
    findings: blocking,
  });
}

/** A `prepareSkillVersion` refusal as the HTTP answer: a frontmatter problem names its line, a limit its reason. */
export function preparedRefusal(prepared: Extract<PreparedSkillVersion, { ok: false }>): HttpError {
  if (prepared.reason === "frontmatter") {
    return new HttpError(422, "skill_invalid", "SKILL.md has a frontmatter problem", {
      path: SKILL_MD,
      ...(prepared.line !== undefined ? { line: prepared.line } : {}),
      problem: prepared.frontmatterReason ?? "bad_line",
    });
  }
  return skillInvalid("This skill is not a valid skill", {
    reason: prepared.reason,
    ...(prepared.path !== undefined ? { path: prepared.path } : {}),
  });
}

/** Every system skill's name (listed and internal): a store skill never takes one (`skill_name_reserved`). */
export async function reservedSkillNames(): Promise<ReadonlySet<string>> {
  const system = await systemSkills();
  return new Set<string>([...system.listed().map((s) => s.name), ...INTERNAL_SKILL_NAMES]);
}

/** The form's `SKILL.md`: the API writes the frontmatter from the fields (quoted), then the body. */
export function formSkillMd(
  r: Pick<CreateSkillRequest, "name" | "description" | "body" | "allowedTools" | "license">,
) {
  const lines = ["---", `name: ${r.name}`, `description: ${JSON.stringify(r.description)}`];
  const allowedTools = r.allowedTools?.trim();
  if (allowedTools) lines.push(`allowed-tools: ${JSON.stringify(allowedTools)}`);
  const license = r.license?.trim();
  if (license) lines.push(`license: ${JSON.stringify(license)}`);
  lines.push("---", "", "");
  return `${lines.join("\n")}${r.body}`;
}

/**
 * The asker's own pending draft of a NEW skill, else the one 404 (anyone else's id, an update draft, a missing one: RLS
 * shows a draft to its owner only). A draft already saved, discarded or blocked for good is `skill_draft_stale`; past
 * its expiry `skill_draft_expired`.
 */
async function ownNewSkillDraft(tx: Tx, userId: string, draftId: string): Promise<SkillDraftRow> {
  const draft = await loadSkillDraft(tx, draftId);
  if (!draft || draft.ownerUserId !== userId || draft.skillId !== null || !draft.approvalRequestId) {
    throw notFound();
  }
  if (draft.state === "expired") throw new HttpError(409, "skill_draft_expired", "This draft expired");
  if (draft.state !== "pending" && draft.state !== "blocked") {
    throw new HttpError(409, "skill_draft_stale", "This draft was already decided");
  }
  const expired = await tx.execute(sql`select ${draft.expiresAt}::timestamptz <= now() as expired`);
  if ((expired.rows[0] as { expired: boolean } | undefined)?.expired) {
    throw new HttpError(409, "skill_draft_expired", "This draft expired");
  }
  return draft;
}

/**
 * `POST /skills` (R7): Ana's personal skill v1 from the form, installed for her, origin `editor`. Order: reserved name
 * (409) → the version prepared and scanned (`skill_invalid`, 422 `skill_blocked`) → the draft, when named (404, 409) →
 * the store (`skill_name_taken`, `skill_cap_reached`). A tainted draft's version carries `outside_content` (D-33). Any
 * refusal throws, so the caller's transaction writes nothing.
 */
export async function createSkillFromForm(
  tx: Tx,
  ctx: SkillsCtx,
  p: { userId: string; request: CreateSkillRequest },
): Promise<{ skillId: string; seq: number }> {
  const r = p.request;
  if ((await reservedSkillNames()).has(r.name)) {
    throw new HttpError(409, "skill_name_reserved", "This name is reserved for a built-in skill");
  }
  const main = { path: SKILL_MD, kind: "text" as const, text: formSkillMd(r) };
  const alone = await prepareSkillVersion([main], { knownOcwTools: KNOWN_OCW_TOOLS });
  if (!alone.ok) throw preparedRefusal(alone);
  if (alone.blocked) throw skillBlocked(alone.findings);

  const draft = r.draftId ? await ownNewSkillDraft(tx, p.userId, r.draftId) : null;
  if (draft?.growthSuggestionId && !(await growthDraftBinding(tx, ctx, draft))) throw notFound();
  // ADR-0160: a copy brings the other files of its skill, and their mark.
  const payload = draft ? payloadOf(draft) : null;
  const copied = payload?.keep ? await prepareStoredDraft(tx, ctx, payload) : null;
  const prepared = copied
    ? await prepareSkillVersion(
        [
          main,
          ...copied.prepared.files
            .filter((f) => f.path !== SKILL_MD)
            .map((f) =>
              f.kind === "text"
                ? { path: f.path, kind: "text" as const, text: f.text ?? "" }
                : { path: f.path, kind: "binary" as const, bytes: f.bytes },
            ),
        ],
        { knownOcwTools: KNOWN_OCW_TOOLS },
      )
    : alone;
  if (!prepared.ok) throw preparedRefusal(prepared);
  if (prepared.blocked) throw skillBlocked(prepared.findings);
  const outsideContent =
    draft !== null &&
    (draft.tainted || (payload?.keep ? !(await keptIsTrusted(tx, payload, p.userId)) : false));
  const make = () =>
    createPersonalSkill(tx, ctx, {
      ownerUserId: p.userId,
      name: r.name,
      title: r.title,
      description: r.description,
      actorUserId: p.userId,
      version: {
        files: prepared.files,
        frontmatter: prepared.frontmatter,
        manifestSha256: prepared.manifestSha256,
        findings: prepared.findings,
        origin: "editor",
        authorUserId: p.userId,
        authorAgentId: draft?.agentId ?? null,
        outsideContent,
      },
    });
  if (!draft?.approvalRequestId) {
    const { skillId } = await make();
    return { skillId, seq: 1 };
  }

  const draftId = draft.id;
  try {
    return await ctx.approvals.applyOwn(
      tx,
      { id: draft.approvalRequestId, kind: SKILL_SAVE_KIND, userId: p.userId },
      async (locked) => {
        await checkEditedGrowthDraft(tx, ctx, draft, locked);
        const { skillId, versionId } = await make();
        await settleGrowthDraft(tx, ctx, draft, "applied");
        await closeSkillDraft(tx, { draftId, state: "saved", savedVersionId: versionId });
        return { skillId, seq: 1 };
      },
    );
  } catch (err) {
    if (err instanceof HttpError && err.code === "approval_not_found") throw notFound();
    if (err instanceof HttpError && err.code === "approval_already_decided") {
      throw new HttpError(409, "skill_draft_stale", "This draft was already decided");
    }
    if (err instanceof HttpError && err.code === "approval_expired") {
      throw new HttpError(409, "skill_draft_expired", "This draft expired");
    }
    throw err;
  }
}
