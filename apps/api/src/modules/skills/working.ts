import { createHash } from "node:crypto";
import {
  EventTypes,
  isSkillPath,
  normalizeSkillText,
  type PutWorkingFileRequest,
  parseSkillFrontmatter,
  prepareSkillVersion,
  type RenameWorkingFileRequest,
  type SaveVersionConflict,
  type SaveVersionRequest,
  type SkillVersionInputFile,
  type SkillVersionRef,
  STORE_SKILL_LIMITS,
  type StartWorkingUploadRequest,
  scanSkillVersion,
  skillTextBytes,
  tokenizeAllowedTools,
  type WorkingCopyView,
  type WorkingUploadView,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import { preparedRefusal, skillBlocked, skillInvalid } from "./create";
import {
  closeSkillDraft,
  KNOWN_OCW_TOOLS,
  loadSkillDraft,
  payloadOf,
  prepareStoredDraft,
  SKILL_SAVE_KIND,
  skillMdOf,
} from "./drafts";
import { growthDraftBinding, settleGrowthDraft } from "./growth-drafts";
import { growthVersionPair } from "./growth-manifests";
import type { SkillsCtx } from "./index";
import { maintains, type SkillBase } from "./lists";
import { getSkillObject, SkillStorageUnavailableError, skillObjectKey, skillStagingKey } from "./objects";
import { assertNotCatalog, assertSkillNotCatalog } from "./read-only";
import { checkEditedGrowthDraft } from "./save-kind";
import { notFound, readableSkill } from "./skill-detail";
import { createSkillVersion } from "./store";

/**
 * Phase 07.27-26 (D-02, D-04, D-08, D-12, D-28, D-33, D-59; UI-SPEC R5, § 2.4, § 2.5, U-7, U-36): a maintainer's
 * server-held working copy. Each maintainer has her own (owner-only rows under her RLS, never a personal-owner
 * override); an edit never touches a version. Every function runs in the actor's own tenant transaction and only for a
 * maintainer (`maintains` → `isSkillMaintainer`): a skill she may not read is the one 404, a skill she reads but does
 * not maintain is 403 `skill_not_maintainer`.
 *
 * The copy is a base version plus changed files. The rows are always DERIVED: the working tree is the base's files with
 * the rows applied, an act changes that tree, and the rows are recomputed against the base (a file equal to the base
 * has no row; a file moved from a base path the tree no longer holds is `renamed`; a base path the tree lacks is
 * `deleted`). Each row keeps `base_sha256`, the digest the editor started from; a row is in conflict when the base now
 * holds something else there that is not her text either (D-59). Save version turns the copy into one immutable, scanned
 * version through the store's one path (`createSkillVersion`). Binaries go to object storage under the id-only key
 * `skillObjectKey` through a presigned PUT and are re-read and checked (size, sha256, program headers) when saved.
 *
 * Skill text is data in the request and the answer only: never a log line or an audit row.
 */

const SKILL_MD = "SKILL.md";
/** The presigned PUT of a binary lives this long (the same window as every other upload). */
const PUT_TTL_SECONDS = 300;
/** A discarded upload's object is swept no earlier than this (the presigned PUT may still be in flight). */
const SWEEP_DELAY_MS = 60 * 60 * 1000;

type Kind = "text" | "binary";
type Change = "added" | "modified" | "deleted" | "renamed";

/** One file of the base version (no text unless the save asked for it). */
interface BaseFile {
  path: string;
  kind: Kind;
  text: string | null;
  objectKey: string | null;
  bytes: number;
  sha256: string;
}

/** One file of the working tree; `origin` is the base path it descends from (null: new in this copy). */
interface Entry {
  path: string;
  kind: Kind;
  text: string | null;
  objectKey: string | null;
  bytes: number;
  sha256: string;
  origin: string | null;
}

/** One `skill_working_files` row. */
interface Row {
  path: string;
  change: Change;
  fromPath: string | null;
  kind: Kind | null;
  text: string | null;
  objectKey: string | null;
  bytes: number;
  sha256: string | null;
  baseSha256: string | null;
}

interface Copy {
  id: string;
  baseVersionId: string;
  draftId: string | null;
  updatedAt: string;
}

interface VersionFacts {
  id: string;
  seq: number;
  semver: string;
  outsideContent: boolean;
  reviewed: boolean;
}

type Actor = { userId: string; skillId: string };

const sha256Of = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const iso = (value: unknown) => new Date(value as string).toISOString();
const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const refOf = (v: VersionFacts): SkillVersionRef => ({ seq: v.seq, version: v.semver });

// ---------------------------------------------------------------- access and reads

/**
 * The skill, when the actor maintains it: the one 404 for a skill she may not read, then 409 `skill_catalog_read_only`
 * for a built-in catalog skill (07.45, D-14: no working copy of it is opened, read or written, by anyone), else 403.
 */
async function maintained(tx: Tx, ctx: SkillsCtx, p: Actor, write: boolean): Promise<SkillBase> {
  const base = await readableSkill(tx, p.userId, p.skillId);
  assertNotCatalog(base);
  if (!(await maintains(tx, ctx.perms, p.userId, base))) {
    throw new HttpError(403, "skill_not_maintainer", "Only the skill's maintainers edit it");
  }
  if (write && base.state !== "active") throw new HttpError(409, "skill_archived", "This skill is archived");
  return base;
}

async function lock(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/** One writer per person and skill: the copy is read, changed and written by one act at a time. */
const lockCopy = (tx: Tx, p: Actor) =>
  lock(tx, `skill_working:${tenantOf(tx).organizationId}:${p.skillId}:${p.userId}`);

/** The skill's versions, newest first (a maintainer reads them all). */
async function versionsOf(tx: Tx, skillId: string): Promise<VersionFacts[]> {
  const res = await tx.execute(sql`
    select id, seq, semver, outside_content, reviewed_at from app.skill_versions
     where skill_id = ${skillId}::uuid order by seq desc`);
  return (
    res.rows as {
      id: string;
      seq: number | string;
      semver: string;
      outside_content: boolean;
      reviewed_at: unknown;
    }[]
  ).map((r) => ({
    id: r.id,
    seq: Number(r.seq),
    semver: r.semver,
    outsideContent: r.outside_content === true,
    reviewed: r.reviewed_at !== null && r.reviewed_at !== undefined,
  }));
}

function newestOf(versions: readonly VersionFacts[]): VersionFacts {
  const newest = versions[0];
  if (!newest) throw notFound();
  return newest;
}

async function baseFilesOf(tx: Tx, versionId: string, withText: boolean): Promise<Map<string, BaseFile>> {
  const res = await tx.execute(sql`
    select path, kind, ${withText ? sql`text` : sql`null::text as text`}, object_key, bytes, sha256
      from app.skill_files where version_id = ${versionId}::uuid`);
  const out = new Map<string, BaseFile>();
  for (const r of res.rows as {
    path: string;
    kind: string;
    text: string | null;
    object_key: string | null;
    bytes: number | string;
    sha256: string;
  }[]) {
    out.set(r.path, {
      path: r.path,
      kind: r.kind === "binary" ? "binary" : "text",
      text: r.text,
      objectKey: r.object_key,
      bytes: Number(r.bytes),
      sha256: r.sha256,
    });
  }
  return out;
}

async function copyOf(tx: Tx, p: Actor): Promise<Copy | null> {
  const res = await tx.execute(sql`
    select id, base_version_id, draft_id, updated_at from app.skill_working_copies
     where skill_id = ${p.skillId}::uuid and owner_user_id = ${p.userId}::uuid`);
  const r = res.rows[0] as
    | { id: string; base_version_id: string; draft_id: string | null; updated_at: unknown }
    | undefined;
  return r
    ? { id: r.id, baseVersionId: r.base_version_id, draftId: r.draft_id, updatedAt: iso(r.updated_at) }
    : null;
}

async function rowsOf(tx: Tx, copy: Copy | null, userId: string): Promise<Row[]> {
  if (!copy) return [];
  const res = await tx.execute(sql`
    select path, change, from_path, kind, text, object_key, bytes, sha256, base_sha256
      from app.skill_working_files
     where working_copy_id = ${copy.id}::uuid and owner_user_id = ${userId}::uuid`);
  return (
    res.rows as {
      path: string;
      change: Change;
      from_path: string | null;
      kind: Kind | null;
      text: string | null;
      object_key: string | null;
      bytes: number | string;
      sha256: string | null;
      base_sha256: string | null;
    }[]
  ).map((r) => ({
    path: r.path,
    change: r.change,
    fromPath: r.from_path,
    kind: r.kind,
    text: r.text,
    objectKey: r.object_key,
    bytes: Number(r.bytes),
    sha256: r.sha256,
    baseSha256: r.base_sha256,
  }));
}

// ---------------------------------------------------------------- the tree and its rows

/** The digest the base holds where a row stands ("theirs"): its source path for a rename, else its own path. */
const theirsOf = (base: ReadonlyMap<string, BaseFile>, row: Row) =>
  base.get(row.fromPath ?? row.path)?.sha256 ?? null;

/** D-59: the base now holds something else where the row stands, and it is not the maintainer's text either. */
function inConflict(base: ReadonlyMap<string, BaseFile>, row: Row): boolean {
  if (row.change === "renamed") {
    const target = base.get(row.path);
    return theirsOf(base, row) !== row.baseSha256 || (target !== undefined && target.sha256 !== row.sha256);
  }
  const theirs = theirsOf(base, row);
  return theirs !== row.baseSha256 && theirs !== row.sha256;
}

/** The working tree (the base with the rows applied) and each row's recorded base digest, by where it stands. */
function treeOf(base: ReadonlyMap<string, BaseFile>, rows: readonly Row[]) {
  const tree = new Map<string, Entry>();
  for (const b of base.values()) tree.set(b.path, { ...b, origin: b.path });
  const rec = new Map<string, string | null>();
  for (const r of rows) {
    rec.set(r.fromPath ?? r.path, r.baseSha256);
    if (r.change === "deleted") tree.delete(r.path);
    if (r.change === "renamed" && r.fromPath) tree.delete(r.fromPath);
  }
  for (const r of rows) {
    if (r.change === "deleted" || !r.kind || !r.sha256) continue;
    tree.set(r.path, {
      path: r.path,
      kind: r.kind,
      text: r.text,
      objectKey: r.objectKey,
      bytes: r.bytes,
      sha256: r.sha256,
      origin: r.change === "renamed" ? r.fromPath : base.has(r.path) ? r.path : null,
    });
  }
  return { tree, rec };
}

/** The rows that turn `base` into `tree` (see the file comment), sorted by path. */
function rowsFor(
  base: ReadonlyMap<string, BaseFile>,
  tree: ReadonlyMap<string, Entry>,
  rec: ReadonlyMap<string, string | null>,
): Row[] {
  const recorded = (key: string, fallback: string | null) =>
    rec.has(key) ? (rec.get(key) ?? null) : fallback;
  const body = (e: Entry) => {
    // Never a silent empty file: every text entry that becomes a row carries its text.
    if (e.kind === "text" && e.text === null) throw new Error("skills: a working text file without its text");
    return {
      kind: e.kind,
      text: e.kind === "text" ? e.text : null,
      objectKey: e.kind === "binary" ? e.objectKey : null,
      bytes: e.bytes,
      sha256: e.sha256,
    };
  };
  const rows: Row[] = [];
  const consumed = new Set<string>();
  for (const e of [...tree.values()].sort((a, b) => byCodePoint(a.path, b.path))) {
    const b = base.get(e.path);
    if (b) {
      if (b.sha256 === e.sha256 && b.kind === e.kind) continue;
      rows.push({
        path: e.path,
        change: "modified",
        fromPath: null,
        ...body(e),
        baseSha256: recorded(e.path, b.sha256),
      });
      continue;
    }
    const from = e.origin;
    const source = from ? base.get(from) : undefined;
    if (from && source && from !== e.path && !tree.has(from) && !consumed.has(from)) {
      consumed.add(from);
      rows.push({
        path: e.path,
        change: "renamed",
        fromPath: from,
        ...body(e),
        baseSha256: recorded(from, source.sha256),
      });
      continue;
    }
    rows.push({
      path: e.path,
      change: "added",
      fromPath: null,
      ...body(e),
      baseSha256: recorded(e.path, null),
    });
  }
  for (const b of base.values()) {
    if (tree.has(b.path) || consumed.has(b.path)) continue;
    rows.push({
      path: b.path,
      change: "deleted",
      fromPath: null,
      kind: null,
      text: null,
      objectKey: null,
      bytes: 0,
      sha256: null,
      baseSha256: recorded(b.path, b.sha256),
    });
  }
  return rows.sort((a, b) => byCodePoint(a.path, b.path));
}

const sameRow = (a: Row, b: Row) =>
  a.change === b.change &&
  a.fromPath === b.fromPath &&
  a.kind === b.kind &&
  a.text === b.text &&
  a.objectKey === b.objectKey &&
  a.bytes === b.bytes &&
  a.sha256 === b.sha256 &&
  a.baseSha256 === b.baseSha256;

/** Object keys `before` referenced that `after` no longer does (a never-saved upload may now be an orphan). */
function droppedKeys(before: readonly Row[], after: readonly Row[]): boolean {
  const kept = new Set(after.flatMap((r) => (r.objectKey ? [r.objectKey] : [])));
  return before.some((r) => r.objectKey !== null && !kept.has(r.objectKey));
}

/** D-09, D-36: the sweep removes what no row references any more, an hour later and once per organization. */
async function queueSweep(tx: Tx, ctx: SkillsCtx): Promise<void> {
  const { organizationId } = tenantOf(tx);
  await ctx.core.jobs.sendInTx(
    tx,
    "skill_object.sweep",
    { organizationId },
    { startAfter: new Date(Date.now() + SWEEP_DELAY_MS), singletonKey: `skills-sweep:${organizationId}` },
  );
}

/**
 * Writes the copy's new rows (only the ones that changed) and answers the copy as stored: created on its first change,
 * removed when nothing differs from its base any more.
 */
async function persist(
  tx: Tx,
  ctx: SkillsCtx,
  p: Actor & { copy: Copy | null; baseVersionId: string; before: readonly Row[]; rows: readonly Row[] },
): Promise<Copy | null> {
  const { organizationId } = tenantOf(tx);
  if (droppedKeys(p.before, p.rows)) await queueSweep(tx, ctx);
  if (p.rows.length === 0) {
    if (p.copy) await tx.execute(sql`delete from app.skill_working_copies where id = ${p.copy.id}::uuid`);
    return null;
  }
  let copy = p.copy;
  if (!copy) {
    const res = await tx.execute(sql`
      insert into app.skill_working_copies (organization_id, skill_id, owner_user_id, base_version_id)
      values (${organizationId}::uuid, ${p.skillId}::uuid, ${p.userId}::uuid, ${p.baseVersionId}::uuid)
      returning id, base_version_id, draft_id, updated_at`);
    const r = res.rows[0] as {
      id: string;
      base_version_id: string;
      draft_id: string | null;
      updated_at: unknown;
    };
    copy = { id: r.id, baseVersionId: r.base_version_id, draftId: r.draft_id, updatedAt: iso(r.updated_at) };
  } else {
    const res = await tx.execute(sql`
      update app.skill_working_copies set base_version_id = ${p.baseVersionId}::uuid, updated_at = now()
       where id = ${copy.id}::uuid returning updated_at`);
    copy = {
      ...copy,
      baseVersionId: p.baseVersionId,
      updatedAt: iso((res.rows[0] as { updated_at: unknown }).updated_at),
    };
  }
  const old = new Map(p.before.map((r) => [r.path, r]));
  const gone = p.before.filter((r) => !p.rows.some((n) => n.path === r.path)).map((r) => r.path);
  if (gone.length > 0) {
    await tx.execute(sql`
      delete from app.skill_working_files
       where working_copy_id = ${copy.id}::uuid and path in (${sql.join(
         gone.map((g) => sql`${g}`),
         sql`, `,
       )})`);
  }
  for (const r of p.rows) {
    const was = old.get(r.path);
    if (was && sameRow(was, r)) continue;
    await tx.execute(sql`
      insert into app.skill_working_files
        (organization_id, working_copy_id, owner_user_id, path, change, from_path, kind, text, object_key, bytes,
         sha256, base_sha256)
      values (${organizationId}::uuid, ${copy.id}::uuid, ${p.userId}::uuid, ${r.path}, ${r.change}, ${r.fromPath},
              ${r.kind}, ${r.text}, ${r.objectKey}, ${r.bytes}, ${r.sha256}, ${r.baseSha256})
      on conflict (working_copy_id, path) do update
        set change = excluded.change, from_path = excluded.from_path, kind = excluded.kind, text = excluded.text,
            object_key = excluded.object_key, bytes = excluded.bytes, sha256 = excluded.sha256,
            base_sha256 = excluded.base_sha256, updated_at = now()`);
  }
  return copy;
}

function viewOf(
  skillId: string,
  baseRef: SkillVersionRef,
  copy: Copy | null,
  base: ReadonlyMap<string, BaseFile>,
  rows: readonly Row[],
): WorkingCopyView {
  return {
    skillId,
    base: baseRef,
    draftId: copy?.draftId ?? null,
    files: [...rows]
      .sort((a, b) => byCodePoint(a.path, b.path))
      .map((r) => {
        const was = base.get(r.path);
        return {
          path: r.path,
          change: r.change,
          ...(r.change === "renamed" && r.fromPath ? { fromPath: r.fromPath } : {}),
          kind: r.kind ?? was?.kind ?? "text",
          bytes: r.change === "deleted" ? (was?.bytes ?? 0) : r.bytes,
          sha256: r.change === "deleted" ? null : r.sha256,
          conflict: inConflict(base, r),
        };
      }),
    updatedAt: copy?.updatedAt ?? new Date().toISOString(),
  };
}

/** Everything one act needs: the skill, its versions, the copy (or the newest version as its base), the tree. */
async function checkGrowthCopy(tx: Tx, ctx: SkillsCtx, copy: Copy | null, p: Actor) {
  if (!copy?.draftId) return;
  const d = await loadSkillDraft(tx, copy.draftId);
  if (
    d?.growthSuggestionId &&
    (d.skillId !== p.skillId ||
      d.ownerUserId !== p.userId ||
      d.baseVersionId !== copy.baseVersionId ||
      !d.approvalRequestId ||
      !(await growthDraftBinding(tx, ctx, d)))
  )
    throw notFound();
}

async function loadState(tx: Tx, ctx: SkillsCtx, p: Actor, write: boolean, discard = false) {
  const skill = await maintained(tx, ctx, p, write);
  if (write) await lockCopy(tx, p);
  const versions = await versionsOf(tx, skill.id);
  const copy = await copyOf(tx, p);
  if (!discard) await checkGrowthCopy(tx, ctx, copy, p);
  const baseVersion = (copy && versions.find((v) => v.id === copy.baseVersionId)) || newestOf(versions);
  const base = await baseFilesOf(tx, baseVersion.id, false);
  const rows = await rowsOf(tx, copy, p.userId);
  return { skill, versions, copy, baseVersion, base, rows, ...treeOf(base, rows) };
}
type State = Awaited<ReturnType<typeof loadState>>;

/** Stores the changed tree and answers the copy's view. */
async function commitTree(tx: Tx, ctx: SkillsCtx, p: Actor, s: State): Promise<WorkingCopyView> {
  const rows = rowsFor(s.base, s.tree, s.rec);
  const copy = await persist(tx, ctx, {
    ...p,
    copy: s.copy,
    baseVersionId: s.baseVersion.id,
    before: s.rows,
    rows,
  });
  return viewOf(p.skillId, refOf(s.baseVersion), copy, s.base, rows);
}

// ---------------------------------------------------------------- limits

function sameName(tree: ReadonlyMap<string, Entry>, path: string, except?: string): boolean {
  const key = path.toLowerCase();
  for (const other of tree.keys()) {
    if (other !== path && other !== except && other.toLowerCase() === key) return true;
  }
  return false;
}

/** The tree after `path` holds `bytes` bytes: at most 100 files, 5 MiB in all, one path per name ignoring case. */
function checkRoom(tree: ReadonlyMap<string, Entry>, path: string, bytes: number): void {
  if (!isSkillPath(path)) throw skillInvalid("This path can't be used in a skill");
  if (sameName(tree, path)) throw skillInvalid("A file with this name already exists", { path });
  if (!tree.has(path) && tree.size + 1 > STORE_SKILL_LIMITS.files) {
    throw skillInvalid(`A skill holds at most ${STORE_SKILL_LIMITS.files} files`, {
      reason: "too_many_files",
    });
  }
  let total = bytes;
  for (const e of tree.values()) if (e.path !== path) total += e.bytes;
  if (total > STORE_SKILL_LIMITS.versionBytes) {
    throw skillInvalid("A skill holds at most 5 MiB in all", { reason: "version_too_large" });
  }
}

/** The 1-based line of `name:` in the frontmatter (the line a name problem points at). */
function nameLine(text: string): number | undefined {
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") return undefined;
  for (let i = 1; i < lines.length && lines[i]?.trim() !== "---"; i++) {
    if (/^name[ \t]*:/u.test(lines[i] as string)) return i + 1;
  }
  return undefined;
}

const nameProblem = (text: string) => {
  const line = nameLine(text);
  return new HttpError(422, "skill_invalid", "SKILL.md must keep the skill's name", {
    path: SKILL_MD,
    ...(line !== undefined ? { line } : {}),
    problem: "invalid_name",
  });
};

/** One text file checked as it is written (D-28): the frontmatter of `SKILL.md`, its name, and the scan's blocks. */
function checkText(skill: SkillBase, path: string, text: string): void {
  let allowedTools: string[] | undefined;
  if (path === SKILL_MD) {
    const parsed = parseSkillFrontmatter(text);
    if (!parsed.ok) {
      throw new HttpError(422, "skill_invalid", "SKILL.md has a frontmatter problem", {
        path: SKILL_MD,
        ...(parsed.line !== undefined ? { line: parsed.line } : {}),
        problem: parsed.reason,
      });
    }
    if (parsed.frontmatter.name !== skill.name) throw nameProblem(text);
    allowedTools = tokenizeAllowedTools(parsed.frontmatter.allowedTools);
  }
  const findings = scanSkillVersion([{ path, kind: "text", text }], {
    knownOcwTools: KNOWN_OCW_TOOLS,
    ...(allowedTools ? { allowedTools } : {}),
  });
  if (findings.some((f) => f.severity === "block")) throw skillBlocked(findings);
}

const baseMoved = (current: SkillVersionRef, conflicts: string[]) => {
  const details: SaveVersionConflict = { code: "skill_base_moved", current, conflicts };
  return new HttpError(409, "skill_base_moved", "This file changed since you opened it", details);
};

// ---------------------------------------------------------------- the acts

/** `GET /skills/:id/working`: the actor's own copy (no copy: nothing changed, over the newest version). */
export async function getWorkingCopy(tx: Tx, ctx: SkillsCtx, p: Actor): Promise<WorkingCopyView> {
  const s = await loadState(tx, ctx, p, false);
  return viewOf(p.skillId, refOf(s.baseVersion), s.copy, s.base, s.rows);
}

/**
 * `PUT /skills/:id/working/files/*`: one text file. `baseSha` is the digest the editor started from (null for a new
 * file); another one is 409 `skill_base_moved` naming the path, except the digest the base holds now for a file in
 * conflict, which resolves it (Keep mine with this text, or Use theirs when the text is the base's).
 */
export async function putWorkingFile(
  tx: Tx,
  ctx: SkillsCtx,
  p: Actor & { path: string; request: PutWorkingFileRequest },
): Promise<WorkingCopyView> {
  if (!isSkillPath(p.path)) throw skillInvalid("This path can't be used in a skill");
  const s = await loadState(tx, ctx, p, true);
  const current = s.tree.get(p.path);
  if ((current?.sha256 ?? null) !== p.request.baseSha) {
    const row = s.rows.find((r) => r.path === p.path);
    const theirs = row ? theirsOf(s.base, row) : null;
    if (!row || !inConflict(s.base, row) || theirs !== p.request.baseSha) {
      throw baseMoved(refOf(s.baseVersion), [p.path]);
    }
    s.rec.set(row.fromPath ?? row.path, theirs);
  }
  const text = normalizeSkillText(p.request.text);
  const bytes = skillTextBytes(text);
  if (bytes > STORE_SKILL_LIMITS.textBytes) {
    throw skillInvalid("A text file holds at most 256 KiB", { reason: "text_too_large", path: p.path });
  }
  checkRoom(s.tree, p.path, bytes);
  checkText(s.skill, p.path, text);
  s.tree.set(p.path, {
    path: p.path,
    kind: "text",
    text,
    objectKey: null,
    bytes,
    sha256: sha256Of(text),
    origin: current?.origin ?? (s.base.has(p.path) ? p.path : null),
  });
  return commitTree(tx, ctx, p, s);
}

/** `POST /skills/:id/working/rename`: one file moves; `SKILL.md` stays (the contract), the target must be free. */
export async function renameWorkingFile(
  tx: Tx,
  ctx: SkillsCtx,
  p: Actor & { request: RenameWorkingFileRequest },
): Promise<WorkingCopyView> {
  const { from, to } = p.request;
  const s = await loadState(tx, ctx, p, true);
  const entry = s.tree.get(from);
  if (!entry) throw notFound();
  if (s.tree.has(to) || sameName(s.tree, to, from)) {
    throw skillInvalid("A file with this name already exists", { path: to });
  }
  // A base file moves with its text (the tree holds base files without it).
  if (entry.kind === "text" && entry.text === null && entry.origin) {
    const res = await tx.execute(sql`
      select text from app.skill_files where version_id = ${s.baseVersion.id}::uuid and path = ${entry.origin}`);
    entry.text = (res.rows[0] as { text: string | null } | undefined)?.text ?? null;
    if (entry.text === null) throw notFound();
  }
  s.tree.delete(from);
  s.tree.set(to, { ...entry, path: to });
  return commitTree(tx, ctx, p, s);
}

/** `DELETE /skills/:id/working/files/*`: one file leaves the tree (never `SKILL.md`); a file in conflict is resolved. */
export async function deleteWorkingFile(
  tx: Tx,
  ctx: SkillsCtx,
  p: Actor & { path: string },
): Promise<WorkingCopyView> {
  if (!isSkillPath(p.path)) throw skillInvalid("This path can't be used in a skill");
  if (p.path === SKILL_MD) throw skillInvalid("Every skill keeps its SKILL.md");
  const s = await loadState(tx, ctx, p, true);
  if (!s.tree.has(p.path)) throw notFound();
  const row = s.rows.find((r) => r.path === p.path);
  if (row && inConflict(s.base, row)) s.rec.set(row.fromPath ?? row.path, theirsOf(s.base, row));
  s.tree.delete(p.path);
  return commitTree(tx, ctx, p, s);
}

/**
 * `POST /skills/:id/working/upload` (D-02): a binary file of the copy. The bytes go straight to object storage through
 * a presigned PUT under the id-only key of their declared sha256 (no path, name or person in the URL); bytes already
 * stored there and matching need no upload (`uploadUrl: null`). Nothing is trusted until Save version re-reads them.
 */
export async function startWorkingUpload(
  tx: Tx,
  ctx: SkillsCtx,
  p: Actor & { request: StartWorkingUploadRequest },
): Promise<WorkingUploadView> {
  const r = p.request;
  // 07.45 (D-14): a catalog skill is refused before anything else, storage included.
  await assertSkillNotCatalog(tx, p.skillId);
  const storage = ctx.storage;
  if (!storage) throw new HttpError(503, "storage_unavailable", "File storage is not configured");
  const s = await loadState(tx, ctx, p, true);
  checkRoom(s.tree, r.path, r.bytes);
  // Bytes already stored (under the content key, or staged by this copy) need no upload; anything else goes to a fresh
  // staging key, never the content key a version reads (security review: a presigned PUT can be replayed).
  const contentKey = skillObjectKey(tenantOf(tx).organizationId, p.skillId, r.sha256);
  const staged = [...s.tree.values()].flatMap((e) =>
    e.kind === "binary" && e.sha256 === r.sha256 && e.objectKey && e.objectKey !== contentKey
      ? [e.objectKey]
      : [],
  );
  let stored: string | null = null;
  for (const candidate of [contentKey, ...new Set(staged)]) {
    if (await holds(storage, candidate, r.bytes, r.sha256)) {
      stored = candidate;
      break;
    }
  }
  const key = stored ?? skillStagingKey(tenantOf(tx).organizationId, p.skillId, r.sha256);
  const current = s.tree.get(r.path);
  s.tree.set(r.path, {
    path: r.path,
    kind: "binary",
    text: null,
    objectKey: key,
    bytes: r.bytes,
    sha256: r.sha256,
    origin: current?.origin ?? (s.base.has(r.path) ? r.path : null),
  });
  await commitTree(tx, ctx, p, s);
  if (stored) return { uploadUrl: null, headers: {}, expiresAt: null };
  const put = await storage.presignPut(key, r.contentType, r.bytes, PUT_TTL_SECONDS);
  return { uploadUrl: put.url, headers: put.headers, expiresAt: put.expiresAt };
}

/** Whether `key` holds exactly `bytes` bytes hashing to `sha256`. */
async function holds(
  storage: NonNullable<SkillsCtx["storage"]>,
  key: string,
  bytes: number,
  sha256: string,
): Promise<boolean> {
  const head = await storage.head(key);
  if (!head || head.size !== bytes) return false;
  return sha256Of(await storage.rangeGet(key, bytes)) === sha256;
}

/** `DELETE /skills/:id/working`: Discard every change (a never-saved upload is swept later). */
export async function discardWorkingCopy(tx: Tx, ctx: SkillsCtx, p: Actor): Promise<WorkingCopyView> {
  const s = await loadState(tx, ctx, p, true, true);
  if (s.copy) {
    if (s.rows.some((r) => r.objectKey !== null)) await queueSweep(tx, ctx);
    await tx.execute(sql`delete from app.skill_working_copies where id = ${s.copy.id}::uuid`);
  }
  const newest = newestOf(s.versions);
  return viewOf(p.skillId, refOf(newest), null, new Map(), []);
}

/**
 * `POST /skills/:id/working/load-draft` (D-12, D-33): the actor's own pending update draft of this skill becomes her
 * copy (replacing any other), over the version the draft started from. The draft's files are the whole text tree; the
 * base's binaries, which a draft can't carry, stay. Saving the copy closes the draft's card as her own act.
 */
export async function loadDraftIntoWorkingCopy(
  tx: Tx,
  ctx: SkillsCtx,
  p: Actor & { draftId: string },
): Promise<WorkingCopyView> {
  const s = await loadState(tx, ctx, p, true);
  const draft = await loadSkillDraft(tx, p.draftId);
  const payload = draft ? payloadOf(draft) : null;
  if (
    !draft ||
    !payload ||
    draft.ownerUserId !== p.userId ||
    draft.skillId !== p.skillId ||
    !(draft.state === "pending" || draft.state === "blocked" || draft.state === "expired")
  ) {
    throw notFound();
  }
  if (draft.growthSuggestionId) {
    if (!draft.approvalRequestId || !draft.baseVersionId || !(await growthDraftBinding(tx, ctx, draft, true)))
      throw notFound();
    if (s.copy && s.rows.length)
      throw skillInvalid("Save or discard your changes before opening this suggestion.");
  }
  const expired = await tx.execute(sql`select ${draft.expiresAt}::timestamptz <= now() as expired`);
  if (draft.state === "expired" || (expired.rows[0] as { expired: boolean } | undefined)?.expired) {
    throw new HttpError(409, "skill_draft_expired", "This draft expired");
  }

  const baseVersion = s.versions.find((v) => v.id === draft.baseVersionId) ?? newestOf(s.versions);
  const base = baseVersion.id === s.baseVersion.id ? s.base : await baseFilesOf(tx, baseVersion.id, false);
  const tree = new Map<string, Entry>();
  const pair = draft.growthSuggestionId
    ? await growthVersionPair(tx, ctx, {
        skillId: p.skillId,
        baseVersionId: baseVersion.id,
        body: payload.body,
      })
    : null;
  if (draft.growthSuggestionId && !pair) throw notFound();
  const texts = pair
    ? pair.candidate.files.flatMap((f) =>
        f.kind === "text" && f.text !== undefined ? [{ path: f.path, text: f.text }] : [],
      )
    : payload.keep
      ? ((await prepareStoredDraft(tx, ctx, payload))?.prepared.files.flatMap((f) =>
          f.kind === "text" ? [{ path: f.path, text: f.text ?? "" }] : [],
        ) ?? [])
      : [{ path: SKILL_MD, text: skillMdOf(payload) }, ...payload.files];
  if (texts.length === 0) throw notFound();
  for (const f of texts) {
    const text = normalizeSkillText(f.text);
    tree.set(f.path, {
      path: f.path,
      kind: "text",
      text,
      objectKey: null,
      bytes: skillTextBytes(text),
      sha256: sha256Of(text),
      origin: base.has(f.path) ? f.path : null,
    });
  }
  for (const b of base.values()) {
    if (b.kind === "binary" && !sameName(tree, b.path) && !tree.has(b.path))
      tree.set(b.path, { ...b, origin: b.path });
  }
  if (tree.size > STORE_SKILL_LIMITS.files) throw skillInvalid("This draft holds too many files");

  if (s.copy) {
    if (s.rows.some((r) => r.objectKey !== null)) await queueSweep(tx, ctx);
    await tx.execute(sql`delete from app.skill_working_copies where id = ${s.copy.id}::uuid`);
  }
  const { organizationId } = tenantOf(tx);
  const res = await tx.execute(sql`
    insert into app.skill_working_copies (organization_id, skill_id, owner_user_id, base_version_id, draft_id)
    values (${organizationId}::uuid, ${p.skillId}::uuid, ${p.userId}::uuid, ${baseVersion.id}::uuid,
            ${draft.id}::uuid)
    returning id, base_version_id, draft_id, updated_at`);
  const r = res.rows[0] as {
    id: string;
    base_version_id: string;
    draft_id: string | null;
    updated_at: unknown;
  };
  const fresh: Copy = {
    id: r.id,
    baseVersionId: r.base_version_id,
    draftId: r.draft_id,
    updatedAt: iso(r.updated_at),
  };
  const rows = rowsFor(base, tree, new Map());
  for (const row of rows) {
    await tx.execute(sql`
      insert into app.skill_working_files
        (organization_id, working_copy_id, owner_user_id, path, change, from_path, kind, text, object_key, bytes,
         sha256, base_sha256)
      values (${organizationId}::uuid, ${fresh.id}::uuid, ${p.userId}::uuid, ${row.path}, ${row.change},
              ${row.fromPath}, ${row.kind}, ${row.text}, ${row.objectKey}, ${row.bytes}, ${row.sha256},
              ${row.baseSha256})`);
  }
  return viewOf(p.skillId, refOf(baseVersion), fresh, base, rows);
}

// ---------------------------------------------------------------- Save version

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/u;

function semverParts(v: string): [number, number, number] | null {
  const m = SEMVER.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function bumped(v: [number, number, number], bump: SaveVersionRequest["bump"]): [number, number, number] {
  if (bump === "major") return [v[0] + 1, 0, 0];
  if (bump === "minor") return [v[0], v[1] + 1, 0];
  return [v[0], v[1], v[2] + 1];
}

const compareParts = (a: [number, number, number], b: [number, number, number]) =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** The chosen part of the base's version moves; past a later version already saved, it moves from the highest. */
function nextVersion(
  base: VersionFacts,
  versions: readonly VersionFacts[],
  bump: SaveVersionRequest["bump"],
): string {
  const parsed = versions.flatMap((v) => {
    const parts = semverParts(v.semver);
    return parts ? [parts] : [];
  });
  const highest = parsed.reduce<[number, number, number]>(
    (max, v) => (compareParts(v, max) > 0 ? v : max),
    [0, 0, 0],
  );
  let next = bumped(semverParts(base.semver) ?? highest, bump);
  if (compareParts(next, highest) <= 0) next = bumped(highest, bump);
  return next.join(".");
}

/** The bytes of a binary at `key`, checked against the size and digest the tree holds for it (422 naming the path). */
async function checkedBinary(ctx: SkillsCtx, e: Entry): Promise<Uint8Array> {
  if (!ctx.storage) throw new SkillStorageUnavailableError();
  if (!e.objectKey)
    throw new HttpError(422, "skill_invalid", "This file was never uploaded", { path: e.path });
  const head = await ctx.storage.head(e.objectKey);
  if (!head || head.size !== e.bytes) {
    throw new HttpError(422, "skill_invalid", "This file was never uploaded", { path: e.path });
  }
  const bytes = await getSkillObject(ctx.storage, e.objectKey);
  if (!bytes || bytes.byteLength !== e.bytes || sha256Of(bytes) !== e.sha256) {
    throw new HttpError(422, "skill_invalid", "This file is not the one that was announced", {
      path: e.path,
    });
  }
  // A program is not refused here: the version's scan flags it (`executable`) beside every other blocking finding, so
  // the Save version dialog lists them all at once (a secret's file and line too, D-28).
  return bytes;
}

/** Everyone who maintains the skill (`app.skill_maintainer`), the actor first: each gets one `skill.updated` frame. */
async function maintainersOf(tx: Tx, skillId: string, actorId: string): Promise<string[]> {
  const res = await tx.execute(sql`
    select m.user_id from app.org_members m
     where m.organization_id = ${tenantOf(tx).organizationId}::uuid and m.deactivated_at is null
       and m.user_id <> ${actorId}::uuid and app.skill_maintainer(${skillId}::uuid, m.user_id)`);
  return [actorId, ...(res.rows as { user_id: string }[]).map((r) => r.user_id)].sort(byCodePoint);
}

export type SaveWorkingCopyResult =
  | { ok: true; ref: SkillVersionRef }
  | { ok: false; conflict: SaveVersionConflict };

/**
 * `POST /skills/:id/working/save` (D-04, D-08, D-28, D-59): the copy becomes one immutable version. Under the skill's
 * version lock: a copy over an older version moves onto the newest one first (files changed only here move silently);
 * a file changed on both sides is a conflict, answered with the rebased copy kept (the caller commits, then answers 409
 * `skill_base_moved`). Then every binary is re-read and checked, the whole version is prepared and scanned like any
 * other, and stored (origin `editor`, the actor its author, the drafting agent beside her for a loaded draft, flagged
 * when it carries outside content). A personal skill's version is stable at once; a shared skill's is its candidate.
 * A loaded draft's card closes as her own act (`applyOwn`). Every maintainer gets one `skill.updated` frame.
 */
export async function saveWorkingCopy(
  tx: Tx,
  ctx: SkillsCtx,
  p: Actor & { request: SaveVersionRequest },
): Promise<SaveWorkingCopyResult> {
  const { organizationId } = tenantOf(tx);
  const skill = await maintained(tx, ctx, p, true);
  await lock(tx, `skill_versions:${organizationId}:${p.skillId}`);
  await lockCopy(tx, p);
  const versions = await versionsOf(tx, skill.id);
  const newest = newestOf(versions);
  const copy = await copyOf(tx, p);
  await checkGrowthCopy(tx, ctx, copy, p);
  let rows = await rowsOf(tx, copy, p.userId);
  if (!copy || rows.length === 0) throw skillInvalid("There is nothing to save");

  let base = await baseFilesOf(tx, copy.baseVersionId, true);
  if (copy.baseVersionId !== newest.id) {
    // The rows move onto the newest version: what only this copy changed applies there as it is.
    const before = rows;
    base = await baseFilesOf(tx, newest.id, true);
    const { tree, rec } = treeOf(base, rows);
    rows = rowsFor(base, tree, rec);
    await persist(tx, ctx, { ...p, copy, baseVersionId: newest.id, before, rows });
    if (rows.length === 0) throw skillInvalid("There is nothing to save");
  }
  const conflicts = rows.filter((r) => inConflict(base, r)).map((r) => r.path);
  if (conflicts.length > 0) {
    return { ok: false, conflict: { code: "skill_base_moved", current: refOf(newest), conflicts } };
  }

  const { tree } = treeOf(base, rows);
  const files: SkillVersionInputFile[] = [];
  for (const e of [...tree.values()].sort((a, b) => byCodePoint(a.path, b.path))) {
    if (e.kind === "text") files.push({ path: e.path, kind: "text", text: e.text ?? "" });
    else files.push({ path: e.path, kind: "binary", bytes: await checkedBinary(ctx, e) });
  }
  const prepared = await prepareSkillVersion(files, { knownOcwTools: KNOWN_OCW_TOOLS });
  if (!prepared.ok) throw preparedRefusal(prepared);
  if (prepared.blocked) throw skillBlocked(prepared.findings);
  if (prepared.frontmatter.name !== skill.name) {
    throw nameProblem(prepared.files.find((f) => f.path === SKILL_MD)?.text ?? "");
  }
  const same = await tx.execute(sql`
    select 1 from app.skill_versions
     where skill_id = ${skill.id}::uuid and manifest_sha256 = ${prepared.manifestSha256}`);
  if (same.rows.length > 0) throw skillInvalid("A version with exactly these files is already saved");

  const draft = copy.draftId ? await loadSkillDraft(tx, copy.draftId) : null;
  const ownDraft = draft && draft.ownerUserId === p.userId && draft.skillId === skill.id ? draft : null;
  const semver = nextVersion(newest, versions, p.request.bump);
  const act = async (): Promise<SkillVersionRef> => {
    const { versionId, seq } = await createSkillVersion(tx, ctx, {
      skillId: skill.id,
      files: prepared.files,
      frontmatter: prepared.frontmatter,
      manifestSha256: prepared.manifestSha256,
      findings: prepared.findings,
      semver,
      changelog: p.request.changelog,
      origin: "editor",
      authorUserId: p.userId,
      authorAgentId: ownDraft?.agentId ?? null,
      // D-33: what came from outside stays flagged until reviewed; a draft written after outside content brings it in.
      outsideContent: (newest.outsideContent && !newest.reviewed) || (ownDraft?.tainted ?? false),
    });
    if (skill.scope === "personal") {
      await tx.execute(sql`
        update app.skills set stable_version_id = ${versionId}::uuid, updated_at = now() where id = ${skill.id}::uuid`);
    } else {
      await tx.execute(sql`
        update app.skills set candidate_version_id = ${versionId}::uuid, updated_at = now()
         where id = ${skill.id}::uuid`);
    }
    await tx.execute(sql`delete from app.skill_working_copies where id = ${copy.id}::uuid`);
    if (ownDraft && (ownDraft.state === "pending" || ownDraft.state === "blocked")) {
      await closeSkillDraft(tx, { draftId: ownDraft.id, state: "saved", savedVersionId: versionId });
      // Manual edits supersede the evaluation of the original change.
      await settleGrowthDraft(tx, ctx, ownDraft, "stale");
    }
    return { seq, version: semver };
  };

  let ref: SkillVersionRef;
  if (ownDraft?.approvalRequestId && (ownDraft.state === "pending" || ownDraft.state === "blocked")) {
    try {
      ref = await ctx.approvals.applyOwn(
        tx,
        { id: ownDraft.approvalRequestId, kind: SKILL_SAVE_KIND, userId: p.userId },
        async (locked) => {
          await checkEditedGrowthDraft(tx, ctx, ownDraft, locked);
          return act();
        },
      );
    } catch (err) {
      // The card was decided or ran out meanwhile: the version is still hers to save, the card stays as it is.
      const closed =
        err instanceof HttpError &&
        (err.code === "approval_not_found" ||
          err.code === "approval_already_decided" ||
          err.code === "approval_expired");
      if (!closed || ownDraft.growthSuggestionId) throw err;
      ref = await act();
    }
  } else {
    ref = await act();
  }

  for (const userId of await maintainersOf(tx, skill.id, p.userId)) {
    await ctx.core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.skillUpdated, { skillId: skill.id });
  }
  return { ok: true, ref };
}
