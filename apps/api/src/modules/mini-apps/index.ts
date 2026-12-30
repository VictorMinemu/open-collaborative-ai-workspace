import type { ApiModule, Core } from "../../core";
import { observeMiniAppBoards } from "../chat";
import { observeOrganizationAccess } from "../organization";
import { registerMiniAppApprovalKinds } from "./approval";
import { registerMiniAppCardViews } from "./cards";
import { registerAppCleanup } from "./cleanup";
import type { MiniApps } from "./context";
import { registerDraftRoutes } from "./draft-routes";
import { registerMiniAppExport } from "./export-routes";
import { onMiniAppBoardChange } from "./invalidations";
import { invalidateAppAuthority } from "./lifecycle";
import { observePublicPolicy } from "./public-policy";
import { registerMiniAppReleaseRoutes } from "./release-routes";
import { registerMiniAppReviewRoutes } from "./review-routes";
import { registerMemberRoutes } from "./routes";
import { registerShareRoutes } from "./share-routes";
import { registerAppStreams } from "./streams";

export { registerPublicRoutes } from "./public-routes";
export { isolateResponse, registerViewer } from "./viewer-response";

export function createMiniAppsModule(
  core: Core,
  deps: Omit<MiniApps, "core">,
): ApiModule & { ctx: MiniApps } {
  const ctx: MiniApps = { core, ...deps };
  registerAppStreams(ctx);
  registerMiniAppCardViews(ctx);
  const removeBoard = observeMiniAppBoards(core.realtime, (tx, change) =>
    onMiniAppBoardChange(tx, ctx, change),
  );
  const removeReview = registerMiniAppApprovalKinds(ctx);
  const remove = observeOrganizationAccess(core, (tx, change) => invalidateAppAuthority(tx, ctx, change));
  return {
    name: "mini-apps",
    ctx,
    async register(app) {
      await observePublicPolicy(core);
      registerDraftRoutes(app, ctx);
      registerMiniAppReviewRoutes(app, ctx);
      registerMiniAppReleaseRoutes(app, ctx);
      registerShareRoutes(app, ctx);
      registerMiniAppExport(app, ctx);
      registerMemberRoutes(app, ctx);
      registerAppCleanup(ctx);
    },
    async close() {
      removeBoard();
      remove();
      removeReview();
    },
  };
}

export { type AppTurnActor, changeMiniAppForTurn, miniAppForReply, readMiniAppForTurn } from "./agent-data";
export { appAuthority } from "./authority";
export { postMiniAppCard } from "./cards";
export type { MiniApps } from "./context";
export { prepareDraft } from "./drafts";
