import {
  type AgentChannelSkillDraft,
  ASK_NOTICE_REMINDER_TOOL_NAMES,
  BOOTSTRAP_TOOL_NAMES,
  BROWSER_TOOL_NAMES,
  BUILTIN_TOOLS,
  HR_TOOL_NAMES,
  isExecutableMagic,
  type PreparedSkillVersion,
  prepareSkillVersion,
  SANDBOX_TOOL_NAMES,
  SKILL_BLOCKING_CODES,
  type SkillDraftBlockCode,
  SkillFinding,
  SkillPath,
  type SkillVersionInputFile,
  STORE_SKILL_LIMITS,
  StoreSkillName,
  TASK_TOOL_NAMES,
  WORK_SESSION_FILE_TOOL_NAMES,
  WORK_SESSION_TOOL_NAMES,
} from "@ocw/contracts";
import { messages, skillDrafts, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { canonicalHash } from "../../lib/canonical-json";
import { HttpError } from "../../lib/errors";
import { isSkillMaintainer } from "./access";
import { listSkillVersionFiles } from "./files";
import { growthVersionPair } from "./growth-manifests";
import type { SkillsCtx } from "./index";
import { isCatalogSkill, SKILL_CATALOG_READ_ONLY } from "./read-only";
import { createSkillVersion } from "./store";

/**
 * Phase 07.27 (D-11, D-12, D-14, D-28, D-35): an agent's skill draft, staged for the person who asked. The agent never
 * saves a skill: `ocw_skill_draft` stages one `skill_drafts` row (owner = the asker, 14 days) and one `skill.save`
 * approval whose platform-owned `skill_draft` card the approval service posts in the turn's conversation; only the
 * asker's Save there creates the skill (`save-kind.ts`). Draft rows are their owner's alone (RLS owner pair): every
 * function here runs in the asker's own tenant transaction.
 *
 * The stored payload is what the hash binds (`skillDraftHash`): the name, title, description, body, the extra files in
 * path order and the changelog. Findings are stored as codes, paths, lines and counts only, never a matched text.
 */

/** The approval kind of a skill draft's Save (D-12; reconciliation 1 of the outline). */
export const SKILL_SAVE_KIND = "skill.save";

/** Every `ocw_*` tool the platform offers: what a skill's `allowed-tools` may name (D-55). */
const OFFERED_TOOL_NAMES: readonly (readonly string[])[] = [
  Object.values(BUILTIN_TOOLS),
  TASK_TOOL_NAMES,
  HR_TOOL_NAMES,
  WORK_SESSION_TOOL_NAMES,
  WORK_SESSION_FILE_TOOL_NAMES,
  ASK_NOTICE_REMINDER_TOOL_NAMES,
  BOOTSTRAP_TOOL_NAMES,
  SANDBOX_TOOL_NAMES,
  BROWSER_TOOL_NAMES,
];
export const KNOWN_OCW_TOOLS: readonly string[] = [
  ...new Set(OFFERED_TOOL_NAMES.flat().filter((name) => name.startsWith("ocw_"))),
].sort();

/** What a draft stores and its hash binds (the `skill_drafts.payload` column). */
export const SkillDraftPayload = z.strictObject({
  name: StoreSkillName,
  title: z.string().min(1).max(STORE_SKILL_LIMITS.titleMax),
  description: z.string().min(1).max(STORE_SKILL_LIMITS.descriptionMax),
  body: z.string(),
  files: z.array(z.strictObject({ path: SkillPath, text: z.string() })).max(STORE_SKILL_LIMITS.draftFiles),
  changelog: z.string().nullable(),
});
export type SkillDraftPayload = z.infer<typeof SkillDraftPayload>;

/** One stored `skill_drafts` row. */
export type SkillDraftRow = typeof skillDrafts.$inferSelect;

/** "supplier-emails" → "Supplier emails": the title when the agent gave none. */
export function titleOfName(name: string): string {
  const words = name.split("-").filter((w) => w.length > 0);
  const text = words.join(" ");
  return text.length === 0 ? name : text.charAt(0).toUpperCase() + text.slice(1);
}

/** The draft's `SKILL.md`: the API writes the frontmatter from the name and description, then the agent's body. */
export function skillMdOf(p: Pick<SkillDraftPayload, "name" | "description" | "body">): string {
  return `---\nname: ${p.name}\ndescription: ${JSON.stringify(p.description)}\n---\n\n${p.body}`;
}

/** The draft as version input: `SKILL.md` and the extra text files. */
export function draftVersionFiles(p: SkillDraftPayload): SkillVersionInputFile[] {
  return [
    { path: "SKILL.md", kind: "text", text: skillMdOf(p) },
    ...p.files.map((f) => ({ path: f.path, kind: "text" as const, text: f.text })),
  ];
}

/** sha256 (hex) of the canonical JSON of the stored payload: what `skill.save` binds a decision to. */
export function skillDraftHash(payload: SkillDraftPayload): string {
  return canonicalHash(payload);
}

/** The stored payload, parsed (null when it is not a draft payload: never trusted blindly). */
export function payloadOf(row: Pick<SkillDraftRow, "payload">): SkillDraftPayload | null {
  const parsed = SkillDraftPayload.safeParse(row.payload);
  return parsed.success ? parsed.data : null;
}

/** The stored findings, parsed (codes, paths, lines and counts only); anything else is dropped. */
export function findingsOf(row: Pick<SkillDraftRow, "findings">): SkillFinding[] {
  const parsed = z.array(SkillFinding).safeParse(row.findings);
  return parsed.success ? parsed.data : [];
}

const BLOCKING: ReadonlySet<string> = new Set(SKILL_BLOCKING_CODES);

/** The first blocking finding, as the card names it (code, file, line). */
export function blockingOf(
  findings: readonly SkillFinding[],
): { code: SkillDraftBlockCode; path: string; line?: number } | null {
  const hit = findings.find((f) => f.severity === "block" && BLOCKING.has(f.code));
  if (!hit) return null;
  return {
    code: hit.code as SkillDraftBlockCode,
    path: hit.path,
    ...(hit.line !== undefined ? { line: hit.line } : {}),
  };
}

/**
 * D-11: a model never sends binaries, so a draft text holding a NUL character or starting with a program's header (ELF,
 * Mach-O, PE, `isExecutableMagic`) is refused `skill_invalid` before anything is staged (PostgreSQL text cannot hold a
 * NUL either). Pure.
 */
export function isBinaryDraftText(text: string): boolean {
  return text.includes("\u0000") || isExecutableMagic(new TextEncoder().encode(text.slice(0, 8)));
}

/**
 * D-11, D-35: the draft limits of the turn's human, counted under the asker's own advisory lock
 * (taken here, held to the end of the caller's transaction), so two concurrent drafts never both pass: at most
 * `STORE_SKILL_LIMITS.draftsPerTurn` staged drafts per turn (`skill_draft_turn_limit`) and `draftsPerDay` per person in
 * a rolling 24 hours, whichever bot drafted them (`skill_draft_daily_limit`). Every staged draft counts (a blocked one
 * too); a refusal stages nothing, so it never counts. Runs as the asker (RLS: her own drafts only).
 */
export async function checkSkillDraftLimits(
  tx: Tx,
  p: { eventId: string | null; askerUserId: string },
): Promise<null | "skill_draft_turn_limit" | "skill_draft_daily_limit"> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:skill_draft:${p.askerUserId}`}))`);
  const res = await tx.execute(sql`
    select count(*) filter (where event_id = ${p.eventId}::uuid)::int as in_turn,
           count(*) filter (where created_at > now() - interval '24 hours')::int as in_day
      from app.skill_drafts
     where owner_user_id = ${p.askerUserId}::uuid`);
  const row = res.rows[0] as { in_turn: number; in_day: number } | undefined;
  if ((row?.in_turn ?? 0) >= STORE_SKILL_LIMITS.draftsPerTurn) return "skill_draft_turn_limit";
  if ((row?.in_day ?? 0) >= STORE_SKILL_LIMITS.draftsPerDay) return "skill_draft_daily_limit";
  return null;
}

