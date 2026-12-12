import { createHash } from "node:crypto";
import { rewriteDeliveredSkillMd, SkillName } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { writeZip, type ZipWriteEntry } from "../../lib/zip-write";
import type { ObjectStorage } from "../artifact";
import {
  type EffectiveSkill,
  effectiveSkillsForUser,
  type SkillEffectiveReason,
  skillsForAudience,
} from "./access";
import { loadSkillVersionFiles } from "./files";

/**
 * Phase 07.27-13 (SKL-05; D-07, D-21, D-23, D-34, D-36, D-37, D-51, D-54; RESEARCH Q1, Pitfall 5): a Work Zone
 * session's skills bundle. The API decides it when a session starts or resumes on a device that announced
 * `hello.skills`, writes it once as a deterministic ZIP in the Claude plugin layout, records it in `app.skill_bundles`
 * (one row and one object per organization and hash) and names it in `SessionStartPayload.skills`; the device fetches
 * the bytes with its device JWT (`GET /api/v1/runtime/skills/:bundleId`, `loadBundle`) and checks the hash.
 *
 * Who gets what (D-21, D-23): the session creator's effective skills for the session's team project (the company's,
 * her units' and the project's required skills, and her own installs), but her installs and personal skills only while
 * the session's audience is exactly her; otherwise only required, non-personal skills that every reader of the session
 * may read. Reads go through the caller's own transaction (the helper layer: RLS, no personal-owner override), so a
 * transaction that may not read the creator's personal skills (a system restart, someone else's) builds the bundle
 * without them: the safe direction.
 *
 * Nothing here is a path of the device or a name of a file outside the archive: entries are relative, under one top
 * folder `ocw/` (the device's `extractZip` strips it), the object key is ids and a hash, and no audit row is written
 * (building a bundle is not a sensitive action; its reads are logged with ids only by the route).
 */

/** The one top folder of every bundle archive: `ocw/.claude-plugin/plugin.json`, `ocw/skills/<name>/…`. */
export const SKILL_BUNDLE_TOP = "ocw";

