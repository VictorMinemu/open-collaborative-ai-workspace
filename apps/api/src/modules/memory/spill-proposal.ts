import {
  detectSensitive,
  hasBlockingFinding,
  MEMORY_LIMITS,
  MemorySpill,
  type MemoryToolRefusal,
} from "@ocw/contracts";
import { memoryFiles, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { decideMemory, isPersonalLike, type MemoryActor } from "./access";
import type { ProposalRow } from "./approval-kind";
import { planRootSpill, type RootSpill, requireContainedRead } from "./growth-spill";
import { type LoadedScope, liveFileCount } from "./scopes";

/** Only a server-computed suffix can be authorized. A missing descriptor on an old request never opts in. */
export function approvedSpill(p: Pick<ProposalRow, "path" | "content" | "spill">): RootSpill | null {
  if (!p.spill) return null;
  const check = MemorySpill.safeParse(p.spill);
  if (!check.success) return null;
  const plan = planRootSpill(p.path, p.content + check.data.content, check.data.path);
  return plan && plan.head === p.content && plan.spill.content === check.data.content ? plan : null;
}

export async function spillAccessible(
  tx: Tx,
  perms: PermissionService,
  scope: LoadedScope,
  actor: MemoryActor,
  root: string,
  topic: string,
  decider = false,
) {
  for (const path of [root, topic]) {
    if (!(await decideMemory(perms, tx, actor, "memory.read", scope.facts, path)).allowed) return false;
    if (
      decider &&
      !(
        await decideMemory(
          perms,
          tx,
          actor,
          isPersonalLike(scope.facts) ? "memory.write" : "memory.promote",
          scope.facts,
          path,
        )
      ).allowed
    )
      return false;
  }
  try {
    // A proposal describes a single audience. A folder exception in either direction requires separate work.
    await requireContainedRead(tx, root, topic);
    await requireContainedRead(tx, topic, root);
  } catch (error) {
    if (error instanceof HttpError) return false;
    throw error;
  }
  return true;
}

export async function previewAvailable(tx: Tx, scopeId: string, path: string) {
  const [taken] = await tx
    .select({ id: memoryFiles.id })
    .from(memoryFiles)
    .where(
      and(
        eq(memoryFiles.scopeId, scopeId),
        isNull(memoryFiles.deletedAt),
        sql`lower(${memoryFiles.path})=lower(${path})`,
      ),
    )
    .limit(1);
  return !taken;
}

export async function prepareProposalSpill(
  tx: Tx,
  perms: PermissionService,
  actor: MemoryActor,
  scope: LoadedScope,
  root: string,
  content: string,
  existing: boolean,
  bound?: MemorySpill,
): Promise<{ plan: RootSpill | null } | { refused: MemoryToolRefusal }> {
  const plan = planRootSpill(root, content, bound?.path);
  if (bound && (!plan || plan.spill.content !== bound.content)) return { refused: "version_conflict" };
  if (!plan) return { plan: null };
  if (!(await spillAccessible(tx, perms, scope, actor, root, plan.spill.path))) return { refused: "denied" };
  if (!(await previewAvailable(tx, scope.row.id, plan.spill.path))) return { refused: "version_conflict" };
  if ((await liveFileCount(tx, scope.row.id)) + (existing ? 1 : 2) > MEMORY_LIMITS.filesPerScope)
    return { refused: "scope_full" };
  if ([plan.head, plan.spill.content].some((part) => hasBlockingFinding(detectSensitive(part).findings)))
    return { refused: "secret_detected" };
  return { plan };
}
export async function proposalVisible(
  tx: Tx,
  perms: PermissionService,
  scope: LoadedScope,
  p: ProposalRow,
  viewerId: string,
  decider = false,
) {
  const actor = { kind: "user" as const, userId: viewerId };
  if (!p.spill) return (await decideMemory(perms, tx, actor, "memory.read", scope.facts, p.path)).allowed;
  const plan = approvedSpill(p);
  if (!plan || !p.requestedForUserId) return false;
  const requester: MemoryActor = p.requestedByAgentId
    ? { kind: "agent", agentId: p.requestedByAgentId, onBehalfOfUserId: p.requestedForUserId }
    : { kind: "user", userId: p.requestedForUserId };
  return (
    (await spillAccessible(tx, perms, scope, requester, p.path, plan.spill.path)) &&
    (await spillAccessible(tx, perms, scope, actor, p.path, plan.spill.path, decider))
  );
}
