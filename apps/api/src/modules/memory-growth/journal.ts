import { detectSensitive, type MemoryFile } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { decideMemory, requireContainedRead } from "../memory";
import type { GrowthRun } from "./evidence";
import type { GrowthDeps } from "./index";
import { planJournal } from "./patches";

const path = "weekly-log.md";
export type JournalBase = { scopeId: string; fileId: string | null; version: number; content: string };
const actorFor = (run: GrowthRun) => ({
  kind: "agent" as const,
  agentId: run.agentId,
  onBehalfOfUserId: run.ownerUserId,
});

/** Only promote the metadata to a precondition. Journal text never becomes an input observation. */
export async function journalBase(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  scopeId: string,
  lock: boolean,
): Promise<JournalBase | null> {
  const actor = actorFor(run);
  const { row, facts } = await deps.memory.scopeFacts(tx, scopeId);
  if (row.kind !== "personal" || row.ownerUserId !== run.ownerUserId || row.agentId !== run.agentId)
    return null;
  for (const permission of ["memory.read", "memory.write"] as const)
    if (!(await decideMemory(deps.perms, tx, actor, permission, facts, path)).allowed) return null;
  const { rows } = await tx.execute<{ id: string; version: number; eligible: boolean }>(sql`
  select f.id,f.version,not f.outside_content and
   (select count(*) from app.memory_file_revisions r where r.file_id=f.id)=f.version
   and not exists (select from app.memory_file_revisions r where r.file_id=f.id and (r.outside_content or lower(r.path)<>${path})) as eligible
  from app.memory_files f where f.scope_id=${scopeId} and lower(f.path)=${path} and f.deleted_at is null
  ${lock ? sql`for update of f` : sql``}`);
  const current = rows[0];
  if (!current) return { scopeId, fileId: null, version: 0, content: "" };
  if (!current.eligible) return null;
  const file = await deps.memory.readFile(tx, actor, { fileId: current.id });
  if (
    file.version !== current.version ||
    file.outsideContent ||
    detectSensitive(file.content).findings.length
  )
    return null;
  return { scopeId, fileId: file.id, version: file.version, content: file.content };
}

/** The caller holds the window, scope and version locks. The rotation and all
 * other changes in that window commit together, including revisions and audit. */
export async function appendGrowthJournal(
  tx: Tx,
  deps: GrowthDeps,
  run: GrowthRun,
  base: JournalBase,
  text: string,
) {
  if (!run.windowEnd || run.trigger !== "nightly") throw Error("The journal needs a review window");
  const actor = actorFor(run);
  const files: MemoryFile[] = [];
  const { scopeId, fileId, version } = base;
  const { content, archive } = planJournal(base.content, new Date(run.windowEnd), text);
  if (archive) {
    await requireContainedRead(tx, path, archive.path);
    const copy = await deps.memory.writeFile(tx, actor, { op: "create", scopeId, ...archive });
    if (!copy || copy.content !== base.content) throw Error("The journal could not be archived");
    files.push(copy);
  }
  const written = await deps.memory.writeFile(
    tx,
    actor,
    fileId
      ? { op: "update", fileId, expectedVersion: version, content }
      : { op: "create", scopeId, path, content },
  );
  if (!written) throw Error("The journal could not be written");
  return [...files, written];
}
