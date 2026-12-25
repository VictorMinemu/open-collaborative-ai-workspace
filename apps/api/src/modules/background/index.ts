import type { ApiModule } from "../../core";
import type { TaskWakesDeps } from "../agent-channel";
import type { BackgroundDeps } from "./access";
import { registerCompanyProcesses } from "./company-processes";
import { registerCoordination } from "./coordination";
import { verifyEvidence } from "./evidence";
import { projectClaims } from "./evidence-view";
import { registerPreparation } from "./preparation";
import { registerRouting } from "./routing";
import { registerSourceProof } from "./source-proof";

export type { EvidenceScope } from "./evidence";

import { followUpLinks } from "./follow-up-notices";
import { registerFollowUpRoutes } from "./follow-up-routes";
import { missionAcceptance } from "./mission-decisions";
import { missionCommands } from "./mission-progress";

export type { MissionCommands } from "./mission-progress";

import { registerMissionRoutes } from "./mission-routes";
import { missionForTurn } from "./mission-view";
import { registerPulseRoutes } from "./pulse-routes";
import { backgroundLifecycle } from "./reconcile";
import { privateReview } from "./review-result";

export type { BackgroundLifecycle } from "./reconcile";

import { startBackground } from "./worker";

export type { ReviewPort } from "./review-result";
export { readWorkStatus } from "./work-status";

import { registerSourceRoutes } from "./source-routes";
import { registerBackgroundTestRoutes } from "./test-routes";
export function createBackgroundModule(deps: BackgroundDeps & TaskWakesDeps): ApiModule {
  deps.core.checkBackgroundEvidence = (tx, scope, refs) => verifyEvidence(tx, deps, scope, refs);
  deps.core.projectHelperClaims = (tx, scope, claims) => projectClaims(tx, deps, scope, claims);
  deps.core.backgroundLifecycle = backgroundLifecycle(deps.core);
  deps.core.privateReview = (tx, key) => privateReview(tx, deps, key);
  deps.core.followUpLinks = (tx, ids) => followUpLinks(tx, deps, ids);
  deps.core.missionCommands = missionCommands(deps);
  deps.core.missionForTurn = (tx, id) => missionForTurn(tx, deps, id);
  return {
    name: "background",
    register(app) {
      registerCoordination(app, deps);
      registerCompanyProcesses(app, deps);
      registerPreparation(app, deps);
      registerRouting(app, deps);
      registerSourceProof(app, deps);
      registerSourceRoutes(app, deps);
      registerFollowUpRoutes(app, deps);
      registerMissionRoutes(app, deps, missionAcceptance(deps));
      registerPulseRoutes(app, deps);
      registerBackgroundTestRoutes(app, deps, startBackground(deps).review);
    },
  };
}
