import type { ApiModule, Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { ConnectorCallService } from "../connectors";
import type { PermissionService } from "../organization";
import type { WorkSessionModule } from "../work-session";
import { requesterRules } from "./approval-hold";
import { workConnectorCallKind } from "./approval-kind";
import { runWorkConnectorCall } from "./call";
import { createDeviceConnectors, type DeviceConnectorsFactory } from "./device-calls";
import { mintConnectorGrant } from "./grant";
import { closeLostCalls } from "./ledger";
import { registerWorkConnectorRoutes } from "./routes";

export type { DeviceConnectorsFactory, DeviceConnectorsRelay } from "./device-calls";

export interface WorkConnectorsModule extends ApiModule {
  name: "work-connectors";
  /** One relay per Device Link, for the device hub (plan 06). */
  bridge: DeviceConnectorsFactory;
}

/**
 * work-connectors module (07.42, ADR-0117): a person's connected services inside their Work Zone sessions. It mints the
 * tools of each prompt and runs each call for the prompt's author. No token, address or account id leaves the API.
 */
export function createWorkConnectorsModule(
  core: Core,
  deps: {
    sessions: WorkSessionModule;
    connectorCalls: ConnectorCallService;
    /** Where a call asks a person (`work_connector.call`). Null: nobody can be asked, so such a call is refused. */
    approvals: ApprovalService | null;
    perms: PermissionService;
  },
): WorkConnectorsModule {
  const { sessions, connectorCalls: calls, approvals, perms } = deps;
  approvals?.register(workConnectorCallKind({ sessions }));
  return {
    name: "work-connectors",
    register: (app) => registerWorkConnectorRoutes(app, core, { perms }),
    bridge: createDeviceConnectors(core, sessions, {
      mint: async (principal) => {
        const requester = await requesterRules(core, principal);
        return core.db.withTenant(
          { organizationId: principal.organizationId, userId: principal.authorUserId },
          (tx) => mintConnectorGrant(tx, principal, { calls, perms, approvals }, requester),
        );
      },
      closeLost: (device) => closeLostCalls(core, device),
      call: (run) => runWorkConnectorCall(core, { sessions, calls, perms, approvals }, run),
    }),
  };
}
