import {
  DICTATION_MAX_BYTES,
  DICTATION_MAX_MS,
  DictationResult,
  DictationTranscribeQuery,
} from "@ocw/contracts";
import type { FastifyError, FastifyRequest } from "fastify";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type {
  ModelGateway,
  ResolvedTranscription,
  TranscriptionChoice,
  TranscriptionOutcome,
} from "../model-gateway";
import { TranscriptionError } from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";
import { audioEssence, matchesAudio } from "./audio";
import { loadDictationLanguage } from "./preferences";
import { buildDictationPrompt, dictationTerms } from "./prompt";
import { dictationChoice, dictationError, loadDictationSettingsRow } from "./settings";
import { msUsedToday, recordDictationUsage } from "./usage";

/**
 * 07.13.1.1.5 (D-04, D-05): `POST /me/dictation?durationMs=<int>`, raw audio in, text out. Its own encapsulated scope:
 * every parser is removed and one `*` parser keeps the bytes as a buffer (≤ `DICTATION_MAX_BYTES`), so the audio is
 * never parsed as anything else; a scope error handler turns Fastify's body-too-large into `dictation_too_large` and
 * hands everything else to the global handler (HttpError shape, validation, the authz denial audit).
 *
 * Order (refusals that cost nothing come first, PD-05's rule in work-session/file-transfer-routes.ts), all in
 * `onRequest`, before a byte of the body is read: the session (`requireUser`: bots and devices never reach this); the
 * per-member rate limit; the declared duration (≤ 5 minutes); the content type (one of the five); the declared
 * `content-length` (≤ 10 MB); then in one tenant transaction `dictation.use`, the organization's engine and the
 * member's daily cap. Then the handler: the magic bytes against the declared type, the member's language and the
 * spelling prompt, one engine call outside any transaction, and in a second transaction the usage row and the
 * `dictation.transcribed` audit (engine, model, seconds, result; never the text, the prompt or the audio).
 *
 * The audio lives in this request's memory only: never stored, logged, put in Garage or audited.
 */

const ENGINE_ERROR = {
  not_configured: "dictation_not_configured",
  engine_down: "dictation_engine_down",
  engine_refused: "dictation_engine_refused",
  no_speech: "dictation_no_speech",
  too_long: "dictation_too_long",
} as const;

/** What `onRequest` decided, for the handler of the same request. */
const decided = new WeakMap<FastifyRequest, { choice: TranscriptionChoice; defaultLanguage: string }>();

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
      if (!(err instanceof HttpError) && err.statusCode === 413) {
        const e = dictationError("dictation_too_large");
        return reply.status(e.statusCode).send({ error: { code: e.code, message: e.message } });
      }
      // Everything else exactly as the global handler answers it.
      throw err;
    });

    const perMember = scope.rateLimit({
      max: core.env.OCW_DICTATION_RATE_LIMIT_PER_MINUTE,
      timeWindow: "1 minute",
      keyGenerator: (req: FastifyRequest) => `dictation:${req.auth?.userId ?? req.ip}`,
      errorResponseBuilder: () => dictationError("dictation_rate_limited"),
    });

    /** Every refusal that needs no body, before Fastify reads one. */
    async function beforeBody(req: FastifyRequest): Promise<void> {
      const query = DictationTranscribeQuery.safeParse(req.query);
      if (!query.success) throw new HttpError(400, "validation_error", "Request validation failed");
      if (query.data.durationMs > DICTATION_MAX_MS) throw dictationError("dictation_too_long");
      if (!audioEssence(req.headers["content-type"])) throw dictationError("dictation_unsupported_audio");
      const declared = Number(req.headers["content-length"] ?? 0);
      if (Number.isFinite(declared) && declared > DICTATION_MAX_BYTES)
        throw dictationError("dictation_too_large");
      const auth = authOf(req);
      const verdict = await core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "dictation.use", orgResource());
        const row = await loadDictationSettingsRow(tx);
        const choice = dictationChoice(row, core.env, await gateway.transcriptionModelsKeys(tx));
        if (!row || !choice) throw dictationError("dictation_not_configured");
        // The cap refuses once today's usage has reached it; the one clip that crosses it was kept.
        if ((await msUsedToday(tx, auth.userId)) >= row.dailyMinutesCap * 60_000)
          throw dictationError("dictation_cap");
        return { choice, defaultLanguage: row.defaultLanguage };
      });
      decided.set(req, verdict);
    }

    scope.post(
      "/me/dictation",
      {
        bodyLimit: DICTATION_MAX_BYTES,
        config: { authz: "user" },
        onRequest: [core.identity.requireUser, perMember, beforeBody],
        schema: {
          tags: ["dictation"],
          querystring: DictationTranscribeQuery,
          response: { 200: DictationResult },
        },
      },
      async (req): Promise<DictationResult> => {
        const auth = authOf(req);
        const verdict = decided.get(req);
        if (!verdict) throw new Error("dictation: onRequest did not decide this request");
        const { durationMs } = req.query;
        const essence = audioEssence(req.headers["content-type"]);
        const audio = Buffer.isBuffer(req.body) ? new Uint8Array(req.body) : new Uint8Array();
        if (!essence || !(await matchesAudio(essence, audio)))
          throw dictationError("dictation_unsupported_audio");

        const { resolved, language, prompt } = await core.db.withTenant(tenant(req), async (tx) => {
          let resolved: ResolvedTranscription;
          try {
            resolved = await gateway.resolveTranscription(tx, verdict.choice);
          } catch (err) {
            if (err instanceof TranscriptionError) throw dictationError(ENGINE_ERROR[err.code]);
            throw err;
          }
          const chosen = (await loadDictationLanguage(tx, auth.userId)) ?? verdict.defaultLanguage;
          const language = chosen === "auto" ? null : chosen;
          const terms = await dictationTerms(tx, core, {
            organizationId: auth.organizationId,
            userId: auth.userId,
          });
          return { resolved, language, prompt: buildDictationPrompt({ language, terms }) };
        });

        // Outside any transaction: the engine may take a while.
        let outcome: TranscriptionOutcome | null = null;
        let failure: TranscriptionError | null = null;
        try {
          outcome = await gateway.transcribe(resolved, { audio, language, prompt });
        } catch (err) {
          if (!(err instanceof TranscriptionError)) throw err;
          failure = err;
        }

        // Under-declaring never lowers the count: the larger of the recorder's and the engine's measure.
        const engineMs = outcome?.durationSeconds != null ? Math.round(outcome.durationSeconds * 1000) : 0;
        const audioMs = Math.max(durationMs, engineMs);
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
              result: failure ? failure.code : "ok",
            },
          });
        });
        if (failure || !outcome) throw dictationError(ENGINE_ERROR[failure?.code ?? "engine_down"]);
        return {
          text: outcome.text,
          // The engine's own (detected) language, else the one it was told; null when neither is known.
          language: outcome.language ?? language,
          durationMs: audioMs,
        };
      },
    );
  });
}
