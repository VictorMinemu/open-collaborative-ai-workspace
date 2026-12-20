import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { GrowthRun, GrowthSource } from "./evidence";

/** Preflight uses only a revision watermark. A manual correction can be
 * reconsidered only on writing sent after that correction. */
export async function styleWatermark(tx: Tx, run: GrowthRun, sources: GrowthSource[]) {
  const { rows } = await tx.execute<{ updated: string | null; pending: boolean }>(sql`
 select (select max(f.updated_at)::text from app.memory_files f join app.memory_scopes s on s.id=f.scope_id
    where s.kind='personal' and s.agent_id=${run.agentId} and s.owner_user_id=${run.ownerUserId}
     and lower(f.path)='profile.md') as updated,
  exists(select from app.approval_requests a where a.kind='memory.profile' and a.requested_for_user_id=${run.ownerUserId}
   and a.requested_by_agent_id=${run.agentId} and a.status='pending' and a.expires_at>now()) as pending`);
  const state = rows[0]!;
  if (state.pending) return false;
  if (!state.updated) return true;
  return sources.some((s) => Date.parse(s.observedAt) > Date.parse(state.updated!));
}
