import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { type BackgroundSubject, lockBackgroundSubject, revokeBackgroundTasks } from "../agent-channel";

/** Acquire the organization lock before changing a member or agent.
 * Current authority is rechecked by the database after the change. */
export function backgroundLifecycle(core: Core) {
  return {
    lock: lockBackgroundSubject,
    async suspend(tx: Tx, target: BackgroundSubject) {
      const affected = await revokeBackgroundTasks(tx, core, target);
      const userId = "userId" in target ? target.userId : null;
      const agentId = "agentId" in target ? target.agentId : null;
      await tx.execute(sql`select app.suspend_background(${userId}::uuid,${agentId}::uuid)`);
      await core.audit.record(tx, {
        action: "background.suspended",
        actorKind: "system",
        userId,
        agentId,
        resourceType: "userId" in target ? "member" : "agent",
        resourceId: "userId" in target ? target.userId : target.agentId,
        metadata: affected,
      });
    },
  };
}
export type BackgroundLifecycle = ReturnType<typeof backgroundLifecycle>;
