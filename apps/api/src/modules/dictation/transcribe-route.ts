import { DICTATION_MAX_BYTES, DictationResult, DictationTranscribeQuery } from "@ocw/contracts";
import type { FastifyError } from "fastify";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type { ModelGateway, ResolvedTranscription, TranscriptionOutcome } from "../model-gateway";
import { TranscriptionError } from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";
import { dictationChoice, dictationError, loadDictationSettingsRow } from "./settings";
import { recordDictationUsage } from "./usage";

/**
 * 07.13.1.1.5 (D-04, D-05): `POST /me/dictation`, raw audio in, text out. Its own encapsulated scope: every parser is
 * removed and one `*` parser keeps the bytes as a buffer (≤ `DICTATION_MAX_BYTES`), so the audio is never parsed as
 * anything else; a scope error handler turns Fastify's body-too-large into the contract's `dictation_too_large` and hands
 * everything else to the global handler. The audio lives in this request's memory only: never stored, logged, put in
 * Garage or audited; the transcript goes back to the caller and nowhere else.
 */

const ENGINE_ERROR = {
  not_configured: "dictation_not_configured",
  engine_down: "dictation_engine_down",
  engine_refused: "dictation_engine_refused",
  no_speech: "dictation_no_speech",
  too_long: "dictation_too_long",
} as const;

export function registerTranscribeRoute(
  app: App,
  core: Core,
  deps: { gateway: ModelGateway; perms: PermissionService },
): void {
  const { gateway, perms } = deps;

  app.register(async (raw) => {
    const scope = raw as unknown as App;
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      "*",
      { parseAs: "buffer", bodyLimit: DICTATION_MAX_BYTES },
      (_req, body, done) => done(null, body),
    );
    scope.setErrorHandler(async (err: FastifyError, _req, reply) => {
      const status = err instanceof HttpError ? err.statusCode : err.statusCode;
      if (!(err instanceof HttpError) && status === 413) {
        const e = dictationError("dictation_too_large");
        return reply.status(e.statusCode).send({ error: { code: e.code, message: e.message } });
      }
      // Everything else exactly as the global handler answers it (HttpError shape, validation, authz denial audit).
      throw err;
    });

    scope.post(
      "/me/dictation",
      {
        bodyLimit: DICTATION_MAX_BYTES,
        config: { authz: "user" },
        onRequest: core.identity.requireUser,
        schema: {
          tags: ["dictation"],
          querystring: DictationTranscribeQuery,
          response: { 200: DictationResult },
        },
      },
      async (req): Promise<DictationResult> => {
        const auth = authOf(req);
        const { durationMs } = req.query;
        const resolved = await core.db.withTenant(tenant(req), async (tx): Promise<ResolvedTranscription> => {
          await perms.assertCan(req, tx, "dictation.use", orgResource());
          const row = await loadDictationSettingsRow(tx);
          const choice = dictationChoice(row, core.env, await gateway.transcriptionModelsKeys(tx));
          if (!choice) throw dictationError("dictation_not_configured");
          try {
            return await gateway.resolveTranscription(tx, choice);
          } catch (err) {
            if (err instanceof TranscriptionError) throw dictationError(ENGINE_ERROR[err.code]);
            throw err;
          }
        });
        const audio = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array();

        // Outside any transaction: the engine may take a while.
        let outcome: TranscriptionOutcome | null = null;
        let failure: TranscriptionError | null = null;
        try {
          outcome = await gateway.transcribe(resolved, { audio, language: "es", prompt: null });
        } catch (err) {
          if (!(err instanceof TranscriptionError)) throw err;
          failure = err;
        }

        // Under-declaring never lowers the count: the larger of the recorder's and the engine's measure.
        const engineMs = outcome?.durationSeconds != null ? Math.round(outcome.durationSeconds * 1000) : 0;
        const audioMs = Math.max(durationMs, engineMs);
        const result = failure ? failure.code : "ok";
        await core.db.withTenant(tenant(req), async (tx) => {
          // The engine processed the audio (a transcript or silence): it counts toward the cap and the bill.
          if (outcome || failure?.code === "no_speech") {
            await recordDictationUsage(tx, {
              userId: auth.userId,
              engine: resolved.engine,
              model: resolved.modelId,
              audioMs,
              metered: resolved.metered,
            });
          }
          // Never the text, the prompt or the audio.
          await core.audit.record(tx, {
            action: "dictation.transcribed",
            resourceType: "dictation",
            resourceId: auth.userId,
            sessionId: auth.sessionId,
            result: failure ? "error" : "success",
            metadata: {
              engine: resolved.engine,
              model: resolved.modelId,
              seconds: Math.ceil(audioMs / 1000),
              result,
            },
          });
        });
        if (failure || !outcome) throw dictationError(ENGINE_ERROR[failure?.code ?? "engine_down"]);
        return { text: outcome.text, language: outcome.language ?? "es", durationMs: audioMs };
      },
    );
  });
}
