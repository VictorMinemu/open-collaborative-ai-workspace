import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import {
  BUILTIN_TOOLS,
  CloneHostEntry,
  DEFAULT_CLONE_HOSTS,
  EventTypes,
  Id,
  isSkillPath,
  normalizeSkillText,
  type PreparedSkillVersion,
  parseSkillFrontmatter,
  prepareSkillVersion,
  type SkillFinding,
  SkillFinding as SkillFindingSchema,
  type SkillFrontmatter,
  type SkillImportBlock,
  type SkillImportItemView,
  SkillImportRefusalCode,
  type SkillImportUpdatedEvent,
  type SkillImportView,
  type SkillScanFile,
  STORE_SKILL_LIMITS,
  StoreSkillName,
  scanSkillVersion,
  skillManifestSha256,
  skillSha256,
  WORK_PROJECT_LIMITS,
} from "@ocw/contracts";
import {
  skillImportFiles,
  skillImportItems,
  skillImports,
  skills,
  type TenantCtx,
  type Tx,
  workZonePolicies,
} from "@ocw/db";
import {
  decideHost,
  isRefusedName,
  normalizeHost,
  PLATFORM_SERVICE_NAMES,
  REFUSED_NAMES,
} from "@ocw/egress-policy";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../../core";
import { canonicalHash } from "../../../lib/canonical-json";
import { EgressRefusedError, egressFor } from "../../../lib/egress";
import { conflict, forbidden, HttpError, notFound } from "../../../lib/errors";
import type { ObjectStorage } from "../../artifact";
import { AuthzDeniedError, createPermissionService, orgResource } from "../../organization";
import { isSkillMaintainer, skillAccess } from "../access";
import { assertNotCatalog } from "../read-only";
import { type ForgeTarget, forgeArchiveUrl } from "./forge";
import {
  parseSkillArchive,
  SKILL_ARCHIVE_CAPS,
  type SkillArchiveRefusalCode,
  type SkillArchiveSkill,
} from "./parse";

/**
 * Phase 07.27 (SKL-06; D-28, D-29, D-35, D-36, D-37, D-43, D-44, D-50, D-60): a skills import, from the request to the
 * preview the Import page shows. Applying the preview (creating the person's skills) is 07.27-28.
 *
 * 1. `startSkillImport`: the person needs `skill.create`. A ZIP gets a row `uploading` and a presigned PUT to
 *    `org/<org>/skill-imports/<user>/<import>/raw` (ids only; the file's name is never stored, logged or keyed). A Git
 *    URL is checked before any request: its shape (the shared clone URL rules, port 443), its host against the
 *    organization's allowed Git sites (`host_not_allowed`), then the fixed forge table (`forge_unsupported`); the row
 *    is `parsing` with the normalised URL (never with credentials) and the ref, and the parse job is queued with it.
 * 2. `markSkillImportUploaded`: the stored object must have the declared size → `parsing` and one parse job.
 * 3. `handleSkillImportParse` (the `skill_import.parse` job, as the import's owner): the bytes come from Garage (ZIP)
 *    or from the forge through `lib/egress.ts` (Git: public-only, IP-pinned, size-capped, 60 s, redirects never
 *    followed); they are read only by the bounded child (`parseSkillArchive`); the contracts pipeline
 *    (`prepareSkillVersion`, `scanSkillVersion`) runs here on its answer, per skill; the preview (items, files, the
 *    findings, name conflicts with the owner's personal skills and a hash over the items) is stored for 24 hours.
 *
 * Update from source (07.27-28, D-51, D-58; `?update=<skillId>`): `updateSkillId` on create names an imported personal
 * skill the person maintains (`assertUpdateTarget`); a Git update downloads the skill's stored URL and ref (the body's
 * URL is ignored), a ZIP update is a new upload; the caps apply as to any import. The parse lists only the skill's own
 * name as importable (its row names the skill as its target); every other skill in the archive is blocked. Applying it
 * (`apply.ts`) makes a new version only when the content changed.
 *
 * The person is the only reader (an explicit owner filter in every query, the owner-only policies as the backstop):
 * anyone else, an admin included, finds no such import (404 `import_not_found`). Realtime events and job payloads carry
 * ids only, logs `{ importId, code }`; nothing here writes an audit row (D-35's `skill.imported` is at apply).
 */

/** The person acting: the request's tenant context with its user. */
export type SkillImportViewer = TenantCtx & { userId: string };

/** A presigned upload lives this long (the attachments' and the 07.26 import's TTL). */
const PUT_TTL_SECONDS = 300;
/** An upload whose presigned URL is long dead no longer blocks the next import. */
const STALE_UPLOAD_MINUTES = 15;
/** A preview (and an unfinished upload) is kept a day; the object sweep removes what is left (D-29). */
const PREVIEW_HOURS = 24;
/** One forge download, connect to last byte (D-29). */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** The bodiless HEAD that names a GitHub commit. */
const HEAD_TIMEOUT_MS = 15_000;
const ONE_AT_A_TIME_UQ = "skill_imports_one_parsing_uq";
/** The view lists at most this many findings per skill, blocking ones first. */
const FINDINGS_MAX = 50;
const TITLE_MAX = STORE_SKILL_LIMITS.titleMax;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;

/** Every `ocw_*` tool the platform offers: what an `allowed-tools` token may name (D-55). */
export const KNOWN_OCW_TOOLS: readonly string[] = Object.values(BUILTIN_TOOLS).filter((name) =>
  name.startsWith("ocw_"),
);

// ---------------------------------------------------------------- keys (ids only, principle 7)

function idsOnly(...ids: string[]): void {
  if (!ids.every((id) => UUID.test(id))) throw new Error("skills import: object keys take uuids only");
}

/** `org/<org>/skill-imports/<user>/<import>/raw`: the uploaded ZIP, until it is read. */
export function skillImportRawKey(organizationId: string, userId: string, importId: string): string {
  idsOnly(organizationId, userId, importId);
  return `org/${organizationId}/skill-imports/${userId}/${importId}/raw`;
}

/** `org/<org>/skill-imports/<user>/<import>/<sha256>`: one staged binary file of a preview. */
export function skillImportFileKey(
  organizationId: string,
  userId: string,
  importId: string,
  sha256: string,
): string {
  idsOnly(organizationId, userId, importId);
  if (!SHA256.test(sha256)) throw new Error("skills import: object keys take a hex sha256 only");
  return `org/${organizationId}/skill-imports/${userId}/${importId}/${sha256}`;
}

// ---------------------------------------------------------------- refusals (§ 3.4, UI-SPEC § 8.3)

