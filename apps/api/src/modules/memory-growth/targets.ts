import { detectSensitive, MEMORY_LIMITS, memoryPathKey } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { decideMemory, isRootPath, lockMemoryScope, personPathId } from "../memory";
import { entryAnchors, type GrowthTarget } from "./anchors";
import { type GrowthAudience, type GrowthOwner, growthAudience } from "./audience";
import type { GrowthDeps } from "./index";

/** Only path-authorized targets with known local lineage can supply correction handles.
 * A machine-authored main file can still receive an addition, but none of its text is
 * projected into the request. A reviewed import remains outside this process for good. */
export async function growthTargets(
  tx: Tx,
  deps: GrowthDeps,
  owner: GrowthOwner,
  audience: GrowthAudience,
  lock = false,
) {
  const actor = { kind: "agent" as const, agentId: owner.agentId, onBehalfOfUserId: owner.ownerUserId };
  const scope = await deps.memory.resolveToolScope(tx, { ...actor, scope: audience.scopeId ?? "personal" });
  if (!scope) return [];
  const scopeId = scope.id ?? (await deps.memory.ensureToolScope(tx, owner.ownerUserId, scope));
  if (lock) await lockMemoryScope(tx, scopeId);
  const files = await deps.memory.listReadableFiles(tx, actor, scopeId);
  const available = files
    .filter((f) => isRootPath(f.path) || memoryPathKey(f.path).startsWith("topics/") || personPathId(f.path))
    .sort((a, b) => Number(isRootPath(b.path)) - Number(isRootPath(a.path)) || a.id.localeCompare(b.id));
  const targets: GrowthTarget[] = [];
  let next = 1;
  if (!available.some((f) => isRootPath(f.path))) {
    const path = "MEMORY.md";
    // A hidden root must never be treated as a new file.
    const { rows } = await tx.execute(
      sql`select 1 from app.memory_files where scope_id=${scopeId} and deleted_at is null and lower(path)='memory.md'`,
    );
    if (
      !rows.length &&
      (
        await deps.memory.decideAgentRead(tx, {
          ...actor,
          scopeId,
          path,
          audience: { userIds: audience.readers, unbounded: false },
        })
      ).allowed &&
      (
        await decideMemory(
          deps.perms,
          tx,
          actor,
          audience.scopeId ? "memory.read" : "memory.write",
          scope.facts,
          path,
        )
      ).allowed
    )
      targets.push({
        id: "t1",
        fileId: null,
        path,
        scopeId,
        kind: "main",
        content: "",
        entries: [],
        version: 0,
      });
  }
  for (const file of available.slice(0, 100 - targets.length)) {
    const { path, id, version } = file;
    const personId = personPathId(path);
    const kind = isRootPath(path) ? "main" : personId ? "person" : "topic";
    if (
      file.outsideContent ||
      memoryPathKey(path).endsWith("/index.md") ||
      memoryPathKey(path).startsWith("topics/weekly-log-") ||
      (kind === "main" && file.bytes > MEMORY_LIMITS.turnFileBytes)
    )
      continue;
    if (
      !(
        await decideMemory(
          deps.perms,
          tx,
          actor,
          audience.scopeId ? "memory.read" : "memory.write",
          scope.facts,
          path,
        )
      ).allowed
    )
      continue;
    if (
      !(
        await deps.memory.decideAgentRead(tx, {
          ...actor,
          scopeId,
          path,
          audience: { userIds: audience.readers, unbounded: false },
        })
      ).allowed
    )
      continue;
    if (audience.scopeId) {
      const current = await growthAudience(tx, deps, owner, audience.scopeId, path);
      if (
        !current ||
        current.readers.some((id) => !audience.readers.includes(id)) ||
        current.reviewers.some((id) => !audience.reviewers.includes(id))
      )
        continue;
    }
    const { rows } = await tx.execute<{ local: boolean }>(sql`
   select not exists(select from app.memory_file_revisions r where r.file_id=f.id and
     (r.author_kind='agent' or r.approval_request_id is not null or (r.author_kind='system' and (r.version<>1 or r.content<>'# Memory'||chr(10))))) as local
   from app.memory_files f where f.scope_id=${scopeId} and f.id=${id} and f.path=${path}
    and f.version=${version} and not f.outside_content and f.deleted_at is null
    and (select count(*) from app.memory_file_revisions r where r.file_id=f.id)=f.version
    and not exists(select from app.memory_file_revisions r where r.file_id=f.id and
       (r.outside_content or lower(r.path) in ('profile.md','weekly-log.md','index.md')))
    ${lock ? sql`for update of f` : sql``}`);
    if (!rows.length || (!rows[0]!.local && kind !== "main")) continue;
    const body = await deps.memory.readFile(tx, actor, { fileId: id });
    if (body.version !== version || body.path !== path || detectSensitive(body.content).findings.length)
      continue;
    const entries = rows[0]!.local ? entryAnchors(body.content, version, next) : [];
    next += entries.length;
    targets.push({
      id: `t${targets.length + 1}`,
      fileId: id,
      scopeId,
      path,
      kind,
      version,
      content: body.content,
      entries,
      ...(personId ? { personId } : {}),
    });
  }
  if (!audience.scopeId) return targets;
  const eligible: GrowthTarget[] = [];
  for (const target of targets) {
    if (
      await deps.memory.systemProposalAllowed(tx, {
        requestedForUserId: owner.ownerUserId,
        scopeId: target.scopeId,
        path: target.path,
      })
    )
      eligible.push(target);
  }
  return eligible;
}
