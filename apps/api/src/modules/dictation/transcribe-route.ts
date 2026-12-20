import {
  DICTATION_MAX_BYTES,
  DICTATION_MAX_MS,
  DictationResult,
  DictationTranscribeQuery,
  dictationMaxBytes,
} from "@ocw/contracts";
import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type { ModelGateway, TranscriptionChoice } from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";
import { audioEssence, matchesAudio, measuredAudioMs } from "./audio";
import type { MeasuredTranscription } from "./measured";
import { dictationChoice, dictationError, loadDictationSettingsRow } from "./settings";
import type { DictationSlots } from "./slots";
import { msUsedToday } from "./usage";
import type { WhisperHealth } from "./whisper-health";

/**
 * 07.13.1.1.5 (D-04, D-05): `POST /me/dictation?durationMs=<int>`, raw audio in, text out. Its own encapsulated scope:
 * every parser is removed and one `*` parser keeps the bytes as a buffer, cut at the type's cap (`dictationMaxBytes`:
 * 5 minutes at the type's ceiling bitrate, ≤ 10 MB) while it streams, so the audio is never parsed as anything else;
 * a scope error handler turns Fastify's body-too-large into `dictation_too_large` and hands everything else to the
 * global handler (HttpError shape, validation, the authz denial audit).
 *
 * Order (refusals that cost nothing come first, PD-05's rule in work-session/file-transfer-routes.ts), all in
 * `onRequest`, before a byte of the body is read: the session (`requireUser`: bots and devices never reach this); the
 * per-member rate limit; the declared duration (≤ 5 minutes); the content type (one of the five); the declared
 * `content-length` (≤ the type's cap); then in one tenant transaction `dictation.use`, the organization's engine and
 * the member's daily cap. Then the handler: the magic bytes against the declared type, the server's own measure of the
 * clip (review CR-01: WAV from its header, the rest from its bytes at the type's ceiling; over 5 minutes is refused),
 * the member's language and the spelling prompt, one engine call outside any transaction, and in a second transaction
 * the usage row and the `dictation.transcribed` audit (engine, model, seconds, result; never the text, the prompt or
 * the audio). What counts is the largest of the client's, the server's and the engine's measure, never the client's
 * alone.
 *
 * The audio lives in this request's memory only: never stored, logged, put in Garage or audited.
 */

/** The server's measure may round past the recorder's 5-minute stop by this much. */
const MEASURE_SLACK_MS = 1_000;

/**
 * The body as one buffer, refused with `dictation_too_large` the moment it passes `limit` (the rest is never read).
 * A client that goes away mid-upload rejects it.
 */
export function readBounded(stream: NodeJS.ReadableStream, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      stream.removeListener("data", onData);
      if (err) {
        chunks.length = 0;
        reject(err);
      } else resolve(Buffer.concat(chunks, total));
    };
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > limit) return finish(dictationError("dictation_too_large"));
      chunks.push(buf);
    };
    stream.on("data", onData);
    stream.once("end", () => finish(null));
    stream.once("error", (err: Error) => finish(err));
    stream.once("close", () => finish(new HttpError(400, "dictation_aborted", "The upload did not finish")));
  });
}

/** What `onRequest` decided, for the handler of the same request. */
const decided = new WeakMap<FastifyRequest, { choice: TranscriptionChoice; defaultLanguage: string }>();

export function dictationLimit(scope: App, core: Core) {
  return scope.rateLimit({
    max: core.env.OCW_DICTATION_RATE_LIMIT_PER_MINUTE,
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `dictation:${req.auth?.userId ?? req.ip}`,
    errorResponseBuilder: () => dictationError("dictation_rate_limited"),
  });
}

export function registerTranscribeRoute(
  app: App,
  core: Core,
  deps: {
    gateway: ModelGateway;
    perms: PermissionService;
    slots: DictationSlots;
    health: WhisperHealth;
    service: MeasuredTranscription;
  },
): void {
  const { gateway, perms, slots, health } = deps;

  app.register(async (raw) => {
    const scope = raw as unknown as App;
    scope.removeAllContentTypeParsers();
    // Review CR-01 / WR-02: the body is read up to its type's cap and cut as soon as it passes it, with or without a
    // content-length, so no request ever holds more than that in memory.
    scope.addContentTypeParser("*", (req, payload, done) => {
      const essence = audioEssence(req.headers["content-type"]);
      readBounded(payload, essence ? dictationMaxBytes(essence) : 0).then(
        (body) => done(null, body),
        (err: Error) => done(err),
      );
    });
    scope.setErrorHandler(async (err: FastifyError, _req, reply) => {
      if (!(err instanceof HttpError) && err.statusCode === 413) {
        const e = dictationError("dictation_too_large");
        return reply.status(e.statusCode).send({ error: { code: e.code, message: e.message } });
      }
      // Everything else exactly as the global handler answers it.
      throw err;
    });

    const perMember = dictationLimit(scope, core);

    /** Every refusal that needs no body, before Fastify reads one. */
    async function beforeBody(req: FastifyRequest, reply: FastifyReply): Promise<void> {
      const query = DictationTranscribeQuery.safeParse(req.query);
      if (!query.success) throw new HttpError(400, "validation_error", "Request validation failed");
      if (query.data.durationMs > DICTATION_MAX_MS) throw dictationError("dictation_too_long");
      const essence = audioEssence(req.headers["content-type"]);
      if (!essence) throw dictationError("dictation_unsupported_audio");
      const declared = Number(req.headers["content-length"] ?? 0);
      if (Number.isFinite(declared) && declared > dictationMaxBytes(essence))
        throw dictationError("dictation_too_large");
      const auth = authOf(req);
      // Review WR-01, WR-02: one dictation per member (held from before the cap is read until the usage row is
      // written, so a burst cannot overrun the cap) and a bounded number per instance. Given back when the response
      // closes, whatever the outcome.
      const slot = await slots.acquire(auth.userId);
      if (slot === "server_busy") throw dictationError("dictation_busy");
      if (slot === "member_busy") throw dictationError("dictation_in_progress");
      reply.raw.once("close", () => void slot.release());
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
      // Review IN-05: a self-hosted engine that does not answer its probe is refused before the audio is uploaded.
      if (verdict.choice.engine === "self_hosted" && !(await health.reachable()))
        throw dictationError("dictation_engine_down");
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
        // A view of the request's buffer, not a copy (review WR-02).
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const audio = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
        if (!essence || !(await matchesAudio(essence, audio)))
          throw dictationError("dictation_unsupported_audio");
        // Review CR-01: the server's own measure, before any engine call; the client's `durationMs` only ever adds.
        const measuredMs = measuredAudioMs(essence, audio);
        if (measuredMs === null) throw dictationError("dictation_unsupported_audio");
        if (measuredMs > DICTATION_MAX_MS + MEASURE_SLACK_MS) throw dictationError("dictation_too_long");

        return deps.service.microphone(auth, { audio, durationMs, measuredMs, ...verdict });
      },
    );
  });
}
