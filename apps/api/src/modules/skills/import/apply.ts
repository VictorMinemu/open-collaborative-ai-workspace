import { createHash } from "node:crypto";
import {
  type ApplySkillImportRequest,
  type PreparedSkillVersion,
  prepareSkillVersion,
  type SkillVersionInputFile,
  STORE_SKILL_LIMITS,
} from "@ocw/contracts";
import { skillImportFiles, skillImportItems, skillImports, skills, skillVersions, type Tx } from "@ocw/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { badRequest, conflict, HttpError } from "../../../lib/errors";
import type { SkillsCtx } from "../index";
import { createPersonalSkill, createSkillVersion, type SkillVersionInput } from "../store";
import {
  announce,
  assertCanCreate,
  assertUpdateTarget,
  clearStagedImport,
  type ImportRow,
  importNotFound,
  KNOWN_OCW_TOOLS,
  ownImport,
  removeObjects,
  type SkillImportViewer,
  stalePreview,
} from "./service";

/**
 * Phase 07.27-28 (SKL-06; D-29, D-33, D-35, D-37, D-43, D-51, D-58; T-0727-28-T/-E/-I): applying an import's preview.
 *
 * One tenant transaction as the person. The import is locked (`FOR UPDATE`) and must be theirs (404 otherwise, an admin
 * included), `ready`, unexpired and bound to the hash they saw (409 `stale_preview`); then the chosen names are checked
 * all or nothing (a name the preview does not hold 400, a blocked skill 422 `skill_blocked_in_import`, a name the
 * person already uses 409 `name_conflict`, the personal cap 409 `skill_cap_reached`) and every chosen skill is read back
 * from the staged files through the contracts pipeline again, before the first write. Then each becomes the person's
 * personal skill (origin `import`, outside content, the source recorded on the skill) with one `skill.imported` audit
 * row of ids, counts and the closed source kind. The import is `applied`, its staged files are deleted and, after the
 * commit, their objects removed. Nothing here clears the outside-content flag: only a maintainer's Mark as reviewed
 * does (07.27-27).
 *
 * Update from source (D-51, D-58): the import names its target skill. Only that skill's row can be chosen (the others
 * are blocked); the person must still read, maintain and be able to update it. When a version of the skill already has
 * the chosen manifest hash (the D-51 `computedHash`), the answer is `unchanged` and nothing is written but the import,
 * which is `discarded`; otherwise one new version (origin `import`, outside content, a patch bump, changelog "Updated
 * from source") becomes the stable one, the skill's source follows the import, and one `skill.imported` row is written.
 */

export type ApplySkillImportResult =
  | { outcome: "created"; skills: { skillId: string; name: string; title: string }[] }
  | { outcome: "version"; skillId: string; versionId: string; seq: number; semver: string; title: string }
  | { outcome: "unchanged"; skillId: string };

type ItemRow = typeof skillImportItems.$inferSelect;

const blockedInImport = () =>
  new HttpError(
    422,
    "skill_blocked_in_import",
    "A skill you picked can't be imported. Pick only the others.",
  );
const nameConflict = () =>
  conflict("You already have a skill with this name. Rename yours first.", "name_conflict");
const capReached = (room: number) =>
  conflict(
    `You can have ${STORE_SKILL_LIMITS.personalSkills} skills. You have room for ${Math.max(room, 0)} more.`,
    "skill_cap_reached",
  );

/** "1.4.2" → "1.4.3"; anything else → the next major after `seq` (an update is a patch, D-58). */
export function patchSemver(current: { seq: number; version: string } | null): string {
  if (!current) return "1.0.0";
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(current.version);
  if (!m) return `${current.seq + 1}.0.0`;
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
}

const UPDATED_FROM_SOURCE = "Updated from source";

/** A chosen skill read back from its staged files: the version to store. */
interface ReadyItem {
  item: ItemRow;
  prepared: Extract<PreparedSkillVersion, { ok: true }>;
}

/** The import's source as `skills.source` keeps it (never in audit, realtime or a job). */
function sourceOf(row: ImportRow): { kind: "zip" | "git"; url?: string; ref?: string; commit?: string } {
  if (row.source === "zip") return { kind: "zip" };
  return {
    kind: "git",
    ...(row.url !== null ? { url: row.url } : {}),
    ...(row.ref !== null ? { ref: row.ref } : {}),
    ...(row.commit !== null ? { commit: row.commit } : {}),
  };
}

/**
 * The staged files of `item` (text from the row, binaries from object storage, each checked against its sha256) through
 * `prepareSkillVersion` again: the version must still be readable, unblocked and have the digest the preview hashed;
 * anything else means the staged import changed (409 `stale_preview`) or the skill cannot be stored (422).
 */
