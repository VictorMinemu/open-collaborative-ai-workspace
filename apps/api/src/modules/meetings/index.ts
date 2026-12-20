import {
  GenerateMinutes,
  MeetingAccounts,
  MeetingRecordingPage,
  MeetingReview,
  RecordingChoice,
} from "@ocw/contracts";
import { type ApiModule, type App, authOf } from "../../core";
import { aiSendLimit } from "../ai-chat";
import { meetingSource } from "../connectors";
import type { MeasuredTranscription } from "../dictation";
import { registerAudioRoutes } from "./audio-routes";
import { registerCalendarRoutes } from "./calendar-routes";
import { registerDraftRoutes } from "./draft-routes";
import type { MeetingInference } from "./inference";
import { generateMinutes } from "./minutes";
import { registerMeetingJobs } from "./scheduler";

export function createMeetingsModule(
  ctx: MeetingInference & { dictation: MeasuredTranscription },
): ApiModule {
  const { core, perms } = ctx;
  return {
    name: "meetings",
    register(app: App) {
      app.addHook("onRequest", async (_req, reply) => {
        reply.headers({
          "cache-control": "private, no-store, max-age=0",
          "x-accel-buffering": "no",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        });
      });
      registerMeetingJobs(ctx);
      registerAudioRoutes(app, ctx);
      registerDraftRoutes(app, ctx);
      registerCalendarRoutes(app, ctx);
      const read = {
        config: { authz: "user" as const },
        onRequest: [core.identity.requireUser, perms.requirePermission("connector.connect")],
        bodyLimit: 8192,
      };
      const tags = ["meetings"];
      app.post(
        "/me/meetings/minutes",
        {
          config: { authz: "user" },
          onRequest: [core.identity.requireUser, perms.requirePermission("ai_chat.use")],
          preHandler: aiSendLimit(app, core),
          bodyLimit: 384 * 1024,
          schema: { tags, body: GenerateMinutes, response: { 200: MeetingReview } },
        },
        async (req, reply) => {
          const controller = new AbortController();
          const abort = () => controller.abort();
          reply.raw.once("close", abort);
          try {
            return await generateMinutes(ctx, authOf(req), req.body, controller.signal);
          } finally {
            reply.raw.off("close", abort);
          }
        },
      );
      app.get(
        "/me/meetings/sources",
        { ...read, schema: { tags, response: { 200: MeetingAccounts } } },
        async (req) => {
          return { accounts: await meetingSource(core, authOf(req)).accounts() };
        },
      );
      app.post(
        "/me/meetings/recordings",
        { ...read, schema: { tags, body: RecordingChoice, response: { 200: MeetingRecordingPage } } },
        async (req) => {
          const { cursor, ...binding } = req.body;
          return meetingSource(core, authOf(req)).recordings(binding, cursor);
        },
      );
    },
  };
}
export { meetingLinkCurrent, prepareMeetingAlert } from "./reminders";
