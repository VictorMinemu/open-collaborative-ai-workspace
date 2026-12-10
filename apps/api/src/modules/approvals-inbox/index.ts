import type { ApiModule, App, Core } from "../../core";
import type { ApprovalService } from "../approval";
import { registerInboxRoutes } from "./routes";
import { createInboxService } from "./service";

/**
 * The `approvals-inbox` module (07.24, AGS2-01; D-01, D-02, D-03, D-28, D-36): the viewer-wide list of every pending
 * decision that is theirs, read-only, built from the approval module's public interface. `/approvals` and
 * `/memory/proposals` stay as they are (D-28).
 */
export { createInboxService, type InboxService } from "./service";

export function createApprovalsInboxModule(core: Core, deps: { approvals: ApprovalService }): ApiModule {
  const inbox = createInboxService(deps);
  return {
    name: "approvals-inbox",
    register(app: App) {
      registerInboxRoutes(app, core, inbox);
    },
  };
}
