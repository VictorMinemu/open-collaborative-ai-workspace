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
import type { SkillsCtx } from "./index";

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
  p: { eventId: string; askerUserId: string },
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

export interface StageSkillDraftInput {
  eventId: string;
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
}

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
  });
  if (!requested.cardMessageId) throw new Error("skill draft posted no card");
  await tx
    .update(skillDrafts)
    .set({ messageId: requested.cardMessageId, approvalRequestId: requested.id })
    .where(eq(skillDrafts.id, draft.id));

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
