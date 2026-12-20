import {
  CalendarEnrollment,
  CalendarMeetingList,
  GenerateBrief,
  IdParams,
  LiveOccurrence,
  MeetingCalendarChoice,
  OccurrenceReference,
  SetCalendarEnrollment,
  SetOccurrence,
} from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, authOf } from "../../core";
import { aiSendLimit } from "../ai-chat";
import { occurrenceDetail, prepareBrief } from "./briefs";
import { calendarPage, setCalendar, setOccurrence } from "./calendar";
import type { MeetingInference } from "./inference";

export function registerCalendarRoutes(app: App, ctx: MeetingInference) {
  const { core, perms } = ctx;
  const tags = ["meetings"];
  const base = "/me/meetings";
  const params = IdParams;
  const signed = {
    config: { authz: "user" as const },
    bodyLimit: 8192,
    onRequest: [core.identity.requireUser],
  };
  const member = {
    ...signed,
    onRequest: [...signed.onRequest, perms.requirePermission("connector.connect")],
  };
  app.post(
    base + "/calendar",
    { ...member, schema: { tags, body: MeetingCalendarChoice, response: { 200: CalendarMeetingList } } },
    async (req, reply) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      reply.raw.once("close", abort);
      try {
        return await calendarPage(core, authOf(req), req.body, controller.signal);
      } finally {
        reply.raw.off("close", abort);
      }
    },
  );
  app.get(
    base + "/occurrences/:id",
    {
      ...member,
      schema: { tags, params, querystring: OccurrenceReference, response: { 200: LiveOccurrence } },
    },
    (req) => occurrenceDetail(ctx, authOf(req), req.params.id, req.query.notice),
  );
  app.post(
    base + "/occurrences/:id/brief",
    {
      ...member,
      onRequest: [...member.onRequest, perms.requirePermission("ai_chat.use")],
      preHandler: aiSendLimit(app, core),
      schema: { tags, params, body: GenerateBrief, response: { 200: LiveOccurrence } },
    },
    async (req, reply) => {
      const control = new AbortController(),
        abort = () => control.abort();
      reply.raw.once("close", abort);
      try {
        return await prepareBrief(ctx, authOf(req), req.params.id, {
          input: req.body,
          signal: control.signal,
        });
      } finally {
        reply.raw.off("close", abort);
      }
    },
  );
  app.patch(
    base + "/occurrences/:id",
    { ...member, schema: { tags, params, body: SetOccurrence, response: { 200: LiveOccurrence } } },
    (req) => setOccurrence(core, authOf(req), req.params.id, req.body),
  );
  app.patch(
    base + "/calendars/:id",
    {
      ...member,
      schema: { tags, params, body: SetCalendarEnrollment, response: { 200: CalendarEnrollment } },
    },
    (req) => setCalendar(core, authOf(req), req.params.id, req.body),
  );
  app.delete(base + "/calendars/:id", { ...signed, schema: { tags, params } }, async (req, reply) => {
    markDecided(req); // RLS restricts disabling this calendar to its owner, even after disconnect.
    await setCalendar(core, authOf(req), req.params.id);
    return reply.status(204).send();
  });
}
