import type { ApiModule, App, Core } from "../../core";
import type { ApprovalService } from "../approval";
import { createConversationAccess } from "../chat";
import type { AdvancedInboxSource } from "../connectors";
import { registerInboxRoutes } from "./routes";
import { createInboxService, type InboxService } from "./service";

/**
 * The `approvals-inbox` module (07.24, AGS2-01, AGS2-03; D-01, D-02, D-03, D-04, D-28, D-36): the viewer-wide list of
 * every pending decision and unanswered question that is theirs, read-only, built from the approval module's public
 * interface, the question provider of the chat-agent bridge and the chat module's readable set. `/approvals` and
 * `/memory/proposals` stay as they are (D-28).
 */
export { createInboxService, type InboxService } from "./service";

export function createApprovalsInboxModule(
  core: Core,
  deps: { approvals: ApprovalService; advancedConnections: () => AdvancedInboxSource | null },
): ApiModule & { inbox: InboxService } {
  const inbox = createInboxService({
    approvals: deps.approvals,
    advancedConnections: deps.advancedConnections,
    access: createConversationAccess(core),
    // Registered by agent-channel at its creation; read per request (none = no question items).
    questions: () => core.chatAgent.questionCards(),
  });
  return {
    name: "approvals-inbox",
    inbox,
    register(app: App) {
      registerInboxRoutes(app, core, inbox);
    },
  };
}
