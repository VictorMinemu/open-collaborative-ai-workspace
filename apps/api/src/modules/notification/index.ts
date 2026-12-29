import type { ApiModule, Core } from "../../core";
import { createConversationAccess } from "../chat";
import type { OnlineSet } from "../realtime";
import { registerPrefsRoutes } from "./prefs";
import { registerNotificationRoutes } from "./routes";
import { createNotificationService } from "./service";

export { loadPrefs, registerPrefsRoutes, savePrefs } from "./prefs";
export { computeRecipients, type RecipientsInput } from "./recipients";
export {
  MENTIONS_FILTER_KINDS,
  NOTIFIABLE_KINDS,
  type NotificationDeps,
  notifyUsers,
  unreadCountFor,
  // 07.6-13: the personal digest lists unread notifications through the inbox's own visibility rule.
  visible as visibleNotifications,
} from "./service";
export { snippetOf } from "./snippet";

/**
 * Notification module (PRD Notification service, CHAT-08, D-02 in-app only): observes chat messages through the
 * chat-events seam (chat never imports this module), writes ids-only notifications in the message transaction and
 * serves the inbox: `GET /notifications`, `POST /notifications/read`, and the preferences (CHAT-10, prefs.ts):
 * `GET|PUT /notification-prefs`, `PUT /conversations/:id/notification-settings`.
 */
export function createNotificationModule(core: Core, deps: { online: OnlineSet }): ApiModule {
  const access = createConversationAccess(core);
  const service = createNotificationService(core, { online: deps.online, access });
  core.chatEvents.onMessagePosted(service.onPosted);
  core.chatEvents.onMessageEdited(service.onEdited);
  core.chatEvents.onConversationRead(service.onRead);
  return {
    name: "notification",
    register(app) {
      registerNotificationRoutes(app, { core, access });
      registerPrefsRoutes(app, { core, access });
    },
  };
}
