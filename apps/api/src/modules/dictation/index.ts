import type { ApiModule, App, Core } from "../../core";
import type { ModelGateway } from "../model-gateway";
import { createPermissionService } from "../organization";
import { registerDictationRoutes } from "./routes";
import { registerTranscribeRoute } from "./transcribe-route";
import { createWhisperHealth } from "./whisper-health";

/**
 * Dictation (07.13.1.1.5, D-01 … D-05, ADR-0052): speech to text for any composer. The organization's engine (chosen by
 * an admin), the member's language, and one transcription route decided by `dictation.use`, a daily cap and a rate
 * limit. Only model-gateway builds the transcription model. Audio lives only in the request's memory: never stored,
 * logged, put in Garage or audited; the transcript is returned to the caller and kept nowhere.
 */
export function createDictationModule(core: Core, deps: { gateway: ModelGateway }): ApiModule {
  const perms = createPermissionService(core);
  // One probe of the self-hosted engine for the process, cached 30 s (Settings › Dictation offers it only while it answers).
  const health = createWhisperHealth({ url: core.env.OCW_WHISPER_URL ?? null });
  return {
    name: "dictation",
    register(app: App) {
      registerDictationRoutes(app, core, { gateway: deps.gateway, health, perms });
      registerTranscribeRoute(app, core, { gateway: deps.gateway, perms });
    },
  };
}