/**
 * OCW-008: the draft this turn already staged with exactly this content (same hash, same skill), still waiting on its
 * card, else null. A cell that lost the answer and sends the identical call again gets the same draft and card back
 * instead of `skill_draft_turn_limit`. Taken under the asker's draft lock (the one `checkSkillDraftLimits` takes,
 * re-entrant in one transaction), so two identical concurrent calls stage one draft and both answer it. Runs as the
 * asker (RLS: her own drafts only).
 */
export async function replayedSkillDraft(
  tx: Tx,
  p: { eventId: string; askerUserId: string; draft: PreparedSkillDraft; skillId: string | null },
): Promise<{ draftId: string; messageId: string; state: "pending" | "blocked" } | null> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ocw:skill_draft:${p.askerUserId}`}))`);
  const res = await tx.execute(sql`
    select id, message_id, state from app.skill_drafts
     where owner_user_id = ${p.askerUserId}::uuid
       and event_id = ${p.eventId}::uuid
       and draft_sha256 = ${skillDraftHash(p.draft.payload)}
       and skill_id is not distinct from ${p.skillId}::uuid
       and state in ('pending', 'blocked')
       and message_id is not null
     order by created_at
     limit 1`);
  const row = res.rows[0] as { id: string; message_id: string; state: "pending" | "blocked" } | undefined;
  return row ? { draftId: row.id, messageId: row.message_id, state: row.state } : null;
}

