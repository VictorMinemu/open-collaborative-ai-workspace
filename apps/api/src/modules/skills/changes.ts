import {
  type AgentChannelSkillChange,
  type AgentChannelSkillDraft,
  type AgentChannelSkillEdit,
  normalizeSkillText,
  parseSkillFrontmatter,
  type SkillRefusalCode,
  STORE_SKILL_LIMITS,
  skillFileBytes,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { diffLines } from "diff";
import { sql } from "drizzle-orm";
import { conflict } from "../../lib/errors";
import { effectiveSkillsForUser } from "./access";
import {
  currentVersionOf,
  latestVersionOf,
  loadSkillDraft,
  type PreparedSkillDraft,
  payloadOf,
  prepareStoredDraft,
  type SkillDraftPayload,
  type SkillDraftRow,
  versionInputs,
} from "./drafts";
import type { SkillsCtx } from "./index";
import { deleteSkill, rollbackSkill, skillHeldByOthers } from "./lifecycle";
import { notFound } from "./skill-detail";
import { resolveSkillForTurn, type TurnSkillSubject } from "./turn";

/**
 * ADR-0160: a skill changes because its person said so in the chat. The agent names the skill as its turn lists it and
 * the API finds it. The person's own skill gets a new version. One of a team, the company, a colleague or the catalog
 * stays as it is and the person gets their own copy with the change. Nothing here saves: the result is a draft like any
 * other, for `skill.save` to decide.
 */

const MAIN = "SKILL.md";
const CHANGED = "Changed in the chat";

export interface SkillChangePlan {
  /** The own skill it updates. Null for a new one, or a copy. */
  skillId: string | null;
  copy: boolean;
  draft: PreparedSkillDraft;
}
type Planned = SkillChangePlan | { refused: SkillRefusalCode };
type Subject = TurnSkillSubject & { askerUserId: string };
type Target = { skillId: string; versionId: string; own: boolean };

const refused = (code: SkillRefusalCode) => ({ refused: code });

/** The asker's own active personal skill with this name. */
export async function ownSkillNamed(tx: Tx, userId: string, name: string): Promise<string | null> {
  const res = await tx.execute(sql`
    select id from app.skills
     where scope = 'personal' and owner_user_id = ${userId}::uuid and name = ${name} and state = 'active'`);
  return (res.rows[0] as { id: string } | undefined)?.id ?? null;
}

/** The skill `name` means for this person in this conversation, and whether they may change it or only copy it. */
async function targetOf(tx: Tx, s: Subject, name: string): Promise<Target | { refused: SkillRefusalCode }> {
  const hit = await resolveSkillForTurn(tx, { ...s, name });
  if (hit?.kind === "system") return refused("skill_name_reserved");
  if (hit?.kind === "audience") return refused("skill_audience_too_wide");
  const ownId = await ownSkillNamed(tx, s.askerUserId, name);
  if (hit === null || hit.skillId === ownId) {
    const versionId = ownId && (await currentVersionOf(tx, ownId));
    return ownId && versionId ? { skillId: ownId, versionId, own: true } : refused("skill_not_found");
  }
  // A copy only applies where the agent follows this person's own skills.
  if (s.personalOwnerId !== s.askerUserId) return refused("skill_not_maintainer");
  const winner = (await effectiveSkillsForUser(tx, { userId: s.askerUserId })).find(
    (e) => e.skillId === hit.skillId,
  );
  if (winner?.reason !== "installed") return refused("skill_required");
  return { skillId: hit.skillId, versionId: hit.versionId, own: false };
}

/** `text` with one edit applied, or null when the words to replace are not there exactly once. */
function edited(text: string, edit: AgentChannelSkillEdit): string | null {
  const added = normalizeSkillText(edit.text);
  if (edit.find === undefined) return `${text.trimEnd()}${text.trim() ? "\n\n" : ""}${added.trim()}\n`;
  const parts = text.split(normalizeSkillText(edit.find));
  return parts.length === 2 ? parts.join(added) : null;
}

/** A stored version as a payload that changes nothing yet. */
async function keptPayload(
  tx: Tx,
  ctx: SkillsCtx,
  t: { skillId: string; versionId: string },
): Promise<{ payload: SkillDraftPayload; texts: Map<string, string> } | null> {
  const texts = new Map<string, string>();
  for (const f of await versionInputs(tx, ctx, t.versionId))
    texts.set(f.path, f.kind === "text" ? f.text : "\u0000");
  const main = parseSkillFrontmatter(texts.get(MAIN) ?? "");
  const res = await tx.execute(sql`select title from app.skills where id = ${t.skillId}::uuid`);
  const title = (res.rows[0] as { title: string } | undefined)?.title;
  if (!main.ok || !title) return null;
  return {
    payload: {
      name: main.frontmatter.name,
      title,
      description: main.frontmatter.description,
      body: main.body,
      files: [],
      changelog: null,
      keep: { skillId: t.skillId, versionId: t.versionId },
    },
    texts,
  };
}

const tooLarge = (text: string) => skillFileBytes(text) > STORE_SKILL_LIMITS.draftFileBytes;

async function planned(
  tx: Tx,
  ctx: SkillsCtx,
  t: { skillId: string; own: boolean },
  payload: SkillDraftPayload,
): Promise<Planned> {
  // The card shows the whole text, so what does not fit on it is not saved from it.
  if (!payload.body.trim() || tooLarge(payload.body) || payload.files.some((f) => tooLarge(f.text)))
    return refused("skill_invalid");
  const draft = await prepareStoredDraft(tx, ctx, payload);
  return draft ? { skillId: t.own ? t.skillId : null, copy: !t.own, draft } : refused("skill_invalid");
}

/** `changes` or `undo` on a skill named as the turn lists it. */
export async function planSkillChange(
  tx: Tx,
  ctx: SkillsCtx,
  s: Subject,
  input: AgentChannelSkillChange,
): Promise<Planned> {
  const target = await targetOf(tx, s, input.name);
  if ("refused" in target) return target;
  if ("undo" in input) return planUndo(tx, ctx, target, input.changelog);
  const kept = await keptPayload(tx, ctx, target);
  if (!kept) return refused("skill_invalid");
  const { payload, texts } = kept;
  const changed = new Map<string, string>();
  for (const edit of input.changes) {
    const path = edit.file ?? MAIN;
    const now = path === MAIN ? payload.body : (changed.get(path) ?? texts.get(path) ?? "");
    const next = now === "\u0000" ? null : edited(now, edit);
    if (next === null) return refused("skill_change_not_found");
    if (path === MAIN) payload.body = next;
    else changed.set(path, next);
  }
  payload.files = [...changed]
    .map(([path, text]) => ({ path, text }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  payload.changelog = input.changelog ?? CHANGED;
  return planned(tx, ctx, target, payload);
}

/** The version before the one in use: what its draft started from, else the previous one. */
async function versionBefore(tx: Tx, skillId: string): Promise<{ id: string; semver: string } | null> {
  const res = await tx.execute(sql`
    select v.id, v.semver
      from app.skills s
      join app.skill_versions now on now.id = s.stable_version_id
      left join lateral (
        select b.id from app.skill_drafts d
          join app.skill_versions b on b.id = d.base_version_id and b.seq < now.seq
         where d.saved_version_id = now.id and d.skill_id = s.id
         order by d.created_at desc limit 1) base on true
      join app.skill_versions v on v.skill_id = s.id and v.seq < now.seq
       and (base.id is null or v.id = base.id)
     where s.id = ${skillId}::uuid
     order by v.seq desc limit 1`);
  return (res.rows[0] as { id: string; semver: string } | undefined) ?? null;
}

async function planUndo(tx: Tx, ctx: SkillsCtx, t: Target, changelog: string | undefined): Promise<Planned> {
  const before = t.own ? await versionBefore(tx, t.skillId) : null;
  if (!before) return refused("skill_nothing_to_undo");
  const kept = await keptPayload(tx, ctx, { skillId: t.skillId, versionId: before.id });
  if (!kept) return refused("skill_invalid");
  return planned(tx, ctx, t, { ...kept.payload, changelog: changelog ?? `Back to version ${before.semver}` });
}

/** A whole draft over an own skill: its other files stay unless the draft brings its own. */
export async function planSkillRewrite(
  tx: Tx,
  ctx: SkillsCtx,
  skillId: string,
  input: AgentChannelSkillDraft,
): Promise<Planned> {
  const versionId = await currentVersionOf(tx, skillId);
  const kept = versionId ? await keptPayload(tx, ctx, { skillId, versionId }) : null;
  if (!kept) return refused("skill_invalid");
  return planned(
    tx,
    ctx,
    { skillId, own: true },
    {
      ...kept.payload,
      description: input.description,
      body: input.body,
      changelog: input.changelog ?? CHANGED,
    },
  );
}

/** Whether a draft goes back to an older version of the skill it updates. */
const goesBack = (d: SkillDraftRow, p: SkillDraftPayload) =>
  d.skillId !== null && p.keep?.skillId === d.skillId && p.keep.versionId !== d.baseVersionId;

/**
 * ADR-0160: what an update or a copy changes, for the check that it is the person's own will: the lines it adds (null =
 * a whole draft, which the call's own arguments show) and the ones it takes out, a dropped file with all its text. Null
 * for a new skill. Going back is empty: only the version the person had before, and it can be undone.
 */
export async function draftChangedText(
  tx: Tx,
  ctx: SkillsCtx,
  d: SkillDraftRow,
): Promise<{ text: string | null; removed: string } | null> {
  const payload = payloadOf(d);
  const from = payload?.keep?.versionId ?? d.baseVersionId;
  if (!payload || !from || d.growthSuggestionId) return null;
  if (goesBack(d, payload)) return { text: "", removed: "" };
  const after = await prepareStoredDraft(tx, ctx, payload);
  if (!after) return null;
  const textOf = (f: { kind: string; text?: string | null } | undefined) =>
    f?.kind === "text" ? (f.text ?? "").replace(/\n?$/, "\n") : "";
  const before = new Map((await versionInputs(tx, ctx, from)).map((f) => [f.path, f]));
  const kept = new Map(after.prepared.files.map((f) => [f.path, f]));
  const added: string[] = [];
  const removed: string[] = [];
  for (const path of new Set([...before.keys(), ...kept.keys()])) {
    const name = path.replace(/\.[a-z]+$/iu, "").replaceAll("/", "\n");
    if (!before.has(path)) added.push(name);
    if (!kept.has(path)) removed.push(name);
    const was = before.get(path);
    const now = kept.get(path);
    // A binary has no lines to compare, so replacing one counts as taking it out.
    if (was && now && was.kind !== now.kind) removed.push(name);
    for (const part of diffLines(textOf(was), textOf(now)))
      if (part.added) added.push(part.value);
      else if (part.removed) removed.push(part.value);
  }
  return { text: payload.keep ? added.join("\n") : null, removed: removed.join("\n") };
}

/** What a saved draft's Undo would do now: nothing once the skill moved on or somebody else has the copy. */
export async function draftUndoState(
  tx: Tx,
  d: SkillDraftRow,
): Promise<{ undone: boolean; undo: { skillId: string; seq: number | null } | null }> {
  const none = { undone: false, undo: null };
  if (d.state !== "saved" || !d.savedVersionId) return none;
  const res = await tx.execute(sql`
    select v.seq, v.skill_id, s.state, s.scope, s.owner_user_id, s.stable_version_id, now.seq as stable_seq,
           base.seq as base_seq
      from app.skill_versions v
      join app.skills s on s.id = v.skill_id
      left join app.skill_versions now on now.id = s.stable_version_id
      left join app.skill_versions base on base.id = ${d.baseVersionId}::uuid and base.skill_id = s.id
     where v.id = ${d.savedVersionId}::uuid`);
  const v = res.rows[0] as
    | {
        seq: number;
        skill_id: string;
        state: string;
        scope: string;
        owner_user_id: string | null;
        stable_version_id: string | null;
        stable_seq: number | null;
        base_seq: number | null;
      }
    | undefined;
  if (!v) return { undone: true, undo: null };
  if (d.skillId ? v.stable_version_id === d.baseVersionId : (v.stable_seq ?? v.seq) < v.seq)
    return { undone: true, undo: null };
  if (
    v.state !== "active" ||
    v.scope !== "personal" ||
    v.owner_user_id !== d.ownerUserId ||
    v.stable_version_id !== d.savedVersionId
  )
    return none;
  if (d.skillId)
    return v.base_seq === null ? none : { undone: false, undo: { skillId: v.skill_id, seq: v.base_seq } };
  if (
    (await latestVersionOf(tx, v.skill_id)) !== d.savedVersionId ||
    (await skillHeldByOthers(tx, v.skill_id, d.ownerUserId))
  )
    return none;
  return { undone: false, undo: { skillId: v.skill_id, seq: null } };
}

/** `POST /skill-drafts/:draftId/undo`: what the receipt saved goes back, as its person. Answers the card to refresh. */
export async function undoSkillDraft(
  tx: Tx,
  ctx: SkillsCtx,
  p: { draftId: string; actorUserId: string },
): Promise<string | null> {
  const draft = await loadSkillDraft(tx, p.draftId);
  if (!draft || draft.ownerUserId !== p.actorUserId) throw notFound();
  const { undo } = await draftUndoState(tx, draft);
  if (!undo) throw conflict("This change can't be undone any more", "skill_nothing_to_undo");
  const target = { actorUserId: p.actorUserId, skillId: undo.skillId };
  if (undo.seq === null) await deleteSkill(tx, ctx, target);
  else await rollbackSkill(tx, ctx, { ...target, seq: undo.seq });
  return draft.messageId;
}