export const importNotFound = () => notFound("Import not found", "import_not_found");
export const stalePreview = () =>
  conflict("This import changed or is no longer open. Open it again.", "stale_preview");
const oneAtATime = () =>
  conflict("Another import is still being read. Wait for it to finish, then try again.", "one_at_a_time");
const urlInvalid = () => new HttpError(422, "url_invalid", "Enter the https address of a public repository.");

/** True for the one-upload-or-parse-per-person index's violation, direct or wrapped by Drizzle. */
function oneAtATimeViolation(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return (
    (e?.code ?? e?.cause?.code) === "23505" && (e?.constraint ?? e?.cause?.constraint) === ONE_AT_A_TIME_UQ
  );
}

// ---------------------------------------------------------------- the organization's allowed Git sites (D-29)

/** A stored Git site the egress rules refuse (mirrors the Work Zone policy's save check; read-side, fail-closed). */
function gitSiteRefused(entry: string): boolean {
  const host = normalizeHost(entry);
  if (isIP(host) !== 0) return true;
  const wildcard = host.startsWith("*.");
  const name = wildcard ? host.slice(2) : host;
  if (name.length === 0 || isRefusedName(name)) return true;
  if ((PLATFORM_SERVICE_NAMES as readonly string[]).includes(name)) return true;
  if (wildcard) {
    for (const refused of [...REFUSED_NAMES, ...PLATFORM_SERVICE_NAMES]) {
      if (refused.endsWith(`.${name}`)) return true;
    }
  }
  return false;
}

/**
 * The organization's allowed Git sites (07.22, the Work Zone policy), in the caller's tenant transaction. Read
 * fail-closed like the policy itself: an entry that no longer parses or that the egress rules refuse is dropped, never
 * replaced by the defaults (which could widen the list); the defaults apply only when the organization has no policy.
 */
export async function allowedGitSites(tx: Tx): Promise<string[]> {
  const [row] = await tx
    .select({ hosts: workZonePolicies.allowedCloneHosts })
    .from(workZonePolicies)
    .limit(1);
  if (!row) return [...DEFAULT_CLONE_HOSTS];
  if (!Array.isArray(row.hosts)) return [];
  const out: string[] = [];
  for (const raw of row.hosts) {
    const entry = CloneHostEntry.safeParse(raw);
    if (!entry.success || gitSiteRefused(entry.data) || out.includes(entry.data)) continue;
    if (out.length >= WORK_PROJECT_LIMITS.cloneHostsMax) break;
    out.push(entry.data);
  }
  return out;
}

/** Whether `host` (port 443) is one of `sites`, decided by the shared egress rules (allowlist, refused names). */
function siteAllowed(sites: readonly string[], host: string): boolean {
  return decideHost({ mode: "allowlist", allowHosts: sites, privateHosts: [], host, port: 443 }).allowed;
}

// ---------------------------------------------------------------- caps (D-29)

export async function announce(core: Core, tx: Tx, row: { id: string; ownerUserId: string }): Promise<void> {
  const ev: SkillImportUpdatedEvent = { importId: row.id };
  await core.realtime.appendEvent(tx, `user:${row.ownerUserId}`, EventTypes.skillImportUpdated, ev);
}

/**
 * The per-person caps, under the person's import lock, before a new import's row: the person's uploads older than 15
 * minutes become `expired` (their URL is dead; the raw keys returned are removed after the commit); five imports
 * started in the last 24 hours are the most (429 `daily_limit`); one upload or read at a time (409 `one_at_a_time`;
 * the partial unique index is the backstop).
 */
