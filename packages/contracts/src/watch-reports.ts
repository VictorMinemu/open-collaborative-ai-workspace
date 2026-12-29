import { z } from "zod";
import { WATCH_LIMITS } from "./automations";
import type { TurnToolFlags } from "./bot-capabilities";
import { Id, IsoDateTime } from "./common";

// ADR-0157: how a watch's run answers. The model says what it found; the API decides what reaches the person: what they
// already know, the daily cap, quiet hours and what waits for the summary. Checks post nothing themselves.

/** One line of plain text: a mail's subject cannot open a list, a heading or a second item. */
const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .transform((s) => s.replace(/\s+/gu, " "));

export const WatchKind = z.enum(["check", "summary"]);
export type WatchKind = z.infer<typeof WatchKind>;

/** The facts of one watch run (`automationRun.watch`). Absent = an ordinary run. */
export const AutomationRunWatch = z.object({
  kind: WatchKind,
  /** Look at what is new since then (the last run of this kind that worked). */
  since: IsoDateTime,
  /** Alerts left today; 0 = what is found now waits. */
  alertsLeft: z.number().int().nonnegative(),
  /** Whether a summary will collect the minor items. */
  summary: z.boolean(),
});
export type AutomationRunWatch = z.infer<typeof AutomationRunWatch>;

export const WatchItem = z.strictObject({
  /** The item's own id at its source (a message id, an order number), the same every time it is seen. */
  key: z.string().trim().min(1).max(WATCH_LIMITS.keyMax),
  /**
   * How an order, a task or an invoice is now, in its source's own words. It is told again when this changes. Absent for
   * what never changes, like a message.
   */
  status: line(WATCH_LIMITS.statusMax).optional(),
  title: line(WATCH_LIMITS.titleMax),
  /** Why it matters to this person. */
  reason: line(WATCH_LIMITS.reasonMax),
  urgent: z.boolean(),
});
export type WatchItem = z.infer<typeof WatchItem>;

export const WatchService = z.strictObject({
  service: line(WATCH_LIMITS.serviceMax),
  /** What is wrong and how the person fixes it. */
  fix: line(WATCH_LIMITS.reasonMax),
});
export type WatchService = z.infer<typeof WatchService>;

/** `POST /agent-channel/v1/watch-reports` (`ocw_watch_report`): once per run, also when nothing was found. */
export const AgentChannelWatchReport = z.strictObject({
  eventId: Id,
  agentId: Id,
  items: z.array(WatchItem).max(WATCH_LIMITS.itemsMax),
  /** A summary run only: a short overview above the list. */
  summary: z.string().trim().min(1).max(WATCH_LIMITS.summaryMax).optional(),
  /** Sources it was asked to look at and could not read. */
  unavailable: z.array(WatchService).max(WATCH_LIMITS.servicesMax).default([]),
});
export type AgentChannelWatchReport = z.infer<typeof AgentChannelWatchReport>;

export const WatchReportRefusal = z.enum(["not_in_turn", "already_reported", "agent_off"]);
export type WatchReportRefusal = z.infer<typeof WatchReportRefusal>;
export const WATCH_REPORT_SENTENCES: Readonly<Record<WatchReportRefusal, string>> = {
  not_in_turn: "This turn is not a watch, so there is nothing to report here.",
  already_reported: "This check already has its report. End your turn.",
  agent_off: "This agent is turned off.",
};

export const AgentChannelWatchReportResponse = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    /** Items the person was told now, items that wait, and items they already knew. */
    told: z.number().int().nonnegative(),
    held: z.number().int().nonnegative(),
    known: z.number().int().nonnegative(),
  }),
  z.object({ ok: z.literal(false), code: WatchReportRefusal, sentence: z.string().max(300) }),
]);
export type AgentChannelWatchReportResponse = z.infer<typeof AgentChannelWatchReportResponse>;

/** It reaches the person's chat, so it acts; the answer is the platform's own counts. */
export const WATCH_REPORT_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };

export const WATCH_REPORT_TOOL_DESCRIPTION =
  "End a watch's check. Call it once, with an empty list when nothing matters: then the person hears nothing. For each item give its id at the source as key, its status if that changes over time, a short title, why it matters and whether it is urgent. List the services you could not read and how to fix each. The platform removes what they already know.";
