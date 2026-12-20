import { type Tx, tenantOf } from "@ocw/db";
import type { Core } from "../../core";

export async function auditPulse(
  tx: Tx,
  core: Core,
  agentId: string,
  change:
    | { action: "enable" | "disable"; version: number; limitVersion: number; id: string }
    | { action: "denied"; code: string },
) {
  const { userId } = tenantOf(tx);
  if (!userId) return;
  const denied = change.action === "denied";
  await core.audit.record(tx, {
    action: `background.pulse_${change.action}`,
    resourceType: "pulse_enrollment",
    actorKind: "user",
    actorId: userId,
    userId,
    agentId: denied ? null : agentId,
    resourceId: denied ? null : change.id,
    result: denied ? "denied" : "success",
    metadata: denied ? { code: change.code } : { version: change.version, limitVersion: change.limitVersion },
  });
}