export async function assertSkillImportCaps(
  core: Core,
  tx: Tx,
  viewer: SkillImportViewer,
): Promise<string[]> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`skill-import:${viewer.userId}`}))`);
  const stale = await tx
    .update(skillImports)
    .set({ status: "expired", rawObjectKey: null })
    .where(
      and(
        eq(skillImports.ownerUserId, viewer.userId),
        eq(skillImports.status, "uploading"),
        sql`${skillImports.createdAt} < now() - make_interval(mins => ${STALE_UPLOAD_MINUTES})`,
      ),
    )
    .returning({
      id: skillImports.id,
      ownerUserId: skillImports.ownerUserId,
      rawObjectKey: skillImports.rawObjectKey,
    });
  for (const row of stale) await announce(core, tx, row);

  const [today] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(skillImports)
    .where(
      and(
        eq(skillImports.ownerUserId, viewer.userId),
        sql`${skillImports.createdAt} > now() - interval '24 hours'`,
      ),
    );
  if ((today?.n ?? 0) >= STORE_SKILL_LIMITS.importsPerDay) {
    throw new HttpError(429, "daily_limit", "You've imported 5 times today. Try again tomorrow.");
  }
  const [busy] = await tx
    .select({ id: skillImports.id })
    .from(skillImports)
    .where(
      and(
        eq(skillImports.ownerUserId, viewer.userId),
        sql`${skillImports.status} in ('uploading', 'parsing')`,
      ),
    )
    .limit(1);
  if (busy) throw oneAtATime();
  return stale.map((r) => skillImportRawKey(viewer.organizationId, viewer.userId, r.id));
}

/** The new row; the one-at-a-time index's violation (a race past the lock) is 409 `one_at_a_time`, never a 500. */
async function insertImport(tx: Tx, values: typeof skillImports.$inferInsert): Promise<void> {
  try {
    await tx.transaction(async (sp) => {
      await (sp as unknown as Tx).insert(skillImports).values(values);
    });
  } catch (err) {
    if (oneAtATimeViolation(err)) throw oneAtATime();
    throw err;
  }
}

/** Removes objects after a commit; a failure is left to the object sweep (07.27-27, Pitfall 11), logged by name only. */
export async function removeObjects(
  core: Core,
  storage: ObjectStorage | null,
  keys: string[],
): Promise<void> {
  if (!storage || keys.length === 0) return;
  try {
    await storage.remove(keys);
  } catch (err) {
    // The object sweep removes what is left (07.27-27); the error's name only.
    core.log.warn({ err: { name: (err as Error)?.name } }, "skills import objects not removed");
  }
}

// ---------------------------------------------------------------- 1. start (D-29, D-50, D-60)

/**
 * The create body as the route reads it: a ZIP's declared size of any positive integer (so a size over the server's
 * limit is answered 413 `too_large` as the page explains it, not a schema 400), and a Git URL and ref as text (so a
 * shape the forge table refuses is 422 `url_invalid`). `updateSkillId` (07.27-28) starts an Update from source; a Git
 * update needs no URL (the skill's stored one is used, any other is ignored).
 */
export const SkillImportBody = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("zip"),
    filename: z.string().min(1).max(255),
    bytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    updateSkillId: Id.optional(),
  }),
  z.strictObject({
    source: z.literal("git"),
    url: z.string().min(1).max(2048).optional(),
    ref: z.string().max(200).optional(),
    updateSkillId: Id.optional(),
  }),
]);
export type SkillImportBody = z.infer<typeof SkillImportBody>;

export type StartSkillImportResult = { importId: string; upload?: { url: string; expiresAt: string } };

/** `skill.create` for the viewer (every member by default; the Skills module can take it away, D-45). */
export async function assertCanCreate(core: Core, tx: Tx, viewer: SkillImportViewer): Promise<void> {
  const perms = createPermissionService(core);
  const decision = await perms.decide(
    tx,
    { kind: "user", userId: viewer.userId },
    "skill.create",
    orgResource(),
  );
  if (!decision.allowed) {
    throw new AuthzDeniedError(
      decision.denial ?? { permission: "skill.create", layer: "role", reason: "missing_permission" },
    );
  }
}

const expiry = () => new Date(Date.now() + PREVIEW_HOURS * 3_600_000);

/** The skill an Update from source refreshes: what the import and its apply need. */
export interface SkillUpdateTarget {
  id: string;
  name: string;
  title: string;
  source: { kind: "zip" | "git"; url?: string; ref?: string; commit?: string };
}

/**
 * The target of an Update from source (D-58), in the person's transaction: a skill they read (else 404
 * `skill_not_found`: an admin reads no one's personal skill, another organization's is not there), not a built-in catalog
 * skill (else 409 `skill_catalog_read_only`), maintain (else 403 `skill_not_maintainer`), personal and imported (a
 * recorded source, else 422 `skill_invalid`) and active (409 `skill_archived`). Checked when the import starts and again
 * when it is applied.
 */
export async function assertUpdateTarget(
  core: Core,
  tx: Tx,
  viewer: { userId: string },
  skillId: string,
): Promise<SkillUpdateTarget> {
  const skillNotFound = () => notFound("Skill not found", "skill_not_found");
  if (!UUID.test(skillId)) throw skillNotFound();
  const [skill] = await tx
    .select({
      id: skills.id,
      name: skills.name,
      title: skills.title,
      scope: skills.scope,
      state: skills.state,
      source: skills.source,
      catalogKey: skills.catalogKey,
    })
    .from(skills)
    .where(eq(skills.id, skillId))
    .limit(1);
  if (!skill || (await skillAccess(tx, { skillId, userId: viewer.userId })) === null) throw skillNotFound();
  // 07.45 (D-14): a built-in catalog skill is never updated from a source (409 `skill_catalog_read_only`).
  assertNotCatalog(skill);
  const perms = createPermissionService(core);
  if (!(await isSkillMaintainer(tx, perms, { skillId, userId: viewer.userId }))) {
    throw forbidden("Only the people who maintain this skill can do that", "skill_not_maintainer");
  }
  if (skill.scope !== "personal" || skill.source === null || typeof skill.source !== "object") {
    throw new HttpError(
      422,
      "skill_invalid",
      "This skill wasn't imported, so it has no source to update from.",
    );
  }
  if (skill.state !== "active") throw conflict("This skill is archived", "skill_archived");
  return { id: skill.id, name: skill.name, title: skill.title, source: skill.source };
}

/**
 * `POST /skill-imports` (D-29, D-50, D-60). ZIP: object storage present (503), the declared size within
 * `skillImportMaxBytes` (413 `too_large` with the limit, no row), the caps, the row `uploading`, then after the commit
 * a presigned PUT. Git: the URL's shape (422 `url_invalid`), its host among the organization's allowed Git sites (422
 * `host_not_allowed`, before any request), the forge table (422 `forge_unsupported`), the caps, the row `parsing` with
 * the normalised URL and ref, and the parse job (queued in the same transaction: it exists only if the row does).
 */
export async function startSkillImport(
  core: Core,
  storage: ObjectStorage | null,
  viewer: SkillImportViewer,
  req: SkillImportBody,
): Promise<StartSkillImportResult> {
  const importId = randomUUID();
  if (req.source === "zip") {
    const key = skillImportRawKey(viewer.organizationId, viewer.userId, importId);
    const stale = await core.db.withTenant(viewer, async (tx) => {
      await assertCanCreate(core, tx, viewer);
      if (req.updateSkillId !== undefined) await assertUpdateTarget(core, tx, viewer, req.updateSkillId);
      if (!storage) {
        throw new HttpError(503, "storage_unavailable", "File uploads are not available on this server.");
      }
      const limit = core.env.skillImportMaxBytes;
      if (req.bytes > limit) {
        throw new HttpError(413, "too_large", "This file is larger than imports can be.", { limit });
      }
      const keys = await assertSkillImportCaps(core, tx, viewer);
      await insertImport(tx, {
        id: importId,
        organizationId: viewer.organizationId,
        ownerUserId: viewer.userId,
        source: "zip",
        status: "uploading",
        rawObjectKey: key,
        rawBytes: req.bytes,
        updateSkillId: req.updateSkillId ?? null,
        expiresAt: expiry().toISOString(),
      });
      return keys;
    });
    await removeObjects(core, storage, stale);
    const upload = await (storage as ObjectStorage).presignPut(
      key,
      "application/octet-stream",
      req.bytes,
      PUT_TTL_SECONDS,
    );
    return { importId, upload: { url: upload.url, expiresAt: upload.expiresAt } };
  }

  const stale = await core.db.withTenant(viewer, async (tx) => {
    await assertCanCreate(core, tx, viewer);
    let input: { url: string; ref?: string };
    if (req.updateSkillId !== undefined) {
      // D-58: the skill's stored source, never the body's URL or ref.
      const { source } = await assertUpdateTarget(core, tx, viewer, req.updateSkillId);
      if (source.kind !== "git" || typeof source.url !== "string") {
        throw new HttpError(
          422,
          "skill_invalid",
          "This skill came from a ZIP file. Upload the new ZIP instead.",
        );
      }
      input = { url: source.url, ...(typeof source.ref === "string" ? { ref: source.ref } : {}) };
    } else {
      if (req.url === undefined) throw urlInvalid();
      input = { url: req.url, ...(req.ref === undefined ? {} : { ref: req.ref }) };
    }
    const target = await gitTarget(core, tx, input);
    if (!target.ok) throw gitRefusal(target);
    const keys = await assertSkillImportCaps(core, tx, viewer);
    await insertImport(tx, {
      id: importId,
      organizationId: viewer.organizationId,
      ownerUserId: viewer.userId,
      source: "git",
      // Normalised: the host and repository path only (never credentials, a query or a fragment, D-50).
      url: `https://${target.host}/${target.owner}/${target.repo}`,
      ref: target.ref,
      updateSkillId: req.updateSkillId ?? null,
      status: "parsing",
      expiresAt: expiry().toISOString(),
    });
    await core.jobs.sendInTx(
      tx,
      "skill_import.parse",
      { organizationId: viewer.organizationId, importId, ownerUserId: viewer.userId },
      { singletonKey: importId },
    );
    await announce(core, tx, { id: importId, ownerUserId: viewer.userId });
    return keys;
  });
  await removeObjects(core, storage, stale);
  return { importId };
}

