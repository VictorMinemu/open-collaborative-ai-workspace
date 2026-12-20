import type { DictationEngine } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { forbidden, notFound } from "../../lib/errors";
import {
  type ModelGateway,
  type ResolvedTranscription,
  type TranscriptionChoice,
  TranscriptionError,
  type TranscriptionOutcome,
} from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";
import { meetingFrames } from "./audio";
import { loadDictationLanguage } from "./preferences";
import { buildDictationPrompt, dictationTerms, isNotSpeech } from "./prompt";
import { dictationChoice, dictationError, loadDictationSettingsRow } from "./settings";
import type { DictationSlots } from "./slots";
import { msUsedToday, recordDictationUsage } from "./usage";
import type { WhisperHealth } from "./whisper-health";

const ENGINE_ERROR = {
  not_configured: "dictation_not_configured",
  engine_down: "dictation_engine_down",
  engine_refused: "dictation_engine_refused",
  no_speech: "dictation_no_speech",
  too_long: "dictation_too_long",
} as const;
type Reader = { organizationId: string; userId: string; sessionId: string };
type Deps = { gateway: ModelGateway; perms: PermissionService; slots: DictationSlots; health: WhisperHealth };
type BoundedInput = {
  audio: Uint8Array;
  engine: DictationEngine;
  /** Claim only after resolving the engine. A denied preflight never leaves a paid attempt. */
  claim?: (tx: Tx, frames: number) => Promise<void>;
  /** Link the permanent numeric receipt to a temporary control row in the very same commit. */
  settle?: (tx: Tx, receiptId: string, accepted: boolean) => Promise<boolean>;
};
type MicInput = {
  audio: Uint8Array;
  choice: TranscriptionChoice;
  defaultLanguage: string;
  durationMs: number;
  measuredMs: number;
};

