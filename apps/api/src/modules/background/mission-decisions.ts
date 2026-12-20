import {
  deliverReviewedMission,
  lockOrganizationTasks,
  startReviewedMission,
  type TaskWakesDeps,
} from "../agent-channel";
import type { BackgroundDeps } from "./access";
import type { MissionAcceptance } from "./mission-routes";

/** Only the decision path can reach this port. Task admission, a platform
 * card, revision binding and the initial metered event commit together. */
export function missionAcceptance(deps: BackgroundDeps & TaskWakesDeps): MissionAcceptance {
  return {
    lock: lockOrganizationTasks,
    start: (tx, { row, revision }) =>
      startReviewedMission(tx, deps.core, {
        agentId: row.agentId,
        conversationId: row.conversationId,
        threadRootId: row.rootMessageId,
        proposedByEventId: row.proposedByEventId,
        goal: revision.plan.objective,
        maxHours: revision.maxHours,
        maxTurns: revision.maxTurns,
      }),
    deliver: (tx, taskId) => deliverReviewedMission(tx, deps.core, deps, taskId),
  };
}