type GitCheck =
  | ForgeTarget
  | { ok: false; code: "url_invalid" | "host_not_allowed" | "forge_unsupported"; sites?: string[] };

/**
 * The forge target of a Git URL, decided before any request (D-29, D-50): the forge table's shape rules, then the host
 * against the organization's allowed Git sites (in the caller's tenant transaction), then the table itself.
 */
async function gitTarget(core: Core, tx: Tx, input: { url: string; ref?: string }): Promise<GitCheck> {
  const shaped = forgeArchiveUrl(input, { testOrigins: core.env.skillForgeTestOrigins });
  // The table's refusal of the shape comes first; Bitbucket is decided after the allowance (it is a default site).
  if (!shaped.ok && shaped.code === "url_invalid") return { ok: false, code: "url_invalid" };
  const host = new URL(input.url).hostname.toLowerCase().replace(/\.$/, "");
  const sites = await allowedGitSites(tx);
  if (!siteAllowed(sites, host)) return { ok: false, code: "host_not_allowed", sites };
  return shaped;
}

function gitRefusal(check: Exclude<GitCheck, ForgeTarget>): HttpError {
  switch (check.code) {
    case "url_invalid":
      return urlInvalid();
    case "host_not_allowed":
      return new HttpError(422, "host_not_allowed", "This isn't an allowed Git site.", {
        allowedHosts: check.sites ?? [],
      });
    case "forge_unsupported":
      return new HttpError(
        422,
        "forge_unsupported",
        "We can't download repositories from this site. Download the ZIP and upload it.",
      );
  }
}

// ---------------------------------------------------------------- 2. uploaded

export type ImportRow = typeof skillImports.$inferSelect;

/** The import as its owner sees it, locked for the transaction when `lock`; null for anyone else's. */
export async function ownImport(
  tx: Tx,
  userId: string,
  importId: string,
  lock = false,
): Promise<ImportRow | null> {
  if (!UUID.test(importId)) return null;
  const q = tx
    .select()
    .from(skillImports)
    .where(and(eq(skillImports.id, importId), eq(skillImports.ownerUserId, userId)))
    .limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return row ?? null;
}

/**
 * `POST /skill-imports/:id/uploaded`: the import must still be `uploading` (else 409 `stale_preview`); the stored
 * object must exist with the declared size (checked outside any transaction), else the import fails, the object is
 * removed and the answer is 422 `failed`; then `parsing` and one ids-only `skill_import.parse` job.
 */
export async function markSkillImportUploaded(
  core: Core,
  storage: ObjectStorage | null,
  viewer: SkillImportViewer,
  importId: string,
): Promise<SkillImportView> {
  const claim = await core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    if (row.status !== "uploading" || row.rawObjectKey === null) throw stalePreview();
    return { key: row.rawObjectKey, bytes: row.rawBytes };
  });
  let stored: { size: number } | null = null;
  try {
    stored = storage ? await storage.head(claim.key) : null;
  } catch {
    stored = null;
  }
  if (stored === null || stored.size !== claim.bytes) {
    await core.db.withTenant(viewer, async (tx) => {
      const row = await ownImport(tx, viewer.userId, importId, true);
      if (row?.status !== "uploading") return;
      await tx
        .update(skillImports)
        .set({ status: "failed", refusalCode: "failed", rawObjectKey: null })
        .where(eq(skillImports.id, row.id));
      await announce(core, tx, row);
    });
    await removeObjects(core, storage, [claim.key]);
    throw new HttpError(422, "failed", "The upload did not arrive complete. Upload the ZIP again.");
  }
  return core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    if (row.status !== "uploading") throw stalePreview();
    await tx.update(skillImports).set({ status: "parsing" }).where(eq(skillImports.id, row.id));
    await core.jobs.sendInTx(
      tx,
      "skill_import.parse",
      { organizationId: viewer.organizationId, importId, ownerUserId: viewer.userId },
      { singletonKey: importId },
    );
    await announce(core, tx, row);
    return skillImportView(tx, viewer, importId);
  });
}

// ---------------------------------------------------------------- 3. parse (the job)

type ParseRefusal = SkillArchiveRefusalCode | "repo_unavailable" | "host_not_allowed";

