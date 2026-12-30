import type { ApiModule, Core } from "../../core";
import { type AppTools, createAppTools } from "./agent";
import { companyKind } from "./company-kind";
import type { AppServicePort, Apps, ReviewAsk } from "./context";
import { registerAppTopic } from "./live";
import { registerAppRoutes } from "./routes";
import { shareKind } from "./share-kind";
import { createAppSweeper } from "./sweeper";
import { createWorkApps, type WorkApps } from "./work-zone";

/** Mini apps made by talking (ADR-0173). */
export function createAppsModule(
  core: Core,
  deps: Omit<Apps, "core" | "services">,
): ApiModule & {
  ctx: Apps;
  sweeper: ReturnType<typeof createAppSweeper>;
  tools: AppTools;
  workZone: WorkApps;
  /** The review is built on this module, so it is given afterwards. */
  reviewWith(ask: ReviewAsk): void;
  /** The same for the connected services an app may use. */
  servicesWith(port: AppServicePort): void;
} {
  const ctx: Apps = { core, ...deps };
  registerAppTopic(ctx);
  ctx.approvals.register(shareKind(ctx));
  ctx.approvals.register(companyKind(ctx));
  const sweeper = createAppSweeper(ctx);
  let review: ReviewAsk | null = null;
  const tools = createAppTools(ctx, (...asked) => {
    if (!review) throw new Error("the review of apps is not wired");
    return review(...asked);
  });
  return {
    name: "apps",
    ctx,
    sweeper,
    tools,
    workZone: createWorkApps(ctx, tools),
    reviewWith(ask) {
      review = ask;
    },
    servicesWith(port) {
      ctx.services = port;
    },
    register(app) {
      registerAppRoutes(app, ctx);
      sweeper.start();
    },
    close: () => sweeper.stop(),
  };
}

export type { AppTools } from "./agent";
export {
  type AppActor,
  type AppServicePort,
  type Apps,
  auditActor,
  invalid,
  type ReviewAsk,
} from "./context";
export { rowChanged } from "./live";
export { fold } from "./share-kind";
export { assertGrain, authorsOf, namedServices, type OpenApp, openApp, people, strangers } from "./store";
export type { WorkApps, WorkAppTool } from "./work-zone";
