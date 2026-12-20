import { FOLDER_LIMITS as L } from "@ocw/contracts";
import type { ApiModule, Core } from "../../core";
import { type JobData, type JobHandler, lastAttempt } from "../../lib/jobs";
import type { ApprovalService } from "../approval";
import type { ObjectStorage } from "../artifact";
import type { DeviceHub } from "../device";
import { createPermissionService } from "../organization";
import type { WorkSessionModule } from "../work-session";
import { registerApplyRoutes } from "./apply-api";
import { sweepFolderTransfers } from "./cleanup";
import { registerCommandGrants } from "./command-grant";
import { registerFolderDeviceRoutes } from "./device-routes";
import { activeExecution } from "./execution";
import type { FolderServices } from "./grants";
import { registerFolderReview } from "./operations";
import { registerCleanupRoutes } from "./release";
import { registerStageRoutes } from "./reservation";
import { registerHandoffRoutes } from "./results";
import { registerResultReviewRoutes } from "./review-routes";
import { registerFolderRoutes } from "./routes";
import { closeBoundSession } from "./stop";
import { handleRejectedStage, serviceOffline, superviseLease } from "./supervision";
import { registerFolderTransfers } from "./transfer-routes";

export { decideFolder, type FolderServices } from "./grants";

// Re-arm a single, bounded check after the last ordinary retry. A prolonged
// outage must never turn a temporary storage failure into a leaked object,
// or a missed heartbeat into an implicit release.
function reliableCheck<Q extends "local_folder.supervise" | "local_folder.sweep">(
  core: Core,
  name: Q,
  work: (data: JobData<Q>) => Promise<void>,
): JobHandler<Q> {
  return async (data, ctx) => {
    try {
      await work(data);
    } catch {
      if (lastAttempt(ctx))
        await core.db.withTenant(
          { organizationId: data.organizationId, userId: data.ownerId },
          async (tx) => {
            await core.jobs.sendInTx(tx, name, data, { startAfter: new Date(Date.now() + L.claimMs) });
          },
        );
      throw Error("Private folder check unavailable");
    }
  };
}

export function createLocalFoldersModule(
  core: Core,
  deps: {
    hub: DeviceHub;
    approvals: ApprovalService;
    storage: ObjectStorage | null;
    finishSession: WorkSessionModule["finishFolder"];
    commandPermit: WorkSessionModule["commandPermit"];
    startSession: WorkSessionModule["start"];
  },
): ApiModule {
  const services: FolderServices = {
    core,
    ...deps,
    permissions: createPermissionService(core),
    closeBound: (tx, row, reason) => closeBoundSession(tx, services, row, reason),
    rejectedStage: (device, row) => handleRejectedStage(services, device, row),
    serviceOffline: (tx, d, reason) => serviceOffline(tx, services, d, reason),
    execution: (tx, row) => activeExecution(tx, services, row),
  };
  core.localFolders = services;
  return {
    name: "local-folders",
    register: (app) => {
      core.jobs.work(
        "local_folder.supervise",
        reliableCheck(core, "local_folder.supervise", (data) => superviseLease(services, data)),
        { batchSize: 1, localConcurrency: 1 },
      );
      registerFolderRoutes(app, services);
      registerFolderReview(app, services);
      registerFolderDeviceRoutes(app, services);
      registerFolderTransfers(app, services);
      registerStageRoutes(app, services);
      registerHandoffRoutes(app, services);
      registerCleanupRoutes(app, services);
      registerResultReviewRoutes(app, services);
      registerApplyRoutes(app, services);
      core.jobs.work(
        "local_folder.sweep",
        reliableCheck(core, "local_folder.sweep", (data) => sweepFolderTransfers(services, data)),
        { batchSize: 1, localConcurrency: 1 },
      );
      registerCommandGrants(app, services);
    },
  };
}

export { folderApprovalPort, folderProposal, recordReviewedFolder } from "./approval";
export { queueFolderCall } from "./commands";
export { acquireFolderLease, type FolderLease, generationOf } from "./leases";
export {
  availableRoots,
  receiveFolderOperation,
  startFolderOperation,
  stopFolderOperations,
  waitForFolderOperation,
} from "./operations";
