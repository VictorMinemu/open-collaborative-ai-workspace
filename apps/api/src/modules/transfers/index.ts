import type { ApiModule, App, Core } from "../../core";
import type { ModelGateway } from "../model-gateway";
import { registerTransferRoutes } from "./routes";

export function createTransfersModule(core: Core, gateway: ModelGateway): ApiModule {
  return {
    name: "transfers",
    register(app: App) {
      registerTransferRoutes(app, core, gateway);
    },
  };
}