async function readBack(ctx: SkillsCtx, tx: Tx, item: ItemRow): Promise<ReadyItem> {
  const files = await tx
    .select()
    .from(skillImportFiles)
    .where(and(eq(skillImportFiles.itemId, item.id), eq(skillImportFiles.ownerUserId, item.ownerUserId)));
  const input: SkillVersionInputFile[] = [];
  for (const f of files) {
    if (f.kind === "text") {
      input.push({ path: f.path, kind: "text", text: f.text ?? "" });
      continue;
    }
    if (!ctx.storage) {
      throw new HttpError(503, "storage_unavailable", "File uploads are not available on this server.");
    }
    if (f.objectKey === null) throw stalePreview();
    const head = await ctx.storage.head(f.objectKey);
    if (!head || head.size !== f.bytes) throw stalePreview();
    const bytes = await ctx.storage.rangeGet(f.objectKey, head.size);
    if (createHash("sha256").update(bytes).digest("hex") !== f.sha256) throw stalePreview();
    input.push({ path: f.path, kind: "binary", bytes });
  }
  const prepared = await prepareSkillVersion(input, { knownOcwTools: KNOWN_OCW_TOOLS });
  if (!prepared.ok || prepared.blocked) throw blockedInImport();
  if (prepared.manifestSha256 !== item.manifestSha256 || prepared.frontmatter.name !== item.name) {
    throw stalePreview();
  }
  return { item, prepared };
}

function versionOf(ready: ReadyItem, authorUserId: string): Omit<SkillVersionInput, "semver" | "changelog"> {
  return {
    files: ready.prepared.files,
    frontmatter: ready.prepared.frontmatter,
    manifestSha256: ready.prepared.manifestSha256,
    findings: ready.prepared.findings,
    origin: "import",
    authorUserId,
    authorAgentId: null,
    // D-29, D-33: an import is outside content until a maintainer marks it reviewed; the import never clears it.
    outsideContent: true,
  };
}

async function auditImported(
  ctx: SkillsCtx,
  tx: Tx,
  viewer: SkillImportViewer,
  p: { importId: string; skillId: string; versionId: string; sourceKind: "zip" | "git"; ready: ReadyItem },
): Promise<void> {
  await ctx.core.audit.record(tx, {
    action: "skill.imported",
    resourceType: "skill",
    resourceId: p.skillId,
    actorKind: "user",
    actorId: viewer.userId,
    userId: viewer.userId,
    // D-35: ids, counts and the closed source kind; never a URL, a name, a path or any text.
    metadata: {
      importId: p.importId,
      skillId: p.skillId,
      versionId: p.versionId,
      sourceKind: p.sourceKind,
      fileCount: p.ready.prepared.fileCount,
      bytes: p.ready.prepared.bytes,
    },
  });
}

/** Closes the import as `status` and deletes its staged files (with its items when `items`); answers the keys. */
async function closeImport(
  ctx: SkillsCtx,
  tx: Tx,
  row: ImportRow,
  status: "applied" | "discarded",
): Promise<string[]> {
  const keys = await clearStagedImport(tx, row.ownerUserId, row.id, { items: status === "discarded" });
  await tx
    .update(skillImports)
    .set(
      status === "applied"
        ? { status, appliedAt: sql`now()`, rawObjectKey: null }
        : { status, previewHash: null, rawObjectKey: null },
    )
    .where(eq(skillImports.id, row.id));
  await announce(ctx.core, tx, row);
  return keys;
}

/**
 * `POST /skill-imports/:id/apply { names, previewHash }` (D-29, D-58): the chosen skills of the person's ready preview,
 * all or nothing (see the file comment). Answers `created` with each new skill's id, name and title; an Update from
 * source answers `version` (the new version) or `unchanged`.
 */
