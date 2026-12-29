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
 * without them: the safe direction. The work-session module wraps its calls in `withSessionCreator` (07.27-31), the
 * one reviewed lens switch here, so a session's bundle does not depend on who caused it to be built.
 *
 * Nothing here is a path of the device or a name of a file outside the archive: entries are relative, under one top
 * folder `ocw/` (the device's `extractZip` strips it), the object key is ids and a hash, and no audit row is written
 * (building a bundle is not a sensitive action; its reads are logged with ids only by the route).
 */

/** The one top folder of every bundle archive: `ocw/.claude-plugin/plugin.json`, `ocw/skills/<name>/…`. */
export const SKILL_BUNDLE_TOP = "ocw";

/** The plugin name Claude Code namespaces the skills under (`/ocw:<name>`). */
const PLUGIN_NAME = "ocw";
const PLUGIN_DESCRIPTION = "Skills from your Tandem workspace";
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

/** What `sessionSkillSet` decides for a session: its readers, whether it is its creator's alone, and what it may load. */
export interface SessionSkillSet {
  /** The user ids of the session's audience (`app.work_session_viewers`), sorted. */
  readers: string[];
  /** No bot started it and its audience is exactly its creator: her installs and personal skills may load. */
  solo: boolean;
  /** The version ids that apply, sorted. */
  versionIds: string[];
  /** The skill ids that apply, sorted. */
  skillIds: string[];
}

/** The skills the session may load (D-21, D-23), in the effective order, one per name, and whether it is solo. */
async function sessionSkills(
  tx: Tx,
  input: BundleForSessionInput,
): Promise<{ readers: string[]; solo: boolean; skills: EffectiveSkill[] }> {
  const readers = await readersOf(tx, input.sessionId);
  let rows = (
    await effectiveSkillsForUser(tx, { userId: input.creatorUserId, projectUnitId: input.projectUnitId })
  ).filter((r) => r.hiddenBy === null);
  const solo = input.startedByAgentId === null && readers.length === 1 && readers[0] === input.creatorUserId;
  if (!solo) {
    rows = rows.filter((r) => REQUIRED.has(r.reason));
    const ids = rows.map((r) => r.skillId);
    const shared = await nonPersonal(tx, ids);
    const readable = await skillsForAudience(tx, { skillIds: ids, userIds: readers, unbounded: false });
    rows = rows.filter((r) => shared.has(r.skillId) && readable.has(r.skillId));
  }
  const seen = new Set<string>();
  const skills = rows.filter((r) => {
    // A name that is not a safe folder name never reaches an archive path or the frame.
    if (!SkillName.safeParse(r.name).success || seen.has(r.name)) return false;
    seen.add(r.name);
    return true;
  });
  return { readers: [...readers].sort(), solo, skills: skills.slice(0, MAX_NAMES) };
}

/**
 * 07.27-31 (D-21, D-47): steps 1-3 of `bundleForSession` without the archive: who reads the session, whether it is its
 * creator's alone, and the skills (and versions) it may load now, through the caller's transaction. The refresh of a
 * running session compares these skill ids with the ones of the bundle the session carries.
 */
export async function sessionSkillSet(tx: Tx, input: BundleForSessionInput): Promise<SessionSkillSet> {
  const { readers, solo, skills } = await sessionSkills(tx, input);
  return {
    readers,
    solo,
    versionIds: skills.map((k) => k.versionId).sort(),
    skillIds: skills.map((k) => k.skillId).sort(),
  };
}

/**
 * 07.27-31 (D-47): the skill ids a stored bundle holds (`skill_bundles.version_ids` joined to their versions), sorted;
 * `[]` for no bundle. Null when a version of the bundle can no longer be read through the caller's transaction (or
 * the row is gone): the caller then treats the bundle as one it cannot vouch for, never as a safe one.
 */
export async function bundleSkillIds(tx: Tx, bundleId: string | null): Promise<string[] | null> {
  if (bundleId === null) return [];
  if (!UUID.test(bundleId)) return null;
  const res = await tx.execute(sql`
    select vid::text as version_id, v.skill_id::text as skill_id
      from app.skill_bundles b
      cross join lateral unnest(b.version_ids) as vid
      left join app.skill_versions v on v.id = vid
     where b.id = ${bundleId}::uuid`);
  const rows = res.rows as Array<{ version_id: string; skill_id: string | null }>;
  if (rows.length === 0) {
    const exists = await tx.execute(sql`select 1 from app.skill_bundles where id = ${bundleId}::uuid`);
    // A bundle row always names at least one version; a row the caller cannot see is not one to trust.
    return exists.rows.length > 0 ? [] : null;
  }
  if (rows.some((r) => r.skill_id === null)) return null;
  return [...new Set(rows.map((r) => r.skill_id as string))].sort();
}

/**
 * 07.27-31 (D-23, D-47; 07.27-13 open issue): runs `fn` with the transaction's lens (`app.user_id`) switched to the
 * session's creator, so her session's bundle is the same whoever caused it to be built: her own request, a system
 * sweep after someone else's change, a device's reconnect. This is the memory module's `withPersonalOwner` lens (its
 * own copy, as `agent/onboarding.ts` keeps one: `skills` may not import `memory`), pinned by
 * `memory-leaks.int.test.ts`. It is used only to build or compare the bundle of a session whose creator is
 * `creatorUserId`: her personal skills (and the ones shared with her) are read only when the session's audience is
 * exactly her (`solo`, decided by the SECURITY DEFINER `app.work_session_viewers`, which no lens changes), and only its
 * names, hash and bytes leave, to the session's own device, whose owner is then that same person.
 */
export async function withSessionCreator<T>(tx: Tx, creatorUserId: string, fn: () => Promise<T>): Promise<T> {
  if (!UUID.test(creatorUserId)) throw new Error("skills: not a uuid");
  const res = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
  const previous = ((res.rows[0] as { uid: string | null } | undefined)?.uid ?? "") as string;
  if (previous === creatorUserId) return fn();
  await tx.execute(sql`select set_config('app.user_id', ${creatorUserId}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${previous}, true)`);
  }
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
  const { skills } = await sessionSkills(tx, input);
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

interface DeviceBundleSource {
  sha256: string;
  object_key: string;
}

/** Called only in a short tenant transaction after locking the device.
 * Keep a matching session and the exact object reference stable until the
 * caller has decided whether to start a read or hand bytes to the response. */
export async function deviceBundleSource(
  tx: Tx,
  bundleId: string,
  deviceId: string,
): Promise<DeviceBundleSource | null> {
  if (!UUID.test(bundleId) || !UUID.test(deviceId)) return null;
  const res = await tx.execute(sql`
    select b.sha256, b.object_key from app.skill_bundles b
      join app.work_sessions ws on ws.organization_id = b.organization_id and ws.skill_bundle_id = b.id
     where b.id = ${bundleId}::uuid and ws.device_id = ${deviceId}::uuid
     order by ws.id limit 1 for share of ws, b`);
  return (res.rows[0] as DeviceBundleSource | undefined) ?? null;
}

/** Storage runs outside the transaction. Check the digest against the
 * previously authorized reference, then reauthorize before serving it. */
export async function loadBundle(
  storage: ObjectStorage,
  row: DeviceBundleSource,
): Promise<Uint8Array | null> {
  const head = await storage.head(row.object_key);
  if (!head) return null;
  const bytes = await storage.rangeGet(row.object_key, head.size);
  return sha256Hex(bytes) === row.sha256 ? bytes : null;
}
