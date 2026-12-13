import { STORE_SKILL_LIMITS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { badRequest } from "../../lib/errors";
import { writeZip, type ZipWriteEntry } from "../../lib/zip-write";
import type { ObjectStorage } from "../artifact";
import { loadSkillVersionFiles } from "./files";
import { loadViewerFacts, type SkillBase } from "./lists";
import { notFound, readableSkill } from "./skill-detail";

/**
 * Phase 07.27-27 (D-30, D-43; UI-SPEC § 8.6; T-0727-27-I): a skill, or a selection of up to 50, as one ZIP in the
 * `npx skills` layout (`skills/<name>/<path>`), so it installs anywhere that format is read. Every id must be readable
 * by the viewer (`app.skill_access`, through `readableSkill`): one id she cannot read refuses the whole request with the
 * one 404, before anything is read or written. The version is the one asked (`seq`, which must exist) or the one she
 * runs (her effective version, else her own install's pin or channel, else stable). The selection's size is summed from
 * `skill_versions.bytes` before any object is read: above `EXPORT_MAX_BYTES` the request is `skill_invalid`. Audited
 * `skill.exported { skillIds, count }` (ids only, never a name or a path).
 */

/** The largest selection exported in one ZIP: ten whole versions (`STORE_SKILL_LIMITS.versionBytes` each). */
export const EXPORT_MAX_BYTES = 10 * STORE_SKILL_LIMITS.versionBytes;

export interface SkillExport {
  fileName: string;
  bytes: Uint8Array;
}

interface Chosen {
  base: SkillBase;
  versionId: string;
  bytes: number;
}

type VersionDb = { id: string; seq: number; bytes: number };

const invalid = (message: string) => badRequest(message, "skill_invalid");

/** The version of `base` the viewer exports: `seq` when asked (else the one 404), otherwise the one she runs. */
async function chooseVersion(
  tx: Tx,
  base: SkillBase,
  running: { effective: string | null; pinned: string | null; candidate: boolean },
  seq: number | undefined,
): Promise<Chosen> {
  const res = await tx.execute(sql`
    select id, seq, bytes from app.skill_versions where skill_id = ${base.id}::uuid order by seq desc`);
  const versions = res.rows as VersionDb[];
  const byId = new Map(versions.map((v) => [v.id, v]));
  let version: VersionDb | undefined;
  if (seq !== undefined) {
    version = versions.find((v) => Number(v.seq) === seq);
    if (!version) throw notFound();
  } else {
    const candidate = running.candidate && base.candidateVersionId ? base.candidateVersionId : null;
    for (const id of [
      running.effective,
      running.pinned,
      candidate,
      base.stableVersionId,
      base.candidateVersionId,
    ]) {
      version = id ? byId.get(id) : undefined;
      if (version) break;
    }
    version ??= versions[0];
  }
  if (!version) throw notFound();
  return { base, versionId: version.id, bytes: Number(version.bytes) };
}

async function exportOf(
  tx: Tx,
  core: Pick<Core, "audit">,
  p: { viewerId: string; skillIds: readonly string[]; seq?: number },
): Promise<Chosen[]> {
  const bases: SkillBase[] = [];
  for (const id of p.skillIds) bases.push(await readableSkill(tx, p.viewerId, id));
  const facts = await loadViewerFacts(tx, p.viewerId);
  const chosen: Chosen[] = [];
  for (const base of bases) {
    const eff = facts.effective.get(base.id);
    const own = facts.installs.get(base.id);
    chosen.push(
      await chooseVersion(
        tx,
        base,
        {
          effective: eff && !eff.hiddenBy ? eff.versionId : null,
          pinned: own?.pinnedVersionId ?? null,
          candidate: own?.channel === "candidate",
        },
        p.seq,
      ),
    );
  }
  const names = new Set<string>();
  for (const c of chosen) {
    if (names.has(c.base.name)) throw invalid("Two of these skills have the same name");
    names.add(c.base.name);
  }
  const total = chosen.reduce((n, c) => n + c.bytes, 0);
  if (total > EXPORT_MAX_BYTES) throw invalid("These skills are too large to export at once");
  await core.audit.record(tx, {
    action: "skill.exported",
    resourceType: "skill",
    resourceId: chosen.length === 1 ? (chosen[0]?.base.id ?? null) : null,
    actorKind: "user",
    actorId: p.viewerId,
    userId: p.viewerId,
    metadata: { skillIds: chosen.map((c) => c.base.id), count: chosen.length },
  });
  return chosen;
}

/** The ZIP of the chosen versions (files read only now, after every id was decided). */
async function zipOf(tx: Tx, storage: ObjectStorage | null, chosen: readonly Chosen[]): Promise<Uint8Array> {
  const entries: ZipWriteEntry[] = [];
  for (const c of chosen) {
    for (const f of await loadSkillVersionFiles(tx, storage, c.versionId)) {
      entries.push({ path: `skills/${c.base.name}/${f.path}`, bytes: f.content });
    }
  }
  return writeZip(entries);
}

/** `GET /skills/:id/export?seq=`: one readable skill as `<name>.zip`. */
export async function exportSkill(
  tx: Tx,
  deps: { core: Pick<Core, "audit">; storage: ObjectStorage | null },
  p: { viewerId: string; skillId: string; seq?: number },
): Promise<SkillExport> {
  const chosen = await exportOf(tx, deps.core, {
    viewerId: p.viewerId,
    skillIds: [p.skillId],
    ...(p.seq !== undefined ? { seq: p.seq } : {}),
  });
  const name = chosen[0]?.base.name;
  if (!name) throw notFound();
  return { fileName: `${name}.zip`, bytes: await zipOf(tx, deps.storage, chosen) };
}

/** `POST /skills/export { ids }`: up to 50 readable skills, each at the version the viewer runs, as `skills.zip`. */
export async function exportSkills(
  tx: Tx,
  deps: { core: Pick<Core, "audit">; storage: ObjectStorage | null },
  p: { viewerId: string; ids: readonly string[] },
): Promise<SkillExport> {
  const chosen = await exportOf(tx, deps.core, { viewerId: p.viewerId, skillIds: p.ids });
  return { fileName: "skills.zip", bytes: await zipOf(tx, deps.storage, chosen) };
}
