import type { App } from "../../core";
import type { FilesRouteCtx } from "./index";

/**
 * The isolated HTML preview (07.25-27; D-13, D-14, D-15, D-34, D-35, D-37; UI-SPEC § 6.2, R14): a short-lived capability
 * token minted as the signed-in viewer and a session-free fetch re-decided as the token's user through
 * `ctx.fileRefs`. Plan 27 adds `POST /files/preview-token { ref }` → `PreviewTokenResponse` and `GET /files/preview`
 * (exactly `PREVIEW_PATH`, confined to the preview host by lib/preview-host.ts) here; this group is mounted by
 * `createFilesModule` (07.25-14) so that plan never edits the module or app.ts. No route yet.
 */
export function registerPreviewRoutes(app: App, ctx: FilesRouteCtx): void {
  void app;
  void ctx;
}
