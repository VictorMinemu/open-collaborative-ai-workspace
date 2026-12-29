import type { ApiModule, Core } from "../../core";
import type { AppServicePort, Apps } from "../apps";
import type { ConnectorCallService } from "../connectors";
import type { PermissionService } from "../organization";
import { registerAppServiceRoutes } from "./routes";
import { createAppServicePort } from "./write";

export interface AppServices {
  core: Core;
  perms: PermissionService;
  apps: Apps;
  calls: ConnectorCallService;
}

/**
 * Connected services inside mini apps (ADR-0173). An app says which tools of which services its page may ask for. Each
 * person decides once whether it may use one of their own accounts for them, and sees every call that changes something
 * before it leaves. The page never learns a key, an address or an account id, and never reaches a service itself.
 */
export function createAppServicesModule(
  core: Core,
  deps: Omit<AppServices, "core">,
): ApiModule & { port: AppServicePort } {
  const ctx: AppServices = { core, ...deps };
  return {
    name: "app-services",
    port: createAppServicePort(ctx),
    register: (app) => registerAppServiceRoutes(app, ctx),
  };
}