export function createMeasuredTranscription(core: Core, { gateway, perms, slots, health }: Deps) {
  async function active(viewer: Reader) {
    if (
      !(await core.identity.isSessionActive(viewer.sessionId, viewer)) ||
      !(await core.identity.isMemberActive(viewer.organizationId, viewer.userId))
    )
      throw notFound();
  }
  async function choose(tx: Tx, viewer: Reader, engine: DictationEngine, ms: number) {
    if (
      !(await perms.decide(tx, { kind: "user", userId: viewer.userId }, "dictation.use", orgResource()))
        .allowed
    )
      throw forbidden();
    const row = await loadDictationSettingsRow(tx);
    const choice = dictationChoice(row, core.env, await gateway.transcriptionModelsKeys(tx));
    if (!row || !choice || choice.engine !== engine) throw dictationError("dictation_not_configured");
    if ((await msUsedToday(tx, viewer.userId)) + ms > row.dailyMinutesCap * 60_000)
      throw dictationError("dictation_cap");
    return { choice, defaultLanguage: row.defaultLanguage };
  }
  async function check(viewer: Reader, engine: DictationEngine, frames = 1) {
    await active(viewer);
    const selected = await core.db.withTenant(viewer, (tx) =>
      choose(tx, viewer, engine, Math.ceil(frames / 16)),
    );
    if (selected.choice.engine === "self_hosted" && !(await health.reachable()))
      throw dictationError("dictation_engine_down");
    return { engine, metered: engine !== "self_hosted" };
  }
  async function invoke(viewer: Reader, input: MicInput | BoundedInput, frames: number) {
    const { userId, sessionId } = viewer;
    const meeting = "engine" in input ? input : null;
    const mic = "choice" in input ? input : null;
    const measuredMs = mic?.measuredMs ?? Math.ceil(frames / 16);
    if (meeting) await active(viewer);
    const { resolved, language, prompt } = await core.db.withTenant(viewer, async (tx) => {
      const choice = mic ?? (await choose(tx, viewer, meeting!.engine, measuredMs));
      let resolved: ResolvedTranscription;
      try {
        resolved = await gateway.resolveTranscription(tx, choice.choice);
      } catch (error) {
        if (error instanceof TranscriptionError) throw dictationError(ENGINE_ERROR[error.code]);
        throw error;
      }
      const selected = (await loadDictationLanguage(tx, userId)) ?? choice.defaultLanguage;
      const language = selected === "auto" ? null : selected;
      // Transient meeting audio never pulls organization, project or directory data into the provider context.
      const prompt = mic
        ? buildDictationPrompt({ language, terms: await dictationTerms(tx, core, viewer) })
        : null;
      await meeting?.claim?.(tx, frames);
      return { resolved, language, prompt };
    });
    let outcome: TranscriptionOutcome | null = null;
    let failure: TranscriptionError | null = null;
    try {
      outcome = await gateway.transcribe(resolved, { audio: input.audio, language, prompt });
    } catch (error) {
      if (error instanceof TranscriptionError) failure = error;
      else if (meeting) failure = new TranscriptionError("engine_down");
      else throw error;
    }
    // A canonical PCM window is exact. The ordinary recorder must retain the larger of all three bounds.
    const engineMs = outcome?.durationSeconds != null ? Math.round(outcome.durationSeconds * 1000) : 0;
    const audioMs = mic ? Math.max(mic.durationMs, measuredMs, engineMs) : measuredMs;
    if (outcome && isNotSpeech(outcome.text, prompt)) {
      outcome = null;
      failure = new TranscriptionError("no_speech");
    }
    if (meeting && outcome && Buffer.byteLength(outcome.text) > 65536) {
      outcome = null;
      failure = new TranscriptionError("too_long");
    }
    const { receiptId, release } = await core.db.withTenant(viewer, async (tx) => {
      // A meeting retry may incur a second charge after a timeout. Each dispatch receives its own numeric receipt.
      const receiptId =
        meeting || outcome || failure?.code === "no_speech"
          ? await recordDictationUsage(tx, {
              userId,
              engine: resolved.engine,
              model: resolved.modelId,
              audioMs,
              metered: resolved.metered,
            })
          : null;
      const release = receiptId && meeting?.settle ? await meeting.settle(tx, receiptId, !!outcome) : true;
      await core.audit.record(tx, {
        action: "dictation.transcribed",
        resourceType: "dictation",
        resourceId: userId,
        sessionId,
        result: failure ? "error" : "success",
        metadata: {
          engine: resolved.engine,
          model: resolved.modelId,
          seconds: Math.ceil(audioMs / 1000),
          result: failure ? failure.code : "ok",
        },
      });
      return { receiptId, release };
    });
    if (!release) throw notFound();
    if (failure || !outcome || !receiptId) throw dictationError(ENGINE_ERROR[failure?.code ?? "engine_down"]);
    if (meeting) {
      await active(viewer);
      const allowed = await core.db.withTenant(
        viewer,
        async (tx) =>
          (await perms.decide(tx, { kind: "user", userId }, "dictation.use", orgResource())).allowed,
      );
      if (!allowed) throw forbidden();
    }
    return {
      text: outcome.text,
      language: outcome.language ?? language,
      durationMs: audioMs,
      receiptId,
      frames,
      metered: resolved.metered,
    };
  }
  async function reserve(viewer: Reader, engine: DictationEngine) {
    const slot = await slots.acquire(viewer.userId);
    if (slot === "server_busy") throw dictationError("dictation_busy");
    if (slot === "member_busy") throw dictationError("dictation_in_progress");
    try {
      await check(viewer, engine);
    } catch (error) {
      await slot.release();
      throw error;
    }
    let consumed = false;
    return {
      release: () => slot.release(),
      async transcribe(input: BoundedInput) {
        if (consumed || input.engine !== engine) throw dictationError("dictation_in_progress");
        consumed = true;
        const frames = meetingFrames(input.audio);
        if (!frames) throw dictationError("dictation_unsupported_audio");
        return invoke(viewer, input, frames);
      },
    };
  }
  return {
    check,
    reserve,
    async transcribeMeasured(viewer: Reader, input: BoundedInput) {
      const held = await reserve(viewer, input.engine);
      try {
        return await held.transcribe(input);
      } finally {
        await held.release();
      }
    },
    async microphone(viewer: Reader, input: MicInput) {
      const { text, language, durationMs } = await invoke(viewer, input, 0);
      return { text, language, durationMs };
    },
  };
}
export type MeasuredTranscription = ReturnType<typeof createMeasuredTranscription>;
