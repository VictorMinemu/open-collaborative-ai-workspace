import type { ApiModule, Core } from "../../core";
import type { Apps } from "./context";
import { registerAppRoutes } from "./routes";

/** Mini apps made by talking (ADR-0169). */
export function createAppsModule(core: Core, deps: Omit<Apps, "core">): ApiModule & { ctx: Apps } {
  const ctx: Apps = { core, ...deps };
  return { name: "apps", ctx, register: (app) => registerAppRoutes(app, ctx) };
}

export type { AppActor, Apps } from "./context";