/** The object's bytes, at most `max` (more is null: `too_large`); read outside any transaction. */
async function readRaw(storage: ObjectStorage, key: string, max: number): Promise<Uint8Array | null> {
  const stream = await storage.stream(key);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    size += b.length;
    if (size > max) {
      stream.destroy();
      return null;
    }
    chunks.push(b);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** A 40-hex commit in a redirect's `Location` (GitHub: `…/zip/<sha>`; the fake forge: `…/archive/<sha>.zip`). */
function commitOf(location: string | null): string | null {
  if (!location) return null;
  const m = /(?:^|[/=])([0-9a-f]{40})(?:\.zip)?(?:$|[/?#])/iu.exec(location);
  return m?.[1]?.toLowerCase() ?? null;
}

type Download = { ok: true; bytes: Uint8Array; commit: string | null } | { ok: false; code: ParseRefusal };

/**
 * The forge archive through `lib/egress.ts` (D-29, D-50): public addresses only, pinned, never a redirect followed.
 * When the table gives a `headUrl`, a bodiless HEAD first: a 404 is `repo_unavailable`, a 3xx is read for the commit in
 * its `Location` only (never requested). Then the GET, capped at `skillImportMaxBytes` and 60 s: any status but 2xx
 * (a redirect included) is `repo_unavailable`, the cap `too_large`, the deadline `timeout`.
 */
async function download(core: Core, target: ForgeTarget): Promise<Download> {
  const egress = egressFor(core.env);
  let commit: string | null = null;
  if (target.headUrl !== null) {
    try {
      const head = await egress.fetch(target.headUrl, { method: "HEAD" }, { timeoutMs: HEAD_TIMEOUT_MS });
      await head.body?.cancel().catch(() => undefined);
      if (head.status === 404 || head.status === 410) return { ok: false, code: "repo_unavailable" };
      if (head.status >= 300 && head.status < 400) commit = commitOf(head.headers.get("location"));
    } catch {
      // No commit is known; the download decides.
    }
  }
  try {
    const res = await egress.fetch(
      target.archiveUrl,
      { method: "GET" },
      { maxBytes: core.env.skillImportMaxBytes, timeoutMs: DOWNLOAD_TIMEOUT_MS },
    );
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, code: "repo_unavailable" };
    }
    return { ok: true, bytes: new Uint8Array(await res.arrayBuffer()), commit };
  } catch (err) {
    const code = err instanceof EgressRefusedError ? err.code : null;
    if (code === "too_large") return { ok: false, code: "too_large" };
    if (code === "timeout") return { ok: false, code: "timeout" };
    return { ok: false, code: "repo_unavailable" };
  }
}

interface StagedFile {
  path: string;
  kind: "text" | "binary";
  text?: string;
  bytes: Uint8Array;
  sha256: string;
}

/** One found skill as the preview stores it. */
interface StagedItem {
  name: string;
  folder: string;
  title: string | null;
  description: string | null;
  manifestSha256: string;
  findings: SkillFinding[];
  blocked: boolean;
  fileCount: number;
  bytes: number;
  /** Stored files: every file of a readable skill, none of a skill over its limits. */
  files: StagedFile[];
}

const utf8 = new TextEncoder();
const textBytes = (s: string) => utf8.encode(s);

/** Blocking findings first, then by path and line; at most 50. */
function sortFindings(findings: readonly SkillFinding[]): SkillFinding[] {
  const rank = (f: SkillFinding) => (f.severity === "block" ? 0 : 1);
  return [...findings]
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
        (a.line ?? 0) - (b.line ?? 0) ||
        (a.code < b.code ? -1 : a.code > b.code ? 1 : 0),
    )
    .slice(0, FINDINGS_MAX);
}

/** The first `max` characters (whole code points), trimmed. */
function clip(text: string, max: number): string {
  return Array.from(text.trim()).slice(0, max).join("").trim();
}

/** A preview title: `metadata.title`, else the body's first `# ` heading, else the name. */
function titleOf(frontmatter: SkillFrontmatter, body: string, name: string): string {
  const meta = frontmatter.metadata?.title;
  if (meta !== undefined && clip(meta, TITLE_MAX).length > 0) return clip(meta, TITLE_MAX);
  const heading = /^#[ \t]+(.+?)[ \t#]*$/mu.exec(body)?.[1];
  if (heading !== undefined && clip(heading, TITLE_MAX).length > 0) return clip(heading, TITLE_MAX);
  return name;
}

/** The skill's own folder name in the preview ("" for a root skill or a folder no store path can name). */
function folderOf(skill: SkillArchiveSkill): string {
  if (skill.layout === "root" || skill.dirName === null) return "";
  return isSkillPath(skill.dirName) ? skill.dirName : "";
}

/** The name a skill without a valid frontmatter is listed under: its folder if that is a store name. */
function fallbackName(skill: SkillArchiveSkill, index: number): string {
  const folder = StoreSkillName.safeParse(skill.dirName);
  return folder.success ? folder.data : `skill-${index + 1}`;
}

/**
 * One found skill through the contracts pipeline (D-28, D-43): `prepareSkillVersion` (normalise, limits, frontmatter,
 * scan, digest). A valid one keeps its frontmatter name (which wins over its folder), title and description; a skill
 * the child withheld (`problem`), over the store's limits or with an invalid `SKILL.md` is blocked: it is scanned all
 * the same (`scanSkillVersion`), so its findings are shown, and listed under its folder's name.
 */
async function stageSkill(skill: SkillArchiveSkill, index: number): Promise<StagedItem> {
  const folder = folderOf(skill);
  if (skill.problem !== null) {
    return {
      name: fallbackName(skill, index),
      folder,
      title: null,
      description: null,
      manifestSha256: await skillManifestSha256([]),
      findings: [],
      blocked: true,
      fileCount: 0,
      bytes: 0,
      files: [],
    };
  }
  const input = skill.files.map((f) =>
    f.kind === "text"
      ? { path: f.path, kind: "text" as const, text: f.text }
      : { path: f.path, kind: "binary" as const, bytes: new Uint8Array(Buffer.from(f.base64, "base64")) },
  );
  const prepared: PreparedSkillVersion = await prepareSkillVersion(input, { knownOcwTools: KNOWN_OCW_TOOLS });
  if (prepared.ok) {
    const name = prepared.frontmatter.name;
    return {
      name,
      folder,
      title: titleOf(prepared.frontmatter, prepared.body, name),
      description: prepared.frontmatter.description,
      manifestSha256: prepared.manifestSha256,
      findings: sortFindings(prepared.findings),
      blocked: prepared.blocked,
      fileCount: prepared.fileCount,
      bytes: prepared.bytes,
      files: prepared.files.filter((f) => isSkillPath(f.path)),
    };
  }
  // Not a version: still scanned and digested, so the preview can say why and show what it found.
  const files: StagedFile[] = [];
  for (const f of input) {
    const bytes = f.kind === "text" ? textBytes(normalizeSkillText(f.text)) : f.bytes;
    const staged: StagedFile = { path: f.path, kind: f.kind, bytes, sha256: await skillSha256(bytes) };
    if (f.kind === "text") staged.text = normalizeSkillText(f.text);
    files.push(staged);
  }
  const scanned: SkillScanFile[] = files.map((f) =>
    f.kind === "text"
      ? { path: f.path, kind: "text", text: f.text ?? "" }
      : { path: f.path, kind: "binary", bytes: f.bytes },
  );
  return {
    name: fallbackName(skill, index),
    folder,
    title: null,
    description: null,
    manifestSha256: await skillManifestSha256(files),
    findings: sortFindings(scanSkillVersion(scanned, { knownOcwTools: KNOWN_OCW_TOOLS })),
    blocked: true,
    fileCount: files.length,
    bytes: files.reduce((n, f) => n + f.bytes.byteLength, 0),
    // An invalid SKILL.md keeps its files (the preview reads why from SKILL.md); a skill over its limits keeps none.
    files: prepared.reason === "frontmatter" ? files.filter((f) => isSkillPath(f.path)) : [],
  };
}

