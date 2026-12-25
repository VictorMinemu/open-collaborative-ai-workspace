import { agreedDeadline, CoordinationCase, CoordinationEvent, EventTypes } from "@ocw/contracts";
import type { coordinationCases as cases, Tx } from "@ocw/db";
import type { BackgroundDeps } from "./access";

type Row = typeof cases.$inferSelect;
export function view(row: Row) {
  const { organizationId: _, requestId: __, ...safe } = row;
  return CoordinationCase.parse({
    ...safe,
    dueAt: agreedDeadline(CoordinationEvent.array().parse(row.events), row.dueAt),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  });
}
export async function notifyCoordination(
  core: BackgroundDeps["core"],
  tx: Tx,
  row: Row,
  action: string,
  agentId?: string,
) {
  if (row.kind === "request" && row.state === "requested" && row.version === 1) {
    await core.jobs.sendInTx(tx, "background.source", {
      kind: "coordination",
      organizationId: row.organizationId,
      caseId: row.id,
      recipientId: row.recipientId,
    });
  }
  await core.audit.record(tx, {
    action: `coordination.${action}`,
    ...(agentId ? { agentId } : {}),
    resourceId: row.id,
    resourceType: "coordination_case",
    metadata: { version: row.version, state: row.state },
  });
  // Acquire the two user stream locks in a stable order even for simultaneous opposite requests.
  for (const participant of [row.senderId, row.recipientId].sort()) {
    await core.realtime.appendEvent(tx, `user:${participant}`, EventTypes.coordinationChanged, {});
  }
  return view(row);
}
