import {
  type BuiltinSkillView,
  isSkillPath,
  parseSkillFrontmatter,
  prepareSkillVersion,
  SKILL_PACKS_PER_SKILL_MAX,
  SKILL_VERSION_LABELS,
  type SkillAccessView,
  type SkillDetailView,
  type SkillDiffView,
  type SkillFactsView,
  type SkillFileChange,
  type SkillFileContentView,
  type SkillFileTreeView,
  type SkillFinding,
  type SkillPageTab,
  SkillSourceView,
  type SkillUsageView,
  type SkillVersionLabel,
  type SkillVersionRef,
  type SkillVersionView,
  STORE_SKILL_LIMITS,
  tokenizeAllowedTools,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import type { Core } from "../../core";
import { forbidden, HttpError } from "../../lib/errors";
import { contentDisposition, GET_TTL_SECONDS, type ObjectStorage } from "../artifact";
import {
  orgResource,
  type PermissionService,
  type ResourceFacts,
  unitResource,
  workProjectResource,
} from "../organization";
import { catalogSkills } from "./catalog";
import { KNOWN_OCW_TOOLS } from "./drafts";
import { loadSkillVersionFiles, textPage } from "./files";
import {
  builtinTitle,
  loadViewerFacts,
  maintains,
  personName,
  readableSkills,
  type SkillBase,
  scanCounts,
  scopeOf,
  viewerStateOf,
} from "./lists";
import type { SystemSkills } from "./loader";
import { listSkillRules } from "./rules";
import { listSkillGrants } from "./share";
import { skillUsage30d } from "./uses";

/**
 * Phase 07.27-11 (D-06, D-16, D-37, D-62; UI-SPEC R4, § 2.1 … § 2.6, § 2.10a): one skill's page. Every function starts
 * from the readable set (`app.skill_access(skill, viewer)` in SQL, through `readableSkills`) in the viewer's own tenant
 * transaction; an unknown, foreign, unreadable or malformed id, version or path is the one 404 `skill_not_found`, byte
 * for byte (T-0727-11-I: no answer ever tells a skill exists to someone who may not read it). Versions, files, reviews
 * and working copies are read under RLS too, so a row the viewer may not see is simply absent.
 *
 * A binary leaves only as a short-lived presigned GET issued after that decision (T-0727-11-I3): forced attachment,
 * the id-and-hash key of `skillObjectKey`, and a neutral download name (`file.<ext>`), so no skill path ever lands in a
 * URL (proxy and object-store logs keep URLs). Skill text is data in the answer only: never a log or audit line.
 */

const NOT_FOUND_MESSAGE = "Skill not found";

/** The single 404 of every skill read and act (one code, one message, so every unreadable cause answers the same). */
export function notFound(): HttpError {
  return new HttpError(404, "skill_not_found", NOT_FOUND_MESSAGE);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SKILL_ENTRY = "SKILL.md";
const SCRIPT_EXTENSIONS = /\.(py|sh|bash|zsh|js|mjs|cjs|ts|rb|pl|ps1)$/iu;

const iso = (value: unknown): string => new Date(value as string).toISOString();
const clip = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);

/** The readable skill (D-06), or the one 404 (the page reads and the install acts start here). */
export async function readableSkill(tx: Tx, viewerId: string, skillId: string): Promise<SkillBase> {
  if (!UUID.test(skillId)) throw notFound();
  const [base] = await readableSkills(tx, viewerId, sql`s.id = ${skillId}::uuid`);
  if (!base) throw notFound();
  return base;
}

// ---------------------------------------------------------------- versions

type VersionDb = {
  id: string;
  seq: number | string;
  semver: string;
  changelog: string | null;
  origin: string;
  author_user_id: string | null;
  author_name: string | null;
  author_agent_id: string | null;
  agent_name: string | null;
  created_at: unknown;
  outside_content: boolean;
  reviewed_at: unknown;
  reviewed_by: string | null;
  reviewer_name: string | null;
  scan: unknown;
  file_count: number | string;
  bytes: number | string;
  manifest_sha256: string;
};

interface VersionRow {
  id: string;
  seq: number;
  semver: string;
  db: VersionDb;
}

/** The skill's versions the viewer reads, newest first. */
async function versionsOf(tx: Tx, skillId: string, path?: string): Promise<VersionRow[]> {
  const res = await tx.execute(sql`
    select v.id, v.seq, v.semver, v.changelog, v.origin, v.author_user_id, am.display_name as author_name,
           v.author_agent_id, ag.name as agent_name, v.created_at, v.outside_content, v.reviewed_at, v.reviewed_by,
           rm.display_name as reviewer_name, v.scan, v.file_count, v.bytes, v.manifest_sha256
      from app.skill_versions v
      left join app.org_members am on am.organization_id = v.organization_id and am.user_id = v.author_user_id
      left join app.agents ag on ag.organization_id = v.organization_id and ag.id = v.author_agent_id
      left join app.org_members rm on rm.organization_id = v.organization_id and rm.user_id = v.reviewed_by
     where v.skill_id = ${skillId}::uuid
       ${
         path
           ? sql`and exists (
         select 1 from app.skill_files f
         where f.version_id = v.id and f.path = ${path}
           and f.sha256 is distinct from (
             select previous.sha256 from app.skill_versions pv
             join app.skill_files previous on previous.version_id = pv.id and previous.path = f.path
             where pv.skill_id = v.skill_id and pv.seq = v.seq - 1
           )
       )`
           : sql``
       }
     order by v.seq desc`);
  return (res.rows as VersionDb[]).map((db) => ({ id: db.id, seq: Number(db.seq), semver: db.semver, db }));
}

const refOf = (v: VersionRow): SkillVersionRef => ({ seq: v.seq, version: v.semver });

/** A `:seq` path segment: a positive integer, or null (the caller answers the one 404). */
function seqOf(raw: string): number | null {
  if (!/^[1-9][0-9]{0,8}$/u.test(raw)) return null;
  return Number(raw);
}

// ---------------------------------------------------------------- files

type FileDb = {
  path: string;
  kind: string;
  text: string | null;
  object_key: string | null;
  bytes: number | string;
  sha256: string;
};

interface FileRow {
  path: string;
  kind: "text" | "binary";
  text: string | null;
  objectKey: string | null;
  bytes: number;
  sha256: string;
}

const fileOf = (r: FileDb): FileRow => ({
  path: r.path,
  kind: r.kind === "binary" ? "binary" : "text",
  text: r.text,
  objectKey: r.object_key,
  bytes: Number(r.bytes),
  sha256: r.sha256,
});

/** A version's files with their text (binaries without bytes), as the viewer may read them (RLS). */
async function filesOf(tx: Tx, versionId: string, withText: boolean): Promise<FileRow[]> {
  const res = await tx.execute(sql`
    select path, kind, ${withText ? sql`text` : sql`null::text as text`}, object_key, bytes, sha256
      from app.skill_files where version_id = ${versionId}::uuid`);
  return (res.rows as FileDb[]).map(fileOf);
}

/**
 * UI-SPEC § 2.4: `SKILL.md` first, then at every level folders before files, each alphabetical (code-point order, the
 * order the database's `collate "C"` gives).
 */
export function compareTreePaths(a: string, b: string): number {
  if (a === b) return 0;
  if (a === SKILL_ENTRY) return -1;
  if (b === SKILL_ENTRY) return 1;
  const sa = a.split("/");
  const sb = b.split("/");
  for (let i = 0; i < Math.min(sa.length, sb.length); i++) {
    const x = sa[i] as string;
    const y = sb[i] as string;
    if (x === y) continue;
    const xDir = i < sa.length - 1;
    const yDir = i < sb.length - 1;
    if (xDir !== yDir) return xDir ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return sa.length - sb.length;
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const isScript = (path: string) => path.startsWith("scripts/") || SCRIPT_EXTENSIONS.test(path);

/** A neutral download name that keeps only a short, plain extension of the path. */
function downloadName(path: string): string {
  const ext = /\.([A-Za-z0-9]{1,10})$/u.exec(path)?.[1];
  return ext ? `file.${ext.toLowerCase()}` : "file";
}

// ---------------------------------------------------------------- the page

type ReviewDb = {
  id: string;
  version_id: string;
  kind: string;
  status: string;
  target_scope: string;
  target_unit_id: string | null;
  requested_by: string;
  requester_name: string | null;
  decided_at: unknown;
  created_at: unknown;
};

async function reviewsOf(tx: Tx, skillId: string): Promise<ReviewDb[]> {
  const res = await tx.execute(sql`
    select r.id, r.version_id, r.kind, r.status, r.target_scope, r.target_unit_id, r.requested_by,
           m.display_name as requester_name, r.decided_at, r.created_at
      from app.skill_reviews r
      left join app.org_members m on m.organization_id = r.organization_id and m.user_id = r.requested_by
     where r.skill_id = ${skillId}::uuid
     order by r.created_at desc, r.id`);
  return res.rows as ReviewDb[];
}

/** Whether the viewer holds `skill.publish` on a review's target (the decision route decides again). */
async function mayDecideReview(
  tx: Tx,
  perms: PermissionService,
  viewerId: string,
  review: ReviewDb,
): Promise<boolean> {
  let target: ResourceFacts | null = null;
  if (review.target_scope === "org") target = orgResource();
  else if (review.target_unit_id) {
    const res = await tx.execute(sql`
      select u.path, u.kind, u.created_by,
             exists (select 1 from app.unit_memberships m
                      where m.unit_id = u.id and m.user_id = ${viewerId}::uuid) as direct_member
        from app.org_units u where u.id = ${review.target_unit_id}::uuid`);
    const unit = res.rows[0] as
      | {
          path: string[];
          kind: "department" | "team" | "project" | null;
          created_by: string | null;
          direct_member: boolean;
        }
      | undefined;
    if (unit) {
      target = unitResource(
        {
          id: review.target_unit_id,
          path: unit.path,
          ...(unit.kind ? { kind: unit.kind } : {}),
          createdBy: unit.created_by,
          viewerIsMember: unit.direct_member,
        },
        viewerId,
      );
    }
  }
  if (!target) return false;
  return (await perms.decide(tx, { kind: "user", userId: viewerId }, "skill.publish", target)).allowed;
}

/** `source` as host, repository path, ref and a short commit only (UI-SPEC § 2.3; D-29), else nothing. */
function sourceView(raw: unknown): SkillFactsView["source"] {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  if (s.kind === "zip" || s.kind === "git") out.kind = s.kind;
  if (typeof s.url === "string") {
    try {
      const url = new URL(s.url);
      if (url.hostname) out.host = clip(url.hostname, 253);
      const path = url.pathname.replace(/^\/+/u, "").replace(/\.git$/u, "");
      if (path) out.path = clip(path, 500);
    } catch {
      // A source URL that does not parse shows no host or path.
    }
  }
  if (typeof s.ref === "string" && s.ref) out.ref = clip(s.ref, 100);
  if (typeof s.commit === "string" && /^[0-9a-f]{7,40}$/u.test(s.commit)) out.commit = s.commit.slice(0, 12);
  if (typeof s.filename === "string" && s.filename) out.filename = clip(s.filename, 255);
  const parsed = SkillSourceView.safeParse(out);
  return parsed.success ? parsed.data : undefined;
}

/** The shown version's facts and body (UI-SPEC § 2.3 order), read from its `SKILL.md` through the one parser (D-01). */
function factsOf(
  skillMd: string | null,
  files: FileRow[],
  source: unknown,
): { facts: SkillFactsView; body: string; description: string | null } {
  const parsed = skillMd === null ? null : parseSkillFrontmatter(skillMd);
  const facts: SkillFactsView = {
    allowedTools: [],
    otherKeys: {},
    fileCount: files.length,
    scriptCount: files.filter((f) => isScript(f.path)).length,
  };
  if (!parsed?.ok) {
    const view = sourceView(source);
    if (view) facts.source = view;
    return { facts, body: skillMd ?? "", description: null };
  }
  const fm = parsed.frontmatter;
  const ordered: SkillFactsView = {
    ...(fm.license !== undefined ? { license: clip(fm.license, 200) } : {}),
    ...(fm.compatibility !== undefined ? { compatibility: fm.compatibility } : {}),
    ...(fm.metadata !== undefined ? { metadata: fm.metadata } : {}),
    allowedTools: tokenizeAllowedTools(fm.allowedTools)
      .filter((t) => t.length <= 200)
      .slice(0, 100),
    otherKeys: Object.fromEntries(
      Object.entries(fm.otherKeys)
        .filter(([k]) => k.length <= 64)
        .map(([k, v]) => [k, clip(v, 8192)]),
    ),
    fileCount: facts.fileCount,
    scriptCount: facts.scriptCount,
  };
  const view = sourceView(source);
  if (view) ordered.source = view;
  return { facts: ordered, body: parsed.body, description: fm.description };
}

type SkillExtraDb = { source: unknown; updated_at: unknown; owner_name: string | null };

/** `GET /skills/:id` (R4): header, facts, body, strips, tabs and acts of the shown version (`?v=` or the running one). */
export async function skillDetail(
  tx: Tx,
  perms: PermissionService,
  p: { viewerId: string; skillId: string; seq?: number },
): Promise<SkillDetailView> {
  const base = await readableSkill(tx, p.viewerId, p.skillId);
  const facts = await loadViewerFacts(tx, p.viewerId);
  const maintainer = await maintains(tx, perms, p.viewerId, base);
  const versions = await versionsOf(tx, base.id);
  const extraRes = await tx.execute(sql`
    select s.source, s.updated_at, m.display_name as owner_name
      from app.skills s
      left join app.org_members m on m.organization_id = s.organization_id and m.user_id = s.owner_user_id
     where s.id = ${base.id}::uuid`);
  const extra = extraRes.rows[0] as SkillExtraDb | undefined;
  if (!extra) throw notFound();
  const byId = new Map(versions.map((v) => [v.id, v]));
  const eff = facts.effective.get(base.id);
  const running = eff && !eff.hiddenBy ? byId.get(eff.versionId) : undefined;
  const stable = base.stableVersionId ? byId.get(base.stableVersionId) : undefined;
  const candidate = base.candidateVersionId ? byId.get(base.candidateVersionId) : undefined;

  let shown: VersionRow | undefined;
  if (p.seq !== undefined) shown = versions.find((v) => v.seq === p.seq);
  else shown = running ?? stable ?? candidate ?? versions[0];
  if (!shown) throw notFound();

  const files = await filesOf(tx, shown.id, false);
  const mdRes = await tx.execute(sql`
    select text from app.skill_files where version_id = ${shown.id}::uuid and path = ${SKILL_ENTRY}`);
  const skillMd = (mdRes.rows[0] as { text: string | null } | undefined)?.text ?? null;
  const { facts: factsView, body, description } = factsOf(skillMd, files, extra.source);

  const viewer = viewerStateOf(base, facts, maintainer);
  const tabs: SkillPageTab[] = ["overview", "files", "versions", "usage"];
  if (maintainer) tabs.push("access");

  const personal = base.scope === "personal";
  const owner = base.access === "owner";
  // A catalog skill (07.45 D-20) is read-only content published by OCW: no Share, Publish or Delete; Required and
  // Archive stay with its maintainers under today's rules.
  const catalog = base.catalogKey !== null;
  let othersInstall = false;
  if (personal && owner) {
    // What `DELETE /skills/:id` refuses with `skill_shared_with_others` (lifecycle.ts `skillHeldByOthers`): a share,
    // or an install by anyone but the owner.
    const others = await tx.execute(sql`
      select 1 from app.skill_shares where skill_id = ${base.id}::uuid
      union all
      select 1 from app.skill_installs
       where skill_id = ${base.id}::uuid and not (subject = 'user' and subject_id = ${p.viewerId}::uuid)
      limit 1`);
    othersInstall = others.rows.length > 0;
  }
  const acts: SkillDetailView["acts"] = {
    share: !catalog && personal && maintainer,
    publish: !catalog && personal && maintainer,
    enforce: !personal && maintainer,
    archive: maintainer,
    delete: !catalog && personal && owner && !othersInstall,
  };
  if (maintainer && !acts.delete) acts.deleteReason = personal && owner ? "installed_by_others" : "scoped";

  const view: SkillDetailView = {
    id: base.id,
    name: base.name,
    title: base.title,
    description: clip(
      description?.trim() || base.description.trim() || base.title,
      STORE_SKILL_LIMITS.descriptionMax,
    ),
    scope: scopeOf(base),
    owner: base.ownerUserId ? { id: base.ownerUserId, name: personName(extra.owner_name) } : null,
    viewer,
    stable: stable ? refOf(stable) : null,
    candidate: candidate ? refOf(candidate) : null,
    running: running ? refOf(running) : null,
    shown: refOf(shown),
    body,
    facts: factsView,
    outsideContent: shown.db.outside_content === true,
    archived: base.state === "archived",
    updatedAt: iso(extra.updated_at),
    tabs,
    acts,
  };

  if (base.catalogKey !== null) {
    const loaded = await catalogSkills();
    view.catalog = {
      packs: loaded
        .packsOf(base.catalogKey)
        .slice(0, SKILL_PACKS_PER_SKILL_MAX)
        .map((pack) => ({ id: pack.id, title: pack.title })),
    };
  }

  const offer = facts.offers.get(base.id);
  if (offer) view.offer = offer;

  const reviews = await reviewsOf(tx, base.id);
  if (!personal) {
    const published = reviews.find((r) => r.kind === "publish" && r.status === "approved");
    if (published?.decided_at) {
      view.published = {
        at: iso(published.decided_at),
        by: { id: published.requested_by, name: personName(published.requester_name) },
      };
    }
  }
  if (maintainer) {
    const pending = reviews.find((r) => r.status === "pending");
    const pendingVersion = pending ? byId.get(pending.version_id) : undefined;
    if (pending && pendingVersion) {
      view.pendingReview = {
        reviewId: pending.id,
        seq: pendingVersion.seq,
        mayDecide: await mayDecideReview(tx, perms, p.viewerId, pending),
      };
    }
    const copy = await ownWorkingCopy(tx, p.viewerId, base.id);
    if (copy) {
      const baseVersion = byId.get(copy.baseVersionId);
      if (baseVersion) view.workingCopy = { baseSeq: baseVersion.seq, changedFiles: copy.files.length };
    }
  }
  return view;
}

/** A stored `skill_versions.origin` as views name it (an unknown value reads as `editor`). */
function versionOrigin(origin: string): SkillVersionView["origin"] {
  return origin === "agent" || origin === "import" || origin === "catalog" ? origin : "editor";
}

/** `GET /skills/:id/versions` (§ 2.6): newest first; finding counts only for the people who maintain the skill. */
export async function skillVersions(
  tx: Tx,
  perms: PermissionService,
  p: { viewerId: string; skillId: string; path?: string | undefined },
): Promise<SkillVersionView[]> {
  const base = await readableSkill(tx, p.viewerId, p.skillId);
  const facts = await loadViewerFacts(tx, p.viewerId);
  const maintainer = await maintains(tx, perms, p.viewerId, base);
  const versions = await versionsOf(tx, base.id, p.path);
  const reviews = await reviewsOf(tx, base.id);
  const eff = facts.effective.get(base.id);
  const own = facts.installs.get(base.id);
  return versions.map((v) => {
    const labels = new Set<SkillVersionLabel>();
    if (v.id === base.stableVersionId) labels.add("stable");
    if (v.id === base.candidateVersionId) labels.add("candidate");
    if (own?.pinnedVersionId === v.id) labels.add("pinned");
    if (eff?.mandatory && eff.versionId === v.id) labels.add("required");
    const latest = reviews.find((r) => r.version_id === v.id);
    if (latest?.status === "pending") labels.add("in_review");
    if (latest?.status === "rejected") labels.add("not_approved");
    const db = v.db;
    return {
      id: v.id,
      seq: v.seq,
      version: v.semver,
      changelog: db.changelog === null ? null : clip(db.changelog, STORE_SKILL_LIMITS.changelogMax),
      origin: versionOrigin(db.origin),
      author: {
        // A catalog version is authored by nobody (07.45 D-06/D-07): its publisher is OCW.
        user:
          db.origin === "catalog" || db.author_user_id === null
            ? null
            : { id: db.author_user_id, name: personName(db.author_name) },
        agent: db.author_agent_id
          ? { id: db.author_agent_id, name: clip(db.agent_name?.trim() || "Agent", 200) }
          : null,
      },
      createdAt: iso(db.created_at),
      outsideContent: db.outside_content === true,
      reviewed:
        db.reviewed_at && db.reviewed_by
          ? { by: { id: db.reviewed_by, name: personName(db.reviewer_name) }, at: iso(db.reviewed_at) }
          : null,
      findings: maintainer ? scanCounts(db.scan) : { block: 0, warn: 0 },
      labels: SKILL_VERSION_LABELS.filter((l) => labels.has(l)),
      fileCount: Number(db.file_count),
      bytes: Number(db.bytes),
      manifestSha256: db.manifest_sha256,
    };
  });
}

// ---------------------------------------------------------------- the working copy (D-59)

type WorkingFileDb = {
  path: string;
  change: string;
  from_path: string | null;
  kind: string | null;
  text: string | null;
  object_key: string | null;
  bytes: number | string;
  sha256: string | null;
};

interface WorkingCopy {
  baseVersionId: string;
  files: WorkingFileDb[];
}

/** The viewer's own working copy of the skill (owner-only rows, read under her RLS), else null. */
async function ownWorkingCopy(tx: Tx, viewerId: string, skillId: string): Promise<WorkingCopy | null> {
  const res = await tx.execute(sql`
    select id, base_version_id from app.skill_working_copies
     where skill_id = ${skillId}::uuid and owner_user_id = ${viewerId}::uuid`);
  const copy = res.rows[0] as { id: string; base_version_id: string } | undefined;
  if (!copy) return null;
  const files = await tx.execute(sql`
    select path, change, from_path, kind, text, object_key, bytes, sha256 from app.skill_working_files
     where working_copy_id = ${copy.id}::uuid and owner_user_id = ${viewerId}::uuid`);
  return { baseVersionId: copy.base_version_id, files: files.rows as WorkingFileDb[] };
}

interface TreeSource {
  source: SkillFileTreeView["source"];
  versionId: string;
  copy: WorkingCopy | null;
}

/** The tree a `:seq` names: a saved version, or (`working`, maintainers only) the viewer's copy over its base. */
async function treeSource(
  tx: Tx,
  perms: PermissionService,
  p: { viewerId: string; skillId: string; seq: string },
): Promise<TreeSource> {
  const base = await readableSkill(tx, p.viewerId, p.skillId);
  const versions = await versionsOf(tx, base.id);
  if (p.seq === "working") {
    if (!(await maintains(tx, perms, p.viewerId, base))) throw notFound();
    const copy = await ownWorkingCopy(tx, p.viewerId, base.id);
    const baseId = copy?.baseVersionId ?? versions[0]?.id;
    const version = versions.find((v) => v.id === baseId);
    if (!version) throw notFound();
    return { source: { kind: "working", baseSeq: version.seq }, versionId: version.id, copy };
  }
  const seq = seqOf(p.seq);
  const version = seq === null ? undefined : versions.find((v) => v.seq === seq);
  if (!version) throw notFound();
  return { source: { kind: "version", seq: version.seq }, versionId: version.id, copy: null };
}

const CHANGE_OF: Readonly<Record<string, SkillFileChange>> = {
  added: "new",
  modified: "changed",
  renamed: "new",
  deleted: "deleted",
};

/** `GET /skills/:id/versions/:seq/files` (§ 2.4): the tree, `SKILL.md` first, with the working copy's changes. */
export async function skillFileTree(
  tx: Tx,
  perms: PermissionService,
  p: { viewerId: string; skillId: string; seq: string },
): Promise<SkillFileTreeView> {
  const tree = await treeSource(tx, perms, p);
  const entries = new Map<string, SkillFileTreeView["files"][number]>();
  for (const f of await filesOf(tx, tree.versionId, false)) {
    entries.set(f.path, { path: f.path, kind: f.kind, bytes: f.bytes, sha256: f.sha256, change: "none" });
  }
  for (const w of tree.copy?.files ?? []) {
    if (!isSkillPath(w.path)) continue;
    const change = CHANGE_OF[w.change];
    if (!change) continue;
    if (w.change === "renamed" && w.from_path) {
      const moved = entries.get(w.from_path);
      if (moved) entries.set(w.from_path, { ...moved, change: "deleted" });
    }
    if (change === "deleted") {
      const kept = entries.get(w.path);
      if (kept) entries.set(w.path, { ...kept, change: "deleted" });
      continue;
    }
    if (!w.sha256) continue;
    entries.set(w.path, {
      path: w.path,
      kind: w.kind === "binary" ? "binary" : "text",
      bytes: Number(w.bytes),
      sha256: w.sha256,
      change,
    });
  }
  const files = [...entries.values()].sort((a, b) => compareTreePaths(a.path, b.path));
  return { source: tree.source, files };
}

/**
 * `GET /skills/:id/versions/:seq/files/*` (§ 2.5): a text file in pages of up to `textBytes` from `offset` (a stored
 * text file is never larger, so it answers whole); a binary only as a presigned download (no bytes through the API).
 * A saved version is read-only; the maintainer's working tree is editable.
 */
export async function skillFileContent(
  tx: Tx,
  ctx: { perms: PermissionService; storage: ObjectStorage | null },
  p: { viewerId: string; skillId: string; seq: string; path: string; offset?: number },
): Promise<SkillFileContentView> {
  if (!isSkillPath(p.path)) throw notFound();
  const tree = await treeSource(tx, ctx.perms, p);
  let file: FileRow | undefined;
  const working = tree.copy?.files.find((w) => w.path === p.path);
  if (working) {
    if (working.change === "deleted" || !working.sha256) throw notFound();
    file = {
      path: working.path,
      kind: working.kind === "binary" ? "binary" : "text",
      text: working.text,
      objectKey: working.object_key,
      bytes: Number(working.bytes),
      sha256: working.sha256,
    };
  } else {
    // A path the working copy moved away is gone from the working tree.
    if (tree.copy?.files.some((w) => w.change === "renamed" && w.from_path === p.path)) throw notFound();
    const res = await tx.execute(sql`
      select path, kind, text, object_key, bytes, sha256 from app.skill_files
       where version_id = ${tree.versionId}::uuid and path = ${p.path}`);
    const row = res.rows[0] as FileDb | undefined;
    file = row ? fileOf(row) : undefined;
  }
  if (!file) throw notFound();

  const readOnly = tree.source.kind === "version";
  const offset = p.offset ?? 0;
  if (file.kind === "binary") {
    const out: SkillFileContentView = {
      path: file.path,
      kind: "binary",
      bytes: file.bytes,
      sha256: file.sha256,
      offset: 0,
      readOnly,
    };
    if (ctx.storage && file.objectKey) {
      out.downloadUrl = await ctx.storage.presignGet(file.objectKey, {
        ttlSeconds: GET_TTL_SECONDS,
        contentType: "application/octet-stream",
        disposition: contentDisposition(downloadName(file.path), "attachment"),
      });
    }
    return out;
  }
  const buf = Buffer.from(file.text ?? "", "utf8");
  const page = textPage(buf, offset, STORE_SKILL_LIMITS.textBytes);
  return {
    path: file.path,
    kind: "text",
    bytes: buf.length,
    sha256: file.sha256,
    text: page.text,
    offset: Math.min(offset, buf.length),
    ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
    readOnly,
  };
}

// ---------------------------------------------------------------- diff

/** `GET /skills/:id/diff?from=&to=` (§ 2.6): files added, modified or removed between two versions, by path and sha256. */
export async function skillDiff(
  tx: Tx,
  p: { viewerId: string; skillId: string; from: number; to: number },
): Promise<SkillDiffView> {
  const base = await readableSkill(tx, p.viewerId, p.skillId);
  const versions = await versionsOf(tx, base.id);
  const from = versions.find((v) => v.seq === p.from);
  const to = versions.find((v) => v.seq === p.to);
  if (!from || !to) throw notFound();
  const out: SkillDiffView = {
    from: refOf(from),
    to: refOf(to),
    files: [],
    added: 0,
    modified: 0,
    removed: 0,
  };
  if (from.id === to.id) return out;

  const before = new Map((await filesOf(tx, from.id, true)).map((f) => [f.path, f]));
  const after = new Map((await filesOf(tx, to.id, true)).map((f) => [f.path, f]));
  const side = (f: FileRow, which: "before" | "after") =>
    f.kind === "text"
      ? { [which]: f.text ?? "" }
      : { [which === "before" ? "bytesBefore" : "bytesAfter"]: f.bytes };
  const removed = (f: FileRow) => {
    out.files.push({ path: f.path, status: "removed", kind: f.kind, ...side(f, "before") });
    out.removed++;
  };
  const added = (f: FileRow) => {
    out.files.push({ path: f.path, status: "added", kind: f.kind, ...side(f, "after") });
    out.added++;
  };
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort(byCodePoint);
  for (const path of paths) {
    const a = before.get(path);
    const b = after.get(path);
    if (a && !b) removed(a);
    else if (!a && b) added(b);
    else if (a && b && a.sha256 !== b.sha256) {
      if (a.kind !== b.kind) {
        removed(a);
        added(b);
        continue;
      }
      out.files.push({ path, status: "modified", kind: b.kind, ...side(a, "before"), ...side(b, "after") });
      out.modified++;
    }
  }
  return out;
}

// ---------------------------------------------------------------- built in (D-62)

/** `GET /skills/builtin/:name`: a listed system skill, read-only by construction; internal or unknown is the one 404. */
export function builtinSkillDetail(system: SystemSkills, name: string): BuiltinSkillView {
  const listed = system.listed().find((s) => s.name === name);
  const read = listed ? system.read(name) : null;
  if (!listed || !read?.ok) throw notFound();
  const parsed = parseSkillFrontmatter(read.text);
  return {
    name: listed.name,
    title: builtinTitle(listed.name),
    description: listed.description,
    body: parsed.ok ? parsed.body : read.text,
    files: [...read.files],
  };
}

// ---------------------------------------------------------------- usage and access (07.27-27)

/**
 * `GET /skills/:id/usage` (D-16, U-26): for any reader (else the one 404), the skill's uses over 30 days per surface
 * and how many hold it: people who installed it, bots it is installed on, and the active members its required rules
 * cover (company, unit subtrees through non-project memberships, project members). Counts only: never who, never what
 * was said, no id of a person, bot or unit.
 */
export async function skillUsageView(
  tx: Tx,
  p: { viewerId: string; skillId: string },
): Promise<SkillUsageView> {
  const base = await readableSkill(tx, p.viewerId, p.skillId);
  const usage = await skillUsage30d(tx, base.id);
  const res = await tx.execute(sql`
    select
      (select count(*)::int from app.skill_installs i
        where i.skill_id = ${base.id}::uuid and i.subject = 'user'
          and exists (select 1 from app.org_members om
                       where om.user_id = i.subject_id and om.deactivated_at is null)) as installed_by,
      (select count(*)::int from app.skill_installs i
        where i.skill_id = ${base.id}::uuid and i.subject = 'agent') as installed_on_bots,
      (select count(distinct om.user_id)::int from app.org_members om
        where om.deactivated_at is null and exists (
          select 1 from app.skill_installs i
           where i.skill_id = ${base.id}::uuid and i.mandatory and (
             i.subject = 'org'
             or (i.subject = 'unit' and exists (
                   select 1 from app.unit_memberships um
                     join app.org_units ou on ou.id = um.unit_id and ou.kind <> 'project'
                    where um.user_id = om.user_id and i.subject_id = any (ou.path)))
             or (i.subject = 'project'
                 and coalesce(app.work_project_access(i.subject_id, om.user_id) in ('lead', 'member', 'team'),
                              false))))) as required_for`);
  const row = res.rows[0] as
    | { installed_by: number; installed_on_bots: number; required_for: number }
    | undefined;
  return {
    days: 30,
    uses: {
      bot: usage.bySurface.bot,
      work_zone: usage.bySurface.work_zone,
      ai_chat: usage.bySurface.ai_chat,
    },
    installedBy: row?.installed_by ?? 0,
    installedOnBots: row?.installed_on_bots ?? 0,
    requiredFor: row?.required_for ?? 0,
  };
}

type UnitDb = {
  id: string;
  name: string;
  kind: "department" | "team" | "project";
  path: string[];
  created_by: string | null;
  viewer_is_member: boolean;
  access: string | null;
};

/** The project-access pairs the reviewer counts need beyond this many (projects × members) are not computed. */
const MAX_PROJECT_ACCESS_PAIRS = 100_000;
const ACCESS_TARGETS_MAX = 500;
const unitNameOf = (name: string) => clip(name.trim() || "Team", 80);

interface ReviewerCount {
  reviewers: number;
  selfOnly: boolean;
}

/**
 * Who may review a publish or a promote on a target, as `review.ts` `reviewDeciders` decides it (`skill.publish` on
 * the target, or `skill.manage`), for many targets at once: the members' facts and the rules load once
 * (`usersDecider`), then each target is decided in memory. A project target needs each member's
 * `app.work_project_access`, read in one query for every project asked (skipped past `MAX_PROJECT_ACCESS_PAIRS`).
 */
async function reviewerCounter(
  tx: Tx,
  perms: PermissionService,
  viewerId: string,
  projectIds: readonly string[],
) {
  const members = (
    (
      await tx.execute(sql`
        select user_id from app.org_members where deactivated_at is null order by user_id`)
    ).rows as { user_id: string }[]
  ).map((r) => r.user_id);
  const decider = await perms.usersDecider(tx, members);
  const managers = decider.allowed(members, "skill.manage", () => orgResource());
  const access = new Map<string, string>();
  const projects = [...new Set(projectIds)];
  const projectsKnown = projects.length * members.length <= MAX_PROJECT_ACCESS_PAIRS;
  if (projects.length > 0 && projectsKnown) {
    const res = await tx.execute(sql`
      select x.unit_id, x.user_id, x.access from (
        select ou.id as unit_id, om.user_id, app.work_project_access(ou.id, om.user_id) as access
          from app.org_units ou
         cross join app.org_members om
         where ou.id = any (${`{${projects.join(",")}}`}::uuid[]) and om.deactivated_at is null) x
       where x.access is not null`);
    for (const r of res.rows as { unit_id: string; user_id: string; access: string }[]) {
      access.set(`${r.unit_id}:${r.user_id}`, r.access);
    }
  }
  const count = (resourceFor: (userId: string) => ResourceFacts): ReviewerCount => {
    const deciders = new Set([...decider.allowed(members, "skill.publish", resourceFor), ...managers]);
    return { reviewers: deciders.size, selfOnly: deciders.size === 1 && deciders.has(viewerId) };
  };
  return {
    org: () => count(() => orgResource()),
    unit: (u: Pick<UnitDb, "id" | "path" | "kind" | "created_by">): ReviewerCount | null => {
      if (u.kind !== "project") {
        return count((userId) =>
          unitResource({ id: u.id, path: u.path, kind: u.kind, createdBy: u.created_by }, userId),
        );
      }
      if (!projectsKnown) return null;
      return count((userId) =>
        workProjectResource(
          {
            id: u.id,
            path: u.path,
            access: access.get(`${u.id}:${userId}`) ?? null,
            createdBy: u.created_by,
          },
          userId,
        ),
      );
    },
  };
}

/**
 * `GET /skills/:id/access` (D-05, D-18, D-19, D-26; UI-SPEC § 2.10): the maintainers' tab. A reader who does not
 * maintain the skill gets 403 `skill_not_maintainer`; anyone who does not read it the one 404. Answers the scope and
 * when it was published (the approved publish review), the grants of a personal skill (`listSkillGrants`), the rules of
 * a team, company or project skill (`listSkillRules`, with `canChange` from the resolver), where the viewer may publish
 * (a personal skill: units, projects and the company where she holds `skill.publish`, each with who may review there)
 * or require it (a scoped skill: where she holds `skill.enforce`, each with whether everyone it covers reads the skill,
 * the rules' own audience check), and who may review a promote in the skill's own scope.
 */
export async function skillAccessView(
  tx: Tx,
  deps: { core: Core; perms: PermissionService; storage?: ObjectStorage | null },
  req: FastifyRequest,
  p: { viewerId: string; skillId: string },
): Promise<SkillAccessView> {
  const { perms } = deps;
  const base = await readableSkill(tx, p.viewerId, p.skillId);
  if (!(await maintains(tx, perms, p.viewerId, base))) {
    throw forbidden("Only the people who maintain this skill can do that", "skill_not_maintainer");
  }
  const personal = base.scope === "personal";
  const grants = await listSkillGrants(deps, tx, { skillId: base.id, actorUserId: p.viewerId });
  const rules = personal
    ? []
    : await listSkillRules(deps, req, tx, { skillId: base.id, actorUserId: p.viewerId });

  let published: SkillAccessView["published"] = null;
  if (!personal) {
    const res = await tx.execute(sql`
      select r.decided_at, r.requested_by, m.display_name
        from app.skill_reviews r
        left join app.org_members m on m.organization_id = r.organization_id and m.user_id = r.requested_by
       where r.skill_id = ${base.id}::uuid and r.kind = 'publish' and r.status = 'approved'
         and r.decided_at is not null
       order by r.decided_at desc
       limit 1`);
    const row = res.rows[0] as
      | { decided_at: unknown; requested_by: string; display_name: string | null }
      | undefined;
    if (row)
      published = {
        at: iso(row.decided_at),
        by: { id: row.requested_by, name: personName(row.display_name) },
      };
  }

  const units = (
    await tx.execute(sql`
      select ou.id, ou.name, ou.kind, ou.path, ou.created_by,
             exists (select 1 from app.unit_memberships um
                      where um.unit_id = ou.id and um.user_id = ${p.viewerId}::uuid) as viewer_is_member,
             case when ou.kind = 'project' then app.work_project_access(ou.id, ${p.viewerId}::uuid) end as access
        from app.org_units ou
       order by cardinality(ou.path), lower(ou.name), ou.id`)
  ).rows as UnitDb[];

  const publishTargets: SkillAccessView["publishTargets"] = { org: false, units: [] };
  const enforceTargets: SkillAccessView["enforceTargets"] = { org: false, units: [] };
  let publishable: UnitDb[] = [];
  if (personal) {
    publishTargets.org = await perms.can(req, tx, "skill.publish", orgResource());
    publishable = (
      await perms.filter(req, tx, units, "skill.publish", (u) =>
        u.kind === "project"
          ? workProjectResource(
              { id: u.id, path: u.path, access: u.access, createdBy: u.created_by },
              p.viewerId,
            )
          : unitResource(
              {
                id: u.id,
                path: u.path,
                kind: u.kind,
                createdBy: u.created_by,
                viewerIsMember: u.viewer_is_member,
              },
              p.viewerId,
            ),
      )
    ).slice(0, ACCESS_TARGETS_MAX);
  } else {
    enforceTargets.org = await perms.can(req, tx, "skill.enforce", orgResource());
    const enforceable = await perms.filter(req, tx, units, "skill.enforce", (u) =>
      unitResource({ id: u.id, path: u.path, kind: u.kind, createdBy: u.created_by }),
    );
    // Whether everyone a rule there covers reads the skill (rules.ts `audienceCovers`).
    const readable = (u: UnitDb) =>
      base.scope === "org" ||
      (base.scope === "unit" &&
        u.kind !== "project" &&
        base.scopeUnitId !== null &&
        u.path.includes(base.scopeUnitId)) ||
      (base.scope === "project" && u.kind === "project" && u.id === base.scopeUnitId);
    enforceTargets.units = enforceable
      .slice(0, ACCESS_TARGETS_MAX)
      .map((u) => ({ id: u.id, name: unitNameOf(u.name), kind: u.kind, readable: readable(u) }));
  }

  const scopeUnit = base.scopeUnitId ? units.find((u) => u.id === base.scopeUnitId) : undefined;
  const projectIds = [
    ...publishable.filter((u) => u.kind === "project").map((u) => u.id),
    ...(scopeUnit?.kind === "project" ? [scopeUnit.id] : []),
  ];
  const counter =
    publishable.length > 0 || publishTargets.org || !personal
      ? await reviewerCounter(tx, perms, p.viewerId, projectIds)
      : null;
  publishTargets.units = publishable.map((u) => {
    const r = counter?.unit(u);
    return {
      id: u.id,
      name: unitNameOf(u.name),
      kind: u.kind,
      readable: true,
      ...(r ? { reviewers: r.reviewers, selfOnly: r.selfOnly } : {}),
    };
  });
  if (publishTargets.org && counter) {
    const r = counter.org();
    publishTargets.orgReviewers = r.reviewers;
    publishTargets.orgSelfOnly = r.selfOnly;
  }

  let publishFindings: SkillFinding[] | undefined;
  if (personal) {
    // 07.27-39 (§ 6.1 Checks): the name rule `requestPublish` applies, under the same policies, per target.
    const taken = await takenScopes(tx, base);
    publishTargets.units = publishTargets.units.map((u) => ({
      ...u,
      nameTaken: taken.has(`${u.kind === "project" ? "project" : "unit"}:${u.id}`),
    }));
    if (publishTargets.org) publishTargets.orgNameTaken = taken.has("org");
    publishFindings = await stableScan(tx, deps.storage ?? null, base);
  }

  let own: ReviewerCount | null = null;
  if (!personal && counter) {
    if (base.scope === "org") own = counter.org();
    else if (scopeUnit) own = counter.unit(scopeUnit);
  }
  return {
    scope: scopeOf(base),
    published,
    grants,
    rules,
    publishTargets,
    enforceTargets,
    reviewers: own?.reviewers ?? 0,
    ...(own ? { reviewersSelfOnly: own.selfOnly } : {}),
    ...(publishFindings ? { publishFindings } : {}),
  };
}

/**
 * The scopes where a skill other than `base` already has its name ("org", "unit:<id>", "project:<id>"): the rule
 * `requestPublish` refuses with `skill_name_taken`, read under the viewer's own policies as that route reads it. A
 * built-in catalog row never takes a name (`skills_scoped_name_uq`, ADR-0131).
 */
async function takenScopes(tx: Tx, base: SkillBase): Promise<Set<string>> {
  const res = await tx.execute(sql`
    select scope, scope_unit_id from app.skills
     where name = ${base.name} and id <> ${base.id}::uuid and scope <> 'personal' and catalog_key is null`);
  return new Set(
    (res.rows as { scope: string; scope_unit_id: string | null }[]).map((r) =>
      r.scope === "org" ? "org" : `${r.scope}:${r.scope_unit_id}`,
    ),
  );
}

/**
 * The stable version's scan as the publish review rescans it (codes, severities, paths and lines; the scanner never
 * returns matched text), for the Publish dialog's checks. Undefined without a stable version, or when its files cannot
 * be read back (no object storage for a binary, a version that no longer prepares): the review decides on send.
 */
async function stableScan(
  tx: Tx,
  storage: ObjectStorage | null,
  base: SkillBase,
): Promise<SkillFinding[] | undefined> {
  if (!base.stableVersionId) return undefined;
  let files: Awaited<ReturnType<typeof loadSkillVersionFiles>>;
  try {
    files = await loadSkillVersionFiles(tx, storage, base.stableVersionId);
  } catch {
    return undefined;
  }
  const prepared = await prepareSkillVersion(
    files.map((f) =>
      f.kind === "text"
        ? { path: f.path, kind: "text" as const, text: Buffer.from(f.content).toString("utf8") }
        : { path: f.path, kind: "binary" as const, bytes: f.content },
    ),
    { knownOcwTools: KNOWN_OCW_TOOLS },
  );
  return prepared.ok ? prepared.findings.slice(0, 500) : undefined;
}