/** The items of an archive's skills, in the child's D-44 order; a later skill with a name already listed is left out. */
async function stageSkills(found: readonly SkillArchiveSkill[]): Promise<StagedItem[]> {
  const items: StagedItem[] = [];
  const names = new Set<string>();
  for (const [index, skill] of found.entries()) {
    const item = await stageSkill(skill, index);
    if (names.has(item.name)) continue;
    names.add(item.name);
    items.push(item);
  }
  return items;
}

/** What the preview hash covers, per item. */
export interface SkillImportHashItem {
  name: string;
  manifestSha256: string;
  blocked: boolean;
  conflictSkillId: string | null;
}

/**
 * The preview's hash (T-0727-16-T; 07.27-28 binds apply to it): sha256 hex of the canonical JSON of the items sorted
 * by name, each `{ name, manifest_sha256, blocked, conflict_skill_id }`.
 */
export function skillImportPreviewHash(items: readonly SkillImportHashItem[]): string {
  const sorted = [...items]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((i) => ({
      name: i.name,
      manifest_sha256: i.manifestSha256,
      blocked: i.blocked,
      conflict_skill_id: i.conflictSkillId,
    }));
  return canonicalHash(sorted);
}

type ParseOutcome =
  | { ok: true; items: StagedItem[]; commit: string | null }
  | { ok: false; code: ParseRefusal };

/** The archive's bytes (Garage or the forge), read by the bounded child, staged per skill. */
async function readImport(
  core: Core,
  storage: ObjectStorage | null,
  claim: { source: "zip" | "git"; rawKey: string | null; rawBytes: number; target: ForgeTarget | null },
): Promise<ParseOutcome> {
  const max = core.env.skillImportMaxBytes;
  let bytes: Uint8Array;
  let commit: string | null = null;
  if (claim.source === "zip") {
    if (!storage || claim.rawKey === null) return { ok: false, code: "failed" };
    const raw = await readRaw(storage, claim.rawKey, Math.min(claim.rawBytes, max));
    if (raw === null) return { ok: false, code: "too_large" };
    bytes = raw;
  } else {
    if (claim.target === null) return { ok: false, code: "repo_unavailable" };
    const got = await download(core, claim.target);
    if (!got.ok) return got;
    bytes = got.bytes;
    commit = got.commit;
  }
  const read = await parseSkillArchive(
    bytes,
    { ...SKILL_ARCHIVE_CAPS, inputBytes: Math.min(SKILL_ARCHIVE_CAPS.inputBytes, max) },
    { log: core.log },
  );
  if (!read.ok) return read;
  const items = await stageSkills(read.skills);
  if (items.some((i) => i.files.some((f) => f.kind === "binary")) && !storage)
    return { ok: false, code: "failed" };
  return { ok: true, items, commit };
}

/**
 * The `skill_import.parse` job (ids only, D-36), run as the import's owner (the owner-only policies hide the row from
 * anyone else): claims a `parsing` import (a Git one's host is checked against the allowed sites again), reads its
 * bytes outside any transaction, has the bounded child read them, stages each skill (the contracts pipeline and the
 * scanner), puts the binaries under id-only keys, then in one transaction stores the items, their files, the name
 * conflicts with the owner's personal skills, the hash and `ready` for 24 hours with one ids-only object sweep queued
 * at that expiry; or `failed` with its code. The owner hears `skill_import.updated`; the raw upload is removed after.
 * A job for an import that is no longer `parsing` does nothing.
 */
export async function handleSkillImportParse(
  core: Core,
  storage: ObjectStorage | null,
  data: { organizationId: string; importId: string; ownerUserId: string },
): Promise<void> {
  const owner: SkillImportViewer = { organizationId: data.organizationId, userId: data.ownerUserId };
  const claim = await core.db.withTenant(owner, async (tx) => {
    const row = await ownImport(tx, data.ownerUserId, data.importId, true);
    if (row?.status !== "parsing") return null;
    let target: ForgeTarget | null = null;
    let refusal: ParseRefusal | null = null;
    if (row.source === "git") {
      const check =
        row.url === null
          ? ({ ok: false, code: "url_invalid" } as const)
          : await gitTarget(core, tx, { url: row.url, ...(row.ref === null ? {} : { ref: row.ref }) });
      if (check.ok) target = check;
      else refusal = check.code === "host_not_allowed" ? "host_not_allowed" : "repo_unavailable";
    }
    return { source: row.source, rawKey: row.rawObjectKey, rawBytes: row.rawBytes, target, refusal };
  });
  if (!claim) return;

  let outcome: ParseOutcome;
  if (claim.refusal !== null) {
    outcome = { ok: false, code: claim.refusal };
  } else {
    try {
      outcome = await readImport(core, storage, claim);
    } catch {
      outcome = { ok: false, code: "failed" };
    }
  }

  // The binaries go to object storage before the rows that name them (Pitfall 11: an orphan is swept, a row never
  // names a missing object).
  const staged: string[] = [];
  if (outcome.ok && storage) {
    const keys = new Map<string, Uint8Array>();
    for (const item of outcome.items) {
      for (const f of item.files) {
        if (f.kind !== "binary") continue;
        keys.set(skillImportFileKey(data.organizationId, data.ownerUserId, data.importId, f.sha256), f.bytes);
      }
    }
    try {
      for (const [key, bytes] of keys) {
        await storage.put(key, bytes, "application/octet-stream");
        staged.push(key);
      }
    } catch {
      await removeObjects(core, storage, staged);
      staged.length = 0;
      outcome = { ok: false, code: "failed" };
    }
  }

  const stored = await core.db.withTenant(owner, async (tx) => {
    const row = await ownImport(tx, data.ownerUserId, data.importId, true);
    if (row?.status !== "parsing") return false;
    if (!outcome.ok) {
      await tx
        .update(skillImports)
        .set({ status: "failed", refusalCode: outcome.code, rawObjectKey: null })
        .where(eq(skillImports.id, row.id));
      await announce(core, tx, row);
      return true;
    }
    const items = outcome.items;
    const hashed = await previewItems(tx, data.ownerUserId, row.updateSkillId, items);
    for (const [n, item] of items.entries()) {
      const itemId = randomUUID();
      await tx.insert(skillImportItems).values({
        id: itemId,
        organizationId: data.organizationId,
        importId: row.id,
        ownerUserId: data.ownerUserId,
        name: item.name,
        folder: item.folder,
        title: item.title,
        description: item.description,
        manifestSha256: item.manifestSha256,
        findings: item.findings,
        blocked: hashed[n]?.blocked ?? true,
        conflictSkillId: hashed[n]?.conflictSkillId ?? null,
        fileCount: item.fileCount,
        bytes: item.bytes,
      });
      if (item.files.length > 0) {
        await tx.insert(skillImportFiles).values(
          item.files.map((f) => ({
            organizationId: data.organizationId,
            itemId,
            ownerUserId: data.ownerUserId,
            path: f.path,
            kind: f.kind,
            text: f.kind === "text" ? (f.text ?? "") : null,
            objectKey:
              f.kind === "binary"
                ? skillImportFileKey(data.organizationId, data.ownerUserId, data.importId, f.sha256)
                : null,
            bytes: f.bytes.byteLength,
            sha256: f.sha256,
          })),
        );
      }
    }
    const parsedAt = new Date();
    const expiresAt = new Date(parsedAt.getTime() + PREVIEW_HOURS * 3_600_000);
    await tx
      .update(skillImports)
      .set({
        status: "ready",
        previewHash: skillImportPreviewHash(hashed),
        skillCount: items.length,
        commit: outcome.commit,
        parsedAt: parsedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        rawObjectKey: null,
      })
      .where(eq(skillImports.id, row.id));
    // An expired preview's objects are removed even before the daily sweep runs (ids only; 07.27-27's handler).
    await core.jobs.sendInTx(
      tx,
      "skill_object.sweep",
      { organizationId: data.organizationId },
      { startAfter: expiresAt },
    );
    await announce(core, tx, row);
    return true;
  });
  if (!outcome.ok) core.log.warn({ importId: data.importId, code: outcome.code }, "skills import refused");
  // The import moved on meanwhile (discarded): what this job staged is not named by any row.
  if (!stored) await removeObjects(core, storage, staged);
  // D-29: the raw upload is gone once it was read, whatever the outcome.
  if (stored && claim.rawKey !== null) await removeObjects(core, storage, [claim.rawKey]);
}

