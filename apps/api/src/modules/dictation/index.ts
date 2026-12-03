import type { ApiModule, App, Core } from "../../core";
import type { ModelGateway } from "../model-gateway";
import { createPermissionService } from "../organization";
import { registerTranscribeRoute } from "./transcribe-route";

/**
 * Dictation (07.13.1.1.5, D-01 … D-05, ADR-0052): speech to text for any composer. The organization's engine (chosen by
 * an admin), the member's language, and one transcription route decided by `dictation.use`, a daily cap and a rate
 * limit. Only model-gateway builds the transcription model. Audio lives only in the request's memory: never stored,
 * logged, put in Garage or audited; the transcript is returned to the caller and kept nowhere.
 */
export function createDictationModule(core: Core, deps: { gateway: ModelGateway }): ApiModule {
  const perms = createPermissionService(core);
  return {
    name: "dictation",
    register(app: App) {
      registerTranscribeRoute(app, core, { gateway: deps.gateway, perms });
    },
  };
}
