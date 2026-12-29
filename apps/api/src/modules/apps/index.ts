import type { ApiModule, Core } from "../../core";
import { type AppTools, createAppTools } from "./agent";
import { companyKind } from "./company-kind";
import type { Apps } from "./context";
import { registerAppTopic } from "./live";
import { registerAppRoutes } from "./routes";
import { shareKind } from "./share-kind";
import { createAppSweeper } from "./sweeper";
import { createWorkApps, type WorkApps } from "./work-zone";

/** Mini apps made by talking (ADR-0173). */
export function createAppsModule(
  core: Core,
  deps: Omit<Apps, "core">,
): ApiModule & {
  ctx: Apps;
  sweeper: ReturnType<typeof createAppSweeper>;
  tools: AppTools;
  workZone: WorkApps;
} {
  const ctx: Apps = { core, ...deps };
  registerAppTopic(ctx);
  ctx.approvals.register(shareKind(ctx));
  ctx.approvals.register(companyKind(ctx));
  const sweeper = createAppSweeper(ctx);
  const tools = createAppTools(ctx);
  return {
    name: "apps",
    ctx,
    sweeper,
    tools,
    workZone: createWorkApps(ctx, tools),
    register(app) {
      registerAppRoutes(app, ctx);
      sweeper.start();
    },
    close: () => sweeper.stop(),
  };
}

export type { AppTools } from "./agent";
export type { AppActor, Apps } from "./context";
export type { WorkApps, WorkAppTool } from "./work-zone";
