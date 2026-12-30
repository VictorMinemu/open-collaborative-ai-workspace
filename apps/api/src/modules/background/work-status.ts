import {
  AgentChannelWorkStatusResponse,
  BUILTIN_TOOLS,
  PendingCoordinationState,
  WORK_STATUS_LIMITS,
} from "@ocw/contracts";
import { coordinationCases as cases, departmentRuns as runs, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import { agentFacts, findAgent } from "../agent";
import { agentResource, type PermissionService } from "../organization";
import { casesFor } from "./company-engine";
import { view } from "./coordination-events";

type Case = typeof cases.$inferSelect;

/** The principal with the next decision, not everyone who could withdraw or decline. */
export function nextActor(row: Case) {
  switch (row.state) {
    case "delivered":
    case "requested":
    case "accepted":
      return row.recipientId;
    case "alternative":
    case "at_risk":
    case "submitted":
    case "declined":
      return row.senderId;
    default:
      return null;
  }
}

async function pendingProcesses(tx: Tx, ownerId: string) {
  const limit = WORK_STATUS_LIMITS.processes;
  // Same visibility as the process desk. Do not expose the catalog or future participants.
  const list = await tx
    .select()
    .from(runs)
    .where(and(eq(runs.ownerId, ownerId), inArray(runs.status, ["active", "blocked", "recovery"])))
    .orderBy(desc(runs.updatedAt), desc(runs.id))
    .limit(limit + 1);
  const page = list.slice(0, limit);
  const rows = await casesFor(tx, page);
  const processes = page.map(({ id, definitionId, version, status, steps }) => {
    const caseIds: string[] = [];
    const next = new Set<string>();
    if (status !== "active") next.add(ownerId);
    for (const { caseId } of steps) {
      if (!caseId) continue;
      const row = rows.get(caseId);
      if (!row || row.senderId !== ownerId) continue;
      const actor = nextActor(row);
      if (actor) {
        caseIds.push(caseId);
        if (status === "active") next.add(actor);
      }
    }
    return { id, definitionId, version, status, caseIds, nextActorIds: [...next] };
  });
  return { processes, moreProcesses: list.length > limit };
}

/** Read an owner's private snapshot. Resolve access again after the turn was issued.
 * Only the dedicated isolated preparation turn may read a participant's prose. */
export async function readWorkStatus(
  tx: Tx,
  perms: PermissionService,
  agentId: string,
): Promise<AgentChannelWorkStatusResponse> {
  const denied = {
    ok: false,
    code: "not_allowed",
    sentence: "Work status is unavailable for this agent and owner.",
  } as const;
  const { userId } = tenantOf(tx);
  if (!userId) return denied;
  const bot = await findAgent(tx, agentId);
  if (bot?.scope !== "personal" || bot.ownerUserId !== userId || bot.status === "disabled") return denied;
  const user = { kind: "user", userId } as const;
  const agent = { kind: "agent", agentId, onBehalfOfUserId: userId } as const;
  const resource = agentResource(agentFacts(bot), userId);
  if (
    !(await perms.decide(tx, user, "bot.read", resource)).allowed ||
    !(await perms.decide(tx, agent, "bot.tool.use", { ...resource, tool: BUILTIN_TOOLS.workStatus }))
      .allowed ||
    !(await perms.decide(tx, user, "member.read")).allowed ||
    !(await perms.decide(tx, agent, "channel.read")).allowed
  )
    return denied;
  const limit = WORK_STATUS_LIMITS.cases;
  const list = await tx
    .select()
    .from(cases)
    .where(
      and(
        or(eq(cases.senderId, userId), eq(cases.recipientId, userId)),
        inArray(cases.state, PendingCoordinationState.options),
      ),
    )
    .orderBy(desc(cases.updatedAt), desc(cases.id))
    .limit(limit + 1);
  const desk = (await perms.decide(tx, user, "unit.read")).allowed
    ? await pendingProcesses(tx, userId)
    : { processes: null, moreProcesses: false };
  return AgentChannelWorkStatusResponse.parse({
    ok: true,
    cases: list.slice(0, limit).map((row) => {
      const { id, version, state, kind, dueAt, senderId, recipientId } = view(row);
      const outgoing = senderId === userId;
      return {
        id,
        version,
        kind,
        direction: outgoing ? "outgoing" : "incoming",
        counterpartId: outgoing ? recipientId : senderId,
        state,
        nextActorId: nextActor(row),
        dueAt,
      };
    }),
    moreCases: list.length > limit,
    ...desk,
  });
}
