import type { App } from "../../core";
import type { FilesRouteCtx } from "./index";

/**
 * Files › In chats (07.25-28; D-22, D-44; UI-SPEC R12, § 3.4): the attachments of the viewer's conversations with one
 * personal agent, listed through chat's own readable set (`agentConversationIds` + `listConversationAttachments`).
 * Plan 28 adds `GET /agents/:id/files/uploads?cursor=&q=` → `UploadsList` here; this group is mounted by
 * `createFilesModule` (07.25-14) so that plan never edits the module or app.ts. No route yet.
 */
export function registerUploadsRoutes(app: App, ctx: FilesRouteCtx): void {
  void app;
  void ctx;
}
