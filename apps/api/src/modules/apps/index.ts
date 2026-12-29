import type { ApiModule, Core } from "../../core";
import { type AppTools, createAppTools } from "./agent";
import type { Apps } from "./context";
import { registerAppRoutes } from "./routes";

/** Mini apps made by talking (ADR-0173). */
export function createAppsModule(
  core: Core,
  deps: Omit<Apps, "core">,
): ApiModule & {
  ctx: Apps;
  tools: AppTools;
} {
  const ctx: Apps = { core, ...deps };
  return { name: "apps", ctx, tools: createAppTools(ctx), register: (app) => registerAppRoutes(app, ctx) };
}

export type { AppTools } from "./agent";
export type { AppActor, Apps } from "./context";