/** A draft ready to stage: its payload and the prepared version (normalised, scanned, hashed). */
export type PreparedSkillDraft = {
  payload: SkillDraftPayload;
  prepared: Extract<PreparedSkillVersion, { ok: true }>;
};

/** The model's draft as a payload, prepared like any version (`skill_invalid` when it is not one). Pure. */
export async function prepareSkillDraft(
  input: Pick<AgentChannelSkillDraft, "name" | "title" | "description" | "body" | "files" | "changelog">,
): Promise<PreparedSkillDraft | null> {
  const payload: SkillDraftPayload = {
    name: input.name,
    title: (input.title ?? "").trim() || titleOfName(input.name),
    description: input.description,
    body: input.body,
    files: [...(input.files ?? [])]
      .map((f) => ({ path: f.path, text: f.text }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    changelog: input.changelog ?? null,
  };
  if (!SkillDraftPayload.safeParse(payload).success) return null;
  const prepared = await prepareSkillVersion(draftVersionFiles(payload), { knownOcwTools: KNOWN_OCW_TOOLS });
  if (!prepared.ok) return null;
  return { payload, prepared };
}

/** Whether `userId` already has a personal skill with this name (archived included: the name stays taken). */
export async function personalNameTaken(tx: Tx, p: { userId: string; name: string }): Promise<boolean> {
  const res = await tx.execute(sql`
    select 1 from app.skills
     where scope = 'personal' and owner_user_id = ${p.userId}::uuid and name = ${p.name}
     limit 1`);
  return res.rows.length > 0;
}

/** How many active personal skills `userId` has (the `STORE_SKILL_LIMITS.personalSkills` cap). */
export async function activePersonalSkills(tx: Tx, userId: string): Promise<number> {
  const res = await tx.execute(sql`
    select count(*)::int as n from app.skills
     where scope = 'personal' and owner_user_id = ${userId}::uuid and state = 'active'`);
  return (res.rows[0] as { n: number } | undefined)?.n ?? 0;
}

/**
 * Why a new personal skill from this draft cannot be saved now (`name_taken`, `cap_reached`), else null. Updates
 * (`skillId`) never hit either. Read as the asker (RLS: her own personal skills).
 */
export async function liveBlockOf(
  tx: Tx,
  p: { ownerUserId: string; name: string; skillId: string | null },
): Promise<"name_taken" | "cap_reached" | null> {
  if (p.skillId !== null) return null;
  if (await personalNameTaken(tx, { userId: p.ownerUserId, name: p.name })) return "name_taken";
  if ((await activePersonalSkills(tx, p.ownerUserId)) >= STORE_SKILL_LIMITS.personalSkills)
    return "cap_reached";
  return null;
}

export type StageSkillDraftInput = (
  | { eventId: string; origin?: never }
  | {
      eventId: null;
      origin: { kind: "memory_review"; suggestionId: string };
      inReplyToMessageId: null;
      tainted: false;
    }
) & {
  agentId: string;
  askerUserId: string;
  conversationId: string;
  /** The human message the card answers (the turn's), when there is one. */
  inReplyToMessageId: string | null;
  /** The turn had read outside content (D-12, D-33): allowed, flagged on the draft, the card and the saved version. */
  tainted: boolean;
  /**
   * An update (D-12): a personal skill the asker maintains (the route checked it). Its base is the skill's latest version
   * as the asker reads it now; a draft whose skill moves past that base reads `stale` and cannot be saved.
   */
  skillId: string | null;
  draft: PreparedSkillDraft;
};

/**
 * D-11, D-12: stages one draft for the asker and posts its `skill_draft` card through a `skill.save` request (card
 * target: the turn's conversation, replying to the turn's message, in its thread). A draft that cannot be saved as it
 * is (a blocking finding, a name the asker already uses, the personal cap) is still staged, `blocked`, so the card says
 * why. Audited `skill.draft_posted` with ids and counts only. Runs as the asker.
 */
export async function stageSkillDraft(
  tx: Tx,
  ctx: SkillsCtx,
  input: StageSkillDraftInput,
): Promise<{ draftId: string; messageId: string; state: "pending" | "blocked" }> {
  const { payload, prepared } = input.draft;
  const blockedCode: SkillDraftBlockCode | null =
    blockingOf(prepared.findings)?.code ??
    (await liveBlockOf(tx, { ownerUserId: input.askerUserId, name: payload.name, skillId: input.skillId }));
  const state = blockedCode ? "blocked" : "pending";
  const baseVersionId = input.skillId ? await latestVersionOf(tx, input.skillId) : null;

  const [draft] = await tx
    .insert(skillDrafts)
    .values({
      organizationId: tenantOf(tx).organizationId,
      ownerUserId: input.askerUserId,
      agentId: input.agentId,
      conversationId: input.conversationId,
      eventId: input.eventId,
      growthSuggestionId: input.origin?.suggestionId ?? null,
      skillId: input.skillId,
      baseVersionId,
      payload,
      draftSha256: skillDraftHash(payload),
      findings: prepared.findings.map((f) => SkillFinding.parse(f)),
      tainted: input.tainted,
      state,
      // The same instant as the request's expiry (one transaction, one now()): the card and the draft end together.
      expiresAt: sql`now() + make_interval(days => ${STORE_SKILL_LIMITS.draftDays})`,
    })
    .returning({ id: skillDrafts.id });
  if (!draft) throw new Error("skill draft insert returned no row");

  // The card replies to the turn's message, in its thread when it has one (flat conversations ignore it).
  const [asked] = input.inReplyToMessageId
    ? await tx
        .select({ threadId: messages.threadId })
        .from(messages)
        .where(eq(messages.id, input.inReplyToMessageId))
        .limit(1)
    : [];
  const requested = await ctx.approvals.request(tx, {
    kind: SKILL_SAVE_KIND,
    resourceId: draft.id,
    requestedByAgentId: input.agentId,
    requestedForUserId: input.askerUserId,
    eventId: input.eventId,
    card: {
      agentId: input.agentId,
      conversationId: input.conversationId,
      ...(input.inReplyToMessageId ? { inReplyToMessageId: input.inReplyToMessageId } : {}),
      threadRootMessageId: asked?.threadId ?? null,
    },
    async linked(current, r) {
      if (!r.cardMessageId) throw new Error("skill draft posted no card");
      await current
        .update(skillDrafts)
        .set({ messageId: r.cardMessageId, approvalRequestId: r.id })
        .where(eq(skillDrafts.id, draft.id));
    },
  });
  if (!requested.cardMessageId) throw new Error("skill draft posted no card");

  // D-35: ids and counts only (never the name, the description or any text).
  await ctx.core.audit.record(tx, {
    action: "skill.draft_posted",
    resourceType: "skill_draft",
    resourceId: draft.id,
    actorKind: "agent",
    actorId: input.agentId,
    agentId: input.agentId,
    userId: input.askerUserId,
    metadata: {
      draftId: draft.id,
      agentId: input.agentId,
      conversationId: input.conversationId,
      fileCount: prepared.fileCount,
      bytes: prepared.bytes,
      mode: input.skillId ? "update" : "new",
      ...(blockedCode ? { blockedCode } : {}),
    },
  });
  return { draftId: draft.id, messageId: requested.cardMessageId, state };
}

/** The id of a skill's latest version (highest `seq`) as the caller reads it, else null. */
export async function latestVersionOf(tx: Tx, skillId: string): Promise<string | null> {
  const res = await tx.execute(sql`
    select id from app.skill_versions where skill_id = ${skillId}::uuid order by seq desc limit 1`);
  return (res.rows[0] as { id: string } | undefined)?.id ?? null;
}

/** One draft as the caller's transaction sees it (only its owner ever does), else null. */
export async function loadSkillDraft(tx: Tx, draftId: string): Promise<SkillDraftRow | null> {
  const [row] = await tx.select().from(skillDrafts).where(eq(skillDrafts.id, draftId)).limit(1);
  return row ?? null;
}

/**
 * Closes a pending or blocked draft: `saved` (with the version it became), `discarded`, `blocked` or `expired`. A draft
 * already closed stays as it is (false).
 */
export async function closeSkillDraft(
  tx: Tx,
  p: { draftId: string; state: "saved" | "discarded" | "blocked" | "expired"; savedVersionId?: string },
): Promise<boolean> {
  const closed = await tx
    .update(skillDrafts)
    .set({
      state: p.state,
      decidedAt: sql`now()`,
      ...(p.savedVersionId ? { savedVersionId: p.savedVersionId } : {}),
    })
    .where(and(eq(skillDrafts.id, p.draftId), inArray(skillDrafts.state, ["pending", "blocked"])))
    .returning({ id: skillDrafts.id });
  return closed.length > 0;
}

/** A version as the card names it: its `seq` and semver. */
export type SkillVersionRef = { seq: number; version: string };

/**
 * D-04, D-12: the version an agent's update saves as. The agent names no bump, so it takes D-04's default, the patch
 * ("1.4.2" → "1.4.3"), like the editor's Save version dialog; a new skill starts at "1.0.0".
 */
export function nextSemver(current: SkillVersionRef | null): string {
  if (!current) return "1.0.0";
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(current.version);
  if (!m) return `${current.seq + 1}.0.0`;
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

async function versionRefOf(tx: Tx, versionId: string): Promise<SkillVersionRef | null> {
  const res = await tx.execute(sql`
    select seq, semver as version from app.skill_versions where id = ${versionId}::uuid`);
  return (res.rows[0] as SkillVersionRef | undefined) ?? null;
}

/**
 * D-11, D-12: what an update draft changes. `current` = the version it starts from (its base, as the caller reads it),
 * `next` = the version Save makes (the next patch, D-04), `changedFiles` = the paths added, modified (sha256 differs) or
 * deleted against the base's files. A new skill: no current version, "1.0.0", no count.
 */
export async function draftCurrentAndNext(
  tx: Tx,
  draft: Pick<SkillDraftRow, "skillId" | "baseVersionId" | "payload"> & {
    growthSuggestionId?: string | null;
  },
): Promise<{ current: SkillVersionRef | null; next: string; changedFiles: number | null }> {
  if (!draft.skillId || !draft.baseVersionId) return { current: null, next: "1.0.0", changedFiles: null };
  const current = await versionRefOf(tx, draft.baseVersionId);
  if (draft.growthSuggestionId && current) return { current, next: nextSemver(current), changedFiles: 1 };
  const payload = payloadOf(draft);
  const prepared = payload
    ? await prepareSkillDraft({ ...payload, changelog: payload.changelog ?? undefined })
    : null;
  if (!current || !prepared) return { current, next: nextSemver(current), changedFiles: null };
  const before = new Map(
    (await listSkillVersionFiles(tx, draft.baseVersionId)).map((f) => [f.path, f.sha256]),
  );
  const after = new Map(prepared.prepared.files.map((f) => [f.path, f.sha256]));
  let changed = 0;
  for (const [path, sha] of after) if (before.get(path) !== sha) changed += 1;
  for (const path of before.keys()) if (!after.has(path)) changed += 1;
  return { current, next: nextSemver(current), changedFiles: changed };
}

/**
 * D-04, D-12, D-14, CD-3: an update draft's Save, as the person deciding it. The skill row is locked first (two Saves
 * of updates of one skill serialise), then: a personal skill the decider owns and maintains (else
 * `skill_not_maintainer`, re-checked now, not trusted from the draft), active (`skill_archived`), whose latest version
 * is still the draft's base (`skill_draft_stale`: it moved on since, so nothing is written), and a draft that is still a
 * clean version (`skill_blocked`). Then the next version (seq n+1, the next patch, the draft's changelog, origin
 * `agent`, flagged when the turn had read outside content) becomes the stable version at once (personal skills have no
 * candidates), and the skill carries the outside-content flag from then on. Any store refusal is a code, never a throw.
 * 07.45 (D-14): a built-in catalog skill is `skill_catalog_read_only` before anything else.
 */
export async function saveDraftAsVersion(
  tx: Tx,
  ctx: SkillsCtx,
  p: { draft: SkillDraftRow; deciderUserId: string },
): Promise<{ ok: true; versionId: string } | { ok: false; code: string }> {
  const { draft, deciderUserId } = p;
  const payload = payloadOf(draft);
  if (!draft.skillId || !payload || payload.changelog === null)
    return { ok: false, code: "skill_draft_gone" };
  const locked = await tx.execute(sql`
    select scope, state, owner_user_id, catalog_key from app.skills where id = ${draft.skillId}::uuid for update`);
  const skill = locked.rows[0] as
    | { scope: string; state: string; owner_user_id: string | null; catalog_key: string | null }
    | undefined;
  // 07.45 (D-14): an update of a built-in catalog skill is never saved, whoever decides.
  if (skill && isCatalogSkill({ catalogKey: skill.catalog_key }))
    return { ok: false, code: SKILL_CATALOG_READ_ONLY };
  const maintains =
    skill?.scope === "personal" &&
    skill.owner_user_id === deciderUserId &&
    (await isSkillMaintainer(tx, ctx.perms, { skillId: draft.skillId, userId: deciderUserId }));
  if (!skill || !maintains) return { ok: false, code: "skill_not_maintainer" };
  if (skill.state !== "active") return { ok: false, code: "skill_archived" };
  const latest = await latestVersionOf(tx, draft.skillId);
  if (!latest || latest !== draft.baseVersionId) return { ok: false, code: "skill_draft_stale" };
  const fresh = await prepareSkillDraft({ ...payload, changelog: payload.changelog });
  if (!fresh || fresh.prepared.blocked) return { ok: false, code: "skill_blocked" };
  const prepared = draft.growthSuggestionId
    ? (
        await growthVersionPair(tx, ctx, {
          skillId: draft.skillId,
          baseVersionId: latest,
          body: payload.body,
        })
      )?.candidate
    : fresh.prepared;
  if (!prepared) return { ok: false, code: "skill_draft_stale" };
  let versionId: string;
  try {
    ({ versionId } = await createSkillVersion(tx, ctx, {
      skillId: draft.skillId,
      files: prepared.files,
      frontmatter: prepared.frontmatter,
      manifestSha256: prepared.manifestSha256,
      findings: prepared.findings,
      semver: nextSemver(await versionRefOf(tx, latest)),
      changelog: payload.changelog,
      origin: "agent",
      authorUserId: deciderUserId,
      authorAgentId: draft.agentId,
      outsideContent: draft.tainted,
    }));
  } catch (err) {
    if (
      err instanceof HttpError &&
      (err.code === "skill_version_cap" || err.code === SKILL_CATALOG_READ_ONLY)
    )
      return { ok: false, code: err.code };
    throw err;
  }
  await tx.execute(sql`
    update app.skills
       set stable_version_id = ${versionId}::uuid,
           outside_content = outside_content or ${draft.tainted},
           updated_at = now()
     where id = ${draft.skillId}::uuid`);
  return { ok: true, versionId };
}
