import { memoryFiles, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { McpSource } from "../ocw-mcp";
import { decidePermission, loadPrincipalFacts, loadRules, memoryResource } from "../organization";
import { protectedWorkspaceNote } from "./member-memory";
import { loadScope } from "./scopes";

export function mcpNoteSource(scopeId: string, id: string, revision: number): McpSource {
  return {
    sourceKind: "memory",
    sourceType: "note",
    sourceId: id,
    sourceVersion: String(revision),
    parentId: scopeId,
    tainted: true,
  };
}
/** Every old path must still pass the owning resolver, including restrictive folder rules. */
export async function retainsMcpNote(tx: Tx, userId: string, r: McpSource, lock = false) {
  if (r.sourceKind !== "memory" || r.sourceType !== "note" || !r.parentId) return false;
  const query = tx
    .select({ path: memoryFiles.path, owner: memoryFiles.personalOwnerUserId, version: memoryFiles.version })
    .from(memoryFiles)
    .where(
      and(eq(memoryFiles.id, r.sourceId), eq(memoryFiles.scopeId, r.parentId), isNull(memoryFiles.deletedAt)),
    );
  const [file] = await (lock ? query.for("share") : query);
  if (
    !file ||
    protectedWorkspaceNote(file.path) ||
    String(file.version) !== r.sourceVersion ||
    (file.owner && file.owner !== userId)
  )
    return false;
  const scope = await loadScope(tx, r.parentId);
  const principal = await loadPrincipalFacts(tx, { kind: "user", userId });
  const resource = memoryResource(scope.facts, file.path, { kind: "user", id: userId });
  return decidePermission(principal, resource, await loadRules(tx), "memory.read").allowed;
}
