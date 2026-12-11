import type { App } from "../../core";
import type { FilesRouteCtx } from "./index";

/**
 * Send to a chat (07.25-28; D-02, D-03, D-44; UI-SPEC R18, § 11.8): a server-side copy of an attachment or a Saved file
 * (`ctx.fileRefs.copySource`, decided as the viewer) into a conversation the viewer can post in, as a ready, unsent
 * attachment of their next message. Plan 28 adds `POST /files/send-to-chat { ref, conversationId }` →
 * `SendToChatResponse` here; this group is mounted by `createFilesModule` (07.25-14) so that plan never edits the module
 * or app.ts. No route yet.
 */
export function registerCopyRoutes(app: App, ctx: FilesRouteCtx): void {
  void app;
  void ctx;
}