/**
 * What the preview stores and hashes per item. A new import: each item's name conflict with the owner's personal
 * skills. An Update from source: only the target skill's own name is importable, its row naming the target (the page
 * says "Saves a new version of your …"); every other item is blocked, as is every item when the target is no longer
 * readable.
 */
async function previewItems(
  tx: Tx,
  ownerUserId: string,
  updateSkillId: string | null,
  items: readonly StagedItem[],
): Promise<SkillImportHashItem[]> {
  const base = (i: StagedItem) => ({ name: i.name, manifestSha256: i.manifestSha256 });
  if (updateSkillId === null) {
    const conflicts = await personalSkillsNamed(
      tx,
      ownerUserId,
      items.map((i) => i.name),
    );
    return items.map((i) => ({
      ...base(i),
      blocked: i.blocked,
      conflictSkillId: conflicts.get(i.name) ?? null,
    }));
  }
  const [target] = await tx
    .select({ name: skills.name })
    .from(skills)
    .where(eq(skills.id, updateSkillId))
    .limit(1);
  return items.map((i) =>
    i.name === target?.name
      ? { ...base(i), blocked: i.blocked, conflictSkillId: updateSkillId }
      : { ...base(i), blocked: true, conflictSkillId: null },
  );
}

/** The owner's personal skills by name (archived ones included: the name stays taken, D-43). */
async function personalSkillsNamed(
  tx: Tx,
  ownerUserId: string,
  names: string[],
): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const rows = await tx
    .select({ id: skills.id, name: skills.name })
    .from(skills)
    .where(
      and(eq(skills.ownerUserId, ownerUserId), eq(skills.scope, "personal"), inArray(skills.name, names)),
    );
  return new Map(rows.map((r) => [r.name, r.id]));
}

// ---------------------------------------------------------------- discard and today (D-29, R13)

/**
 * Deletes an import's staged files (and, with `items`, its items) in the caller's transaction, answering the binary
 * object keys they named so the caller removes them after the commit (a row never names a missing object, Pitfall 11).
 */
export async function clearStagedImport(
  tx: Tx,
  ownerUserId: string,
  importId: string,
  opts: { items: boolean },
): Promise<string[]> {
  const itemIds = tx
    .select({ id: skillImportItems.id })
    .from(skillImportItems)
    .where(and(eq(skillImportItems.importId, importId), eq(skillImportItems.ownerUserId, ownerUserId)));
  const files = await tx
    .delete(skillImportFiles)
    .where(and(eq(skillImportFiles.ownerUserId, ownerUserId), inArray(skillImportFiles.itemId, itemIds)))
    .returning({ objectKey: skillImportFiles.objectKey });
  if (opts.items) {
    await tx
      .delete(skillImportItems)
      .where(and(eq(skillImportItems.importId, importId), eq(skillImportItems.ownerUserId, ownerUserId)));
  }
  return [...new Set(files.map((f) => f.objectKey).filter((k): k is string => k !== null))];
}

/**
 * `POST /skill-imports/:id/discard` (D-29): the owner's import, whatever its state but `applied` (409 `stale_preview`),
 * becomes `discarded`: its items and files are deleted, the hash cleared, and after the commit its raw upload and staged
 * objects are removed. A parse job still running finds it no longer `parsing` and removes what it staged. Discarding a
 * discarded import changes nothing (200). 404 `import_not_found` for anyone else's.
 */
export async function discardSkillImport(
  core: Core,
  storage: ObjectStorage | null,
  viewer: SkillImportViewer,
  importId: string,
): Promise<SkillImportView> {
  const out = await core.db.withTenant(viewer, async (tx) => {
    const row = await ownImport(tx, viewer.userId, importId, true);
    if (!row) throw importNotFound();
    if (row.status === "applied") throw stalePreview();
    const keys = await clearStagedImport(tx, viewer.userId, row.id, { items: true });
    if (row.rawObjectKey !== null) keys.push(row.rawObjectKey);
    if (row.status !== "discarded" || row.rawObjectKey !== null || row.previewHash !== null) {
      await tx
        .update(skillImports)
        .set({ status: "discarded", rawObjectKey: null, previewHash: null })
        .where(eq(skillImports.id, row.id));
      await announce(core, tx, row);
    }
    return { view: await skillImportView(tx, viewer, row.id), keys };
  });
  await removeObjects(core, storage, out.keys);
  return out.view;
}

/** `GET /me/skill-imports/today`: what the Import page shows before an import (UI-SPEC § 8.1). */
export interface SkillImportsToday {
  /** Imports the person started in the last 24 hours (the daily cap's own count). */
  count: number;
  limit: number;
  /** The organization's allowed Git sites (the Work Zone policy, read fail-closed). */
  allowedHosts: string[];
  /** The largest upload; null when the server has no object storage (only a Git URL works). */
  maxBytes: number | null;
}

