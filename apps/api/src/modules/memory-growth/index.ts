import type { ApiModule, Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { ObjectStorage } from "../artifact";
import type { AutomationProposals } from "../automation";
import type { MemoryService } from "../memory";
import type { ModelGateway } from "../model-gateway";
import type { PermissionService } from "../organization";
import { createGrowthGuard, type GrowthGuard } from "./guard";
import type { ReactionReader } from "./reaction-feedback";
import { registerGrowthRoutes } from "./routes";
import { registerGrowthWorker } from "./worker";

export { type GrowthGuard, type GrowthReference, growthAllowed } from "./guard";
export { type OwnWords, ownRecentWords } from "./own-words";

export interface GrowthDeps {
  reactions?: ReactionReader | undefined;
  core: Core;
  perms: PermissionService;
  memory: MemoryService;
  modelGateway: ModelGateway;
  approvals: ApprovalService;
  automations: AutomationProposals;
  storage: ObjectStorage | null;
}

export function createMemoryGrowthModule(
  core: Core,
  services: Omit<GrowthDeps, "core">,
): { module: ApiModule; guard: GrowthGuard } {
  const deps = { core, ...services };
  return {
    guard: createGrowthGuard(deps),
    module: {
      name: "memory-growth",
      register(app) {
        const testClock = registerGrowthRoutes(app, deps);
        registerGrowthWorker(deps, testClock);
      },
    },
  };
}