export async function applySkillImport(
  ctx: SkillsCtx,
  viewer: SkillImportViewer,
  importId: string,
  req: ApplySkillImportRequest,
): Promise<ApplySkillImportResult> {
  const out = await ctx.core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    // Decided again at apply (security review): the person may have lost skill.create since the preview.
    await assertCanCreate(ctx.core, tx, viewer);
    const [live] = await tx
      .select({ live: sql<boolean>`${skillImports.expiresAt} > now()` })
      .from(skillImports)
      .where(eq(skillImports.id, row.id));
    if (
      row.status !== "ready" ||
      live?.live !== true ||
      row.previewHash === null ||
      row.previewHash !== req.previewHash
    ) {
      throw stalePreview();
    }

    const items = await tx
      .select()
      .from(skillImportItems)
      .where(and(eq(skillImportItems.importId, row.id), eq(skillImportItems.ownerUserId, viewer.userId)));
    const byName = new Map(items.map((i) => [i.name, i]));
    const chosen: ItemRow[] = [];
    for (const name of req.names) {
      const item = byName.get(name);
      if (!item) throw badRequest("Pick skills from this preview.", "invalid_request");
      chosen.push(item);
    }
    if (chosen.some((i) => i.blocked)) throw blockedInImport();
    if (row.updateSkillId !== null) {
      // Only the target's own row is importable; its conflict is the target itself.
      const [item] = chosen;
      if (chosen.length !== 1 || !item || item.conflictSkillId !== row.updateSkillId) throw blockedInImport();
      return updateFromSource(ctx, tx, viewer, row, row.updateSkillId, item);
    }
    if (chosen.some((i) => i.conflictSkillId !== null)) throw nameConflict();

    const [have] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(skills)
      .where(
        and(eq(skills.ownerUserId, viewer.userId), eq(skills.scope, "personal"), eq(skills.state, "active")),
      );
    const room = STORE_SKILL_LIMITS.personalSkills - (have?.n ?? 0);
    if (chosen.length > room) throw capReached(room);

    // Every chosen skill is read back before the first write.
    const ready: ReadyItem[] = [];
    for (const item of chosen) ready.push(await readBack(ctx, tx, item));

    const created: { skillId: string; name: string; title: string }[] = [];
    const source = sourceOf(row);
    for (const r of ready) {
      const title = r.item.title !== null && r.item.title.length > 0 ? r.item.title : r.item.name;
      let made: { skillId: string; versionId: string };
      try {
        made = await createPersonalSkill(tx, ctx, {
          ownerUserId: viewer.userId,
          name: r.item.name,
          title,
          description: r.prepared.frontmatter.description,
          version: versionOf(r, viewer.userId),
          actorUserId: viewer.userId,
        });
      } catch (err) {
        // A name taken since the preview (the store's own check) is the same choice the conflict asks for.
        if (err instanceof HttpError && err.code === "skill_name_taken") throw nameConflict();
        throw err;
      }
      await tx.update(skills).set({ source, updatedAt: sql`now()` }).where(eq(skills.id, made.skillId));
      await tx
        .update(skillImportItems)
        .set({ appliedSkillId: made.skillId })
        .where(eq(skillImportItems.id, r.item.id));
      await auditImported(ctx, tx, viewer, {
        importId: row.id,
        skillId: made.skillId,
        versionId: made.versionId,
        sourceKind: row.source,
        ready: r,
      });
      created.push({ skillId: made.skillId, name: r.item.name, title });
    }
    const keys = await closeImport(ctx, tx, row, "applied");
    return { result: { outcome: "created" as const, skills: created }, keys };
  });
  await removeObjects(ctx.core, ctx.storage, out.keys);
  return out.result;
}

/** The update half of `applySkillImport`, in its transaction (see the file comment). */
async function updateFromSource(
  ctx: SkillsCtx,
  tx: Tx,
  viewer: SkillImportViewer,
  row: ImportRow,
  skillId: string,
  item: ItemRow,
): Promise<{ result: ApplySkillImportResult; keys: string[] }> {
  const target = await assertUpdateTarget(ctx.core, tx, viewer, skillId);
  const [same] = await tx
    .select({ id: skillVersions.id })
    .from(skillVersions)
    .where(and(eq(skillVersions.skillId, skillId), eq(skillVersions.manifestSha256, item.manifestSha256)))
    .limit(1);
  if (same) {
    // D-58: no change, no version, no audit; the import is done with.
    const keys = await closeImport(ctx, tx, row, "discarded");
    return { result: { outcome: "unchanged", skillId }, keys };
  }
  const ready = await readBack(ctx, tx, item);
  const [base] = await tx
    .select({ seq: skillVersions.seq, version: skillVersions.semver })
    .from(skillVersions)
    .where(eq(skillVersions.skillId, skillId))
    .orderBy(desc(skillVersions.seq))
    .limit(1);
  const semver = patchSemver(base ?? null);
  const { versionId, seq } = await createSkillVersion(tx, ctx, {
    ...versionOf(ready, viewer.userId),
    skillId,
    semver,
    changelog: UPDATED_FROM_SOURCE,
  });
  // A personal skill's new version is stable at once (D-04); the skill mirrors it and keeps where it came from.
  await tx
    .update(skills)
    .set({
      stableVersionId: versionId,
      description: ready.prepared.frontmatter.description,
      source: sourceOf(row),
      outsideContent: true,
      updatedAt: sql`now()`,
    })
    .where(eq(skills.id, skillId));
  await tx.update(skillImportItems).set({ appliedSkillId: skillId }).where(eq(skillImportItems.id, item.id));
  await auditImported(ctx, tx, viewer, {
    importId: row.id,
    skillId,
    versionId,
    sourceKind: row.source,
    ready,
  });
  const keys = await closeImport(ctx, tx, row, "applied");
  return { result: { outcome: "version", skillId, versionId, seq, semver, title: target.title }, keys };
}