/** Today's count for the viewer, the daily limit, the allowed Git sites and the upload cap, in their transaction. */
export async function skillImportsToday(
  core: Core,
  storage: ObjectStorage | null,
  tx: Tx,
  viewer: { userId: string },
): Promise<SkillImportsToday> {
  const [today] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(skillImports)
    .where(
      and(
        eq(skillImports.ownerUserId, viewer.userId),
        sql`${skillImports.createdAt} > now() - interval '24 hours'`,
      ),
    );
  return {
    count: today?.n ?? 0,
    limit: STORE_SKILL_LIMITS.importsPerDay,
    allowedHosts: await allowedGitSites(tx),
    maxBytes: storage ? core.env.skillImportMaxBytes : null,
  };
}

// ---------------------------------------------------------------- views (R13)

const StoredFindings = z.array(SkillFindingSchema).max(FINDINGS_MAX);

const SCRIPT_EXTENSIONS = /\.(?:sh|bash|zsh|fish|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd)$/iu;
/** A script: under `scripts/` or with a script extension (UI-SPEC § 6.1, the review's order). */
const isScript = (path: string) => path.startsWith("scripts/") || SCRIPT_EXTENSIONS.test(path);

type ItemRow = typeof skillImportItems.$inferSelect;

/** Why a blocked item is blocked (UI-SPEC § 8.4): its first blocking finding, its SKILL.md, or its limits. */
function blockOf(
  item: ItemRow,
  findings: SkillFinding[],
  skillMd: { text: string | null } | undefined,
): SkillImportBlock | undefined {
  if (!item.blocked) return undefined;
  const finding = findings.find((f) => f.severity === "block");
  if (finding) return { kind: "finding", finding };
  if (skillMd?.text != null) {
    const parsed = parseSkillFrontmatter(skillMd.text);
    if (!parsed.ok) return { kind: "frontmatter", reason: parsed.reason };
  } else if (skillMd !== undefined) {
    // A SKILL.md that is not text has no frontmatter.
    return { kind: "frontmatter", reason: "missing_frontmatter" };
  }
  return { kind: "limits" };
}

function itemView(
  item: ItemRow,
  files: readonly { path: string; kind: string; text: string | null }[],
  updateSkillId: string | null,
): SkillImportItemView {
  const parsed = StoredFindings.safeParse(item.findings);
  const findings = parsed.success ? parsed.data : [];
  const skillMd = files.find((f) => f.path === "SKILL.md");
  // An Update from source's other skills are blocked as not part of the update, not for a reason of their own.
  const outsideUpdate = updateSkillId !== null && item.conflictSkillId !== updateSkillId;
  const blockedBy = outsideUpdate
    ? undefined
    : blockOf(item, findings, skillMd && { text: skillMd.kind === "text" ? skillMd.text : null });
  const status = item.blocked
    ? "blocked"
    : item.conflictSkillId !== null
      ? "conflict"
      : findings.length > 0
        ? "warnings"
        : "ok";
  const title = item.title !== null && item.title.length > 0 ? item.title : item.name;
  return {
    name: item.name,
    folder: item.folder === "" || isSkillPath(item.folder) ? item.folder : "",
    title: clip(title, TITLE_MAX) || item.name,
    description: item.description ?? "",
    fileCount: item.fileCount,
    scriptCount: files.filter((f) => isScript(f.path)).length,
    bytes: item.bytes,
    findings,
    status,
    ...(blockedBy ? { blockedBy } : {}),
    conflictSkillId: item.conflictSkillId,
    appliedSkillId: item.appliedSkillId,
  };
}

const iso = (v: string | Date) => new Date(v).toISOString();

/**
 * `GET /skill-imports/:id` (R13): the owner's import, its refusal, its origin (Git: host, repository path, ref and the
 * commit when known; a ZIP's file name was never kept), the preview hash and each found skill sorted by name, with its
 * findings, status, block reason and name conflict. 404 `import_not_found` for anyone else's.
 */
export async function skillImportView(
  tx: Tx,
  viewer: { userId: string },
  importId: string,
): Promise<SkillImportView> {
  const row = await ownImport(tx, viewer.userId, importId);
  if (!row) throw importNotFound();
  const items = await tx
    .select()
    .from(skillImportItems)
    .where(and(eq(skillImportItems.importId, row.id), eq(skillImportItems.ownerUserId, viewer.userId)));
  const files =
    items.length === 0
      ? []
      : await tx
          .select({
            itemId: skillImportFiles.itemId,
            path: skillImportFiles.path,
            kind: skillImportFiles.kind,
            // Only SKILL.md's text is read (a blocked item's reason); every other file is a path.
            text: sql<
              string | null
            >`case when ${skillImportFiles.path} = 'SKILL.md' then ${skillImportFiles.text} end`,
          })
          .from(skillImportFiles)
          .where(
            and(
              inArray(
                skillImportFiles.itemId,
                items.map((i) => i.id),
              ),
              eq(skillImportFiles.ownerUserId, viewer.userId),
            ),
          );
  const filesOf = new Map<string, { path: string; kind: string; text: string | null }[]>();
  for (const f of files) {
    const list = filesOf.get(f.itemId) ?? [];
    list.push(f);
    filesOf.set(f.itemId, list);
  }
  const refusal = row.refusalCode === null ? null : SkillImportRefusalCode.safeParse(row.refusalCode);
  const origin = originOf(row);
  return {
    id: row.id,
    source: row.source,
    status: row.status,
    ...(refusal === null ? {} : { refusal: refusal.success ? refusal.data : "failed" }),
    ...(origin ? { origin } : {}),
    updateSkillId: row.updateSkillId,
    previewHash: row.previewHash,
    skills: items
      .map((item) => itemView(item, filesOf.get(item.id) ?? [], row.updateSkillId))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    createdAt: iso(row.createdAt),
    expiresAt: iso(row.expiresAt),
  };
}

/** A Git import's origin from its stored, normalised URL; none for a ZIP. */
function originOf(row: ImportRow): SkillImportView["origin"] | undefined {
  if (row.source !== "git" || row.url === null || !URL.canParse(row.url)) return undefined;
  const url = new URL(row.url);
  const path = url.pathname.replace(/^\/+|\/+$/gu, "");
  return {
    host: url.hostname,
    ...(path.length > 0 && path.length <= 500 ? { path } : {}),
    ...(row.ref !== null && row.ref.length <= 100 ? { ref: row.ref } : {}),
    ...(row.commit !== null && /^[0-9a-f]{7,40}$/u.test(row.commit) ? { commit: row.commit } : {}),
  };
}
