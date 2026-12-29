import type { ApiModule, App, Core } from "../../core";
import type { ModelGateway } from "../model-gateway";
import { createPermissionService } from "../organization";
import { createMeasuredTranscription, type MeasuredTranscription } from "./measured";
import { registerDictationRoutes } from "./routes";
import { createDictationSlots } from "./slots";
import { registerTranscribeRoute } from "./transcribe-route";
import { createWhisperHealth } from "./whisper-health";

/**
 * Dictation (07.13.1.1.5, D-01 … D-05, ADR-0052): speech to text for any composer. The organization's engine (chosen by
 * an admin), the member's language, and one transcription route decided by `dictation.use`, a daily cap and a rate
 * limit. Only model-gateway builds the transcription model. Audio lives only in the request's memory: never stored,
 * logged, put in Garage or audited; the transcript is returned to the caller and kept nowhere.
 */
export function createDictationModule(
  core: Core,
  deps: { gateway: ModelGateway },
): ApiModule & { service: MeasuredTranscription } {
  const perms = createPermissionService(core);
  // One probe of the self-hosted engine for the process, cached 30 s (Settings › Dictation offers it only while it answers).
  const health = createWhisperHealth({ url: core.env.OCW_WHISPER_URL ?? null });
  // Review WR-01, WR-02: one dictation in flight per member (Redis), at most OCW_DICTATION_MAX_CONCURRENT per instance.
  const slots = createDictationSlots({
    redis: core.bus.pub,
    maxConcurrent: core.env.OCW_DICTATION_MAX_CONCURRENT,
  });
  const service = createMeasuredTranscription(core, { gateway: deps.gateway, perms, slots, health });
  return {
    service,
    name: "dictation",
    register(app: App) {
      registerDictationRoutes(app, core, { gateway: deps.gateway, health, perms });
      registerTranscribeRoute(app, core, { gateway: deps.gateway, perms, slots, health, service });
    },
  };
}

export type { MeasuredTranscription } from "./measured";
export { loadDictationLanguage, saveDictationLanguage } from "./preferences";
export { dictationError } from "./settings";
export { dictationLimit, readBounded as readDictationBody } from "./transcribe-route";