/** The plugin name Claude Code namespaces the skills under (`/ocw:<name>`). */
const PLUGIN_NAME = "ocw";
const PLUGIN_DESCRIPTION = "Skills from your OCW workspace";
/** The contract's cap on `SessionSkillsField.names`. */
const MAX_NAMES = 200;
/** A per-skill file a runtime must never read (Codex tool dependencies, RESEARCH Q2): dropped from every bundle. */
const DROPPED_PATHS: ReadonlySet<string> = new Set(["agents/openai.yaml"]);
/** The reasons that are a rule, not the creator's own choice (D-07, D-19). */
const REQUIRED: ReadonlySet<SkillEffectiveReason> = new Set<SkillEffectiveReason>([
  "mandatory_org",
  "mandatory_unit",
  "mandatory_project",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;

/** The object key of a bundle: lower-case ids and the hex sha256 of its bytes only; anything else throws. */
export function bundleObjectKey(organizationId: string, sha256: string): string {
  if (!UUID.test(organizationId)) throw new Error("skills: bundle keys take a uuid organization");
  if (!SHA256.test(sha256)) throw new Error("skills: bundle keys take a hex sha256");
  return `org/${organizationId}/skill-bundles/${sha256}.zip`;
}

/** What a session start names: the bundle row, its hash and the skill names it holds (sorted). */
export interface SessionBundle {
  bundleId: string;
  sha256: string;
  names: string[];
}

export interface BundleForSessionInput {
  organizationId: string;
  sessionId: string;
  /** `work_sessions.created_by`: the person whose effective skills the session gets. */
  creatorUserId: string;
  /** The session's team project unit (`work_project_repos.unit_id`), null for a personal repo. */
  projectUnitId: string | null;
  /**
   * `work_sessions.started_by_agent_id`: a session a bot started is never its creator's alone (the bot relays what it
   * does to the conversation it was asked in), so it gets required skills only.
   */
  startedByAgentId: string | null;
}

const sha256Hex = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

/** The user ids of the session's audience (`app.work_session_viewers`: never an admin for being an admin). */
async function readersOf(tx: Tx, sessionId: string): Promise<string[]> {
  const res = await tx.execute(
    sql`select distinct v.user_id::text as user_id from app.work_session_viewers(${sessionId}::uuid) v`,
  );
  return (res.rows as Array<{ user_id: string }>).map((r) => r.user_id);
}

/** Of `skillIds`, the ones that are not personal (defence in depth: rules never load a personal skill in SQL either). */
async function nonPersonal(tx: Tx, skillIds: readonly string[]): Promise<Set<string>> {
  if (skillIds.length === 0) return new Set();
  for (const id of skillIds) if (!UUID.test(id)) throw new Error("skills: not a uuid");
  const res = await tx.execute(sql`
    select id::text as id from app.skills
     where id = any(${`{${skillIds.join(",")}}`}::uuid[]) and scope <> 'personal'`);
  return new Set((res.rows as Array<{ id: string }>).map((r) => r.id));
}

/** The skills the session may load (D-21, D-23), in the effective order, one per name. */
async function sessionSkills(tx: Tx, input: BundleForSessionInput): Promise<EffectiveSkill[]> {
  const readers = await readersOf(tx, input.sessionId);
  let rows = (
    await effectiveSkillsForUser(tx, { userId: input.creatorUserId, projectUnitId: input.projectUnitId })
  ).filter((r) => r.hiddenBy === null);
  const solo = input.startedByAgentId === null && readers.length === 1 && readers[0] === input.creatorUserId;
  if (!solo) {
    rows = rows.filter((r) => REQUIRED.has(r.reason));
    const ids = rows.map((r) => r.skillId);
    const [shared, readable] = await Promise.all([
      nonPersonal(tx, ids),
      skillsForAudience(tx, { skillIds: ids, userIds: readers, unbounded: false }),
    ]);
    rows = rows.filter((r) => shared.has(r.skillId) && readable.has(r.skillId));
  }
  const seen = new Set<string>();
  return rows.filter((r) => {
    // A name that is not a safe folder name never reaches an archive path or the frame.
    if (!SkillName.safeParse(r.name).success || seen.has(r.name)) return false;
    seen.add(r.name);
    return true;
  });
}

/**
 * D-23: the session's bundle, built (or found) for its current audience; null when no skill applies (the start frame
 * then carries no `skills`). Writes the `skill_bundles` row (on conflict of organization and hash, the existing one)
 * and, only when the row is new or its object is missing, the object. Throws on a storage or database failure; the
 * caller decides whether the session starts without skills.
 */
export async function bundleForSession(
  tx: Tx,
  storage: ObjectStorage,
  input: BundleForSessionInput,
): Promise<SessionBundle | null> {
  const skills = (await sessionSkills(tx, input)).slice(0, MAX_NAMES);
  const entries: ZipWriteEntry[] = [];
  const kept: EffectiveSkill[] = [];
  for (const skill of skills) {
    const files = await loadSkillVersionFiles(tx, storage, skill.versionId);
    // A version the caller may not read lists nothing (RLS): it is not part of this bundle.
    if (files.length === 0) continue;
    kept.push(skill);
    for (const file of files) {
      if (DROPPED_PATHS.has(file.path)) continue;
      const bytes =
        file.path === "SKILL.md"
          ? new TextEncoder().encode(rewriteDeliveredSkillMd(Buffer.from(file.content).toString("utf8")))
          : file.content;
      entries.push({ path: `${SKILL_BUNDLE_TOP}/skills/${skill.name}/${file.path}`, bytes });
    }
  }
  if (kept.length === 0) return null;

  const versionIds = kept.map((k) => k.versionId).sort();
  const plugin = {
    name: PLUGIN_NAME,
    version: sha256Hex(versionIds.join("\n")).slice(0, 12),
    description: PLUGIN_DESCRIPTION,
  };
  entries.push({
    path: `${SKILL_BUNDLE_TOP}/.claude-plugin/plugin.json`,
    bytes: new TextEncoder().encode(`${JSON.stringify(plugin)}\n`),
  });
  const bytes = writeZip(entries);
  const sha256 = sha256Hex(bytes);
  const key = bundleObjectKey(input.organizationId, sha256);

  const inserted = await tx.execute(sql`
    insert into app.skill_bundles (organization_id, sha256, object_key, version_ids, bytes)
    values (${input.organizationId}::uuid, ${sha256}, ${key}, ${`{${versionIds.join(",")}}`}::uuid[], ${bytes.byteLength})
    on conflict (organization_id, sha256) do nothing
    returning id::text as id`);
  let bundleId = (inserted.rows[0] as { id: string } | undefined)?.id;
  if (bundleId) {
    await storage.put(key, bytes, "application/zip");
  } else {
    const existing = await tx.execute(sql`
      select id::text as id, object_key from app.skill_bundles
       where organization_id = ${input.organizationId}::uuid and sha256 = ${sha256}`);
    const row = existing.rows[0] as { id: string; object_key: string } | undefined;
    if (!row) throw new Error("skills: a bundle row vanished");
    bundleId = row.id;
    // The row outlived its object (a store reset): the same bytes go back under the same key.
    if (!(await storage.head(row.object_key))) await storage.put(row.object_key, bytes, "application/zip");
  }
  return { bundleId, sha256, names: kept.map((k) => k.name).sort() };
}

/**
 * `GET /api/v1/runtime/skills/:bundleId` (D-23, D-34, D-37): the bundle's bytes and hash for `deviceId`, or null unless
 * a session of that device carries the bundle (one query; RLS keeps other organizations out), the object exists and its
 * bytes still hash to the row's sha256 (bytes that do not match what the frame advertised are never served).
 */
export async function loadBundle(
  tx: Tx,
  storage: ObjectStorage,
  bundleId: string,
  deviceId: string,
): Promise<{ bytes: Uint8Array; sha256: string } | null> {
  if (!UUID.test(bundleId) || !UUID.test(deviceId)) return null;
  const res = await tx.execute(sql`
    select b.sha256, b.object_key from app.skill_bundles b
     where b.id = ${bundleId}::uuid
       and exists (
         select 1 from app.work_sessions ws
          where ws.organization_id = b.organization_id and ws.device_id = ${deviceId}::uuid
            and ws.skill_bundle_id = b.id)`);
  const row = res.rows[0] as { sha256: string; object_key: string } | undefined;
  if (!row) return null;
  const head = await storage.head(row.object_key);
  if (!head) return null;
  const bytes = await storage.rangeGet(row.object_key, head.size);
  if (sha256Hex(bytes) !== row.sha256) return null;
  return { bytes, sha256: row.sha256 };
}
