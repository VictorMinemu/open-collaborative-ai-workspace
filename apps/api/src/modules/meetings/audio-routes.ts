import {
  AudioIntake,
  AudioIntakeRequest,
  AudioSegmentAnswer,
  AudioSegmentClaim,
  AudioSegmentOptions,
  dictationMaxBytes,
  IdParams,
  MEETING_AUDIO,
} from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type App, authOf, type Core, tenant } from "../../core";
import { badRequest } from "../../lib/errors";
import { dictationError, dictationLimit, type MeasuredTranscription, readDictationBody } from "../dictation";
import type { PermissionService } from "../organization";
import { audioStatus, checkSegment, claimSegment, discardAudio, openAudio, settleSegment } from "./audio";

const base = "/me/meetings/audio";
const tags = ["meetings"];
const cap = Math.min(dictationMaxBytes("audio/wav"), MEETING_AUDIO.header + 2 * MEETING_AUDIO.partFrames);
type Reservation = Awaited<ReturnType<MeasuredTranscription["reserve"]>>;

export function registerAudioRoutes(
  app: App,
  { core, perms, dictation }: { core: Core; perms: PermissionService; dictation: MeasuredTranscription },
) {
  const auth = [core.identity.requireUser, perms.requirePermission("dictation.use")];
  const member = { config: { authz: "user" as const }, onRequest: auth };
  app.post(
    base,
    {
      ...member,
      bodyLimit: 1024,
      schema: { tags, body: AudioIntakeRequest, response: { 201: AudioIntake } },
    },
    async (req, reply) => {
      const { engine, totalFrames } = req.body;
      const viewer = authOf(req);
      await dictation.check(viewer, engine, totalFrames);
      const row = await core.db.withTenant(tenant(req), (tx) =>
        openAudio(tx, core, viewer, engine, totalFrames),
      );
      return reply.status(201).send(row);
    },
  );
  app.get(
    base + "/:id",
    { ...member, schema: { tags, params: IdParams, response: { 200: AudioIntake } } },
    async (req) => core.db.withTenant(tenant(req), (tx) => audioStatus(tx, authOf(req), req.params.id)),
  );
  app.delete(base + "/:id", { ...member, schema: { tags, params: IdParams } }, async (req, reply) => {
    await core.db.withTenant(tenant(req), (tx) => discardAudio(tx, core, authOf(req), req.params.id));
    return reply.status(204).send();
  });

  // No parser outside this encapsulation accepts audio. The member and engine must be eligible before reading a long body.
  app.register(async (child) => {
    const scope = child as unknown as App;
    const held = new WeakMap<
      FastifyRequest,
      { reservation: Reservation; engine: AudioIntake["engine"]; timer: ReturnType<typeof setTimeout> }
    >();
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_req, payload, done) => {
      readDictationBody(payload, cap).then(
        (body) => done(null, body),
        (err: Error) => done(err),
      );
    });
    const before = async (req: FastifyRequest, reply: FastifyReply) => {
      const params = AudioSegmentClaim.safeParse(req.params);
      const options = AudioSegmentOptions.safeParse(req.query);
      if (!params.success || !options.success) throw badRequest("Invalid recording part.", "meeting_invalid");
      if (req.headers["content-type"]?.toLowerCase() !== "audio/wav")
        throw dictationError("dictation_unsupported_audio");
      const declared = Number(req.headers["content-length"] ?? 0);
      if (declared > cap) throw dictationError("dictation_too_large");
      const viewer = authOf(req);
      const engine = await core.db.withTenant(tenant(req), (tx) =>
        checkSegment(tx, viewer, { ...params.data, ...options.data }),
      );
      const reservation = await dictation.reserve(viewer, engine);
      if (reply.raw.destroyed) {
        await reservation.release();
        throw badRequest("Recording upload interrupted.", "meeting_aborted");
      }
      const timer = setTimeout(() => req.raw.destroy(), 45_000);
      held.set(req, { reservation, engine, timer });
      reply.raw.once("close", () => {
        // After hand-off the handler owns release through settlement, even if the client has left.
        if (held.delete(req)) {
          clearTimeout(timer);
          if (Buffer.isBuffer(req.body)) req.body.fill(0);
          void reservation.release();
        }
      });
    };
    scope.post(
      base + "/:id/segments/:part/:requestKey",
      {
        config: member.config,
        bodyLimit: cap,
        onRequest: [...auth, dictationLimit(scope, core), before],
        schema: {
          tags,
          params: AudioSegmentClaim,
          querystring: AudioSegmentOptions,
          response: { 200: AudioSegmentAnswer },
        },
      },
      async (req, reply) => {
        const active = held.get(req);
        if (!active) throw badRequest("Recording upload interrupted.", "meeting_aborted");
        held.delete(req);
        clearTimeout(active.timer);
        const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        try {
          const viewer = authOf(req);
          const claim = { ...req.params, ...req.query };
          const result = await active.reservation.transcribe({
            audio,
            engine: active.engine,
            claim: async (tx, frames) => {
              if (req.raw.aborted || reply.raw.destroyed)
                throw badRequest("Recording upload interrupted.", "meeting_aborted");
              await claimSegment(tx, viewer, claim, frames);
            },
            settle: (tx, receiptId, success) => settleSegment(tx, viewer, claim, receiptId, success),
          });
          return { requestKey: claim.requestKey, frames: result.frames, part: claim.part, text: result.text };
        } finally {
          audio.fill(0);
          await active.reservation.release();
        }
      },
    );
  });
}
