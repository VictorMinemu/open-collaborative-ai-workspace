import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import {
  AgentChannelWatchReport,
  type AgentChannelWatchReportResponse,
  WATCH_REPORT_LIMITS,
  WATCH_REPORT_SENTENCES,
  WATCH_REPORT_TOOL_DESCRIPTION,
  type WatchReportRefusal,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { WATCH_REPORT_TOOL } from "./turn-scoped-tools.js";

/**
 * `ocw_watch_report` (ADR-0157): the one answer of a watch's run. The agent says what it found and why it matters; the
 * API decides what reaches the person (what they already know, the daily cap, quiet hours, the summary) and answers with
 * counts. A thin, credential-free caller like `ocw_notice`: it posts only the turn's ids and the report, never a person,
 * a chat or an automation. A long text is cut instead of refused, so a check is not lost over a character count. A
 * report the API took marks the turn (`ActiveTurn.task.reported`): the bridge then lets it end in silence. Logs carry
 * ids, counts and codes only.
 */

export type WatchReportToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;
type Deps = {
  guard: ToolGuard;
  client: () => AgentChannelClient | null;
  logger?: { info?: (m: string) => void; warn?: (m: string) => void };
};
export type WatchReportToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string };
};

const answer = (text: string, code?: string): WatchReportToolResult => ({
  content: [{ type: "text", text }],
  details: code ? { ok: false, code } : { ok: true },
});

export const WATCH_REPORT_TOOL_SENTENCES = {
  taken: (r: { told: number; held: number; known: number }) =>
    `Report received: ${r.told} told now, ${r.held} waiting, ${r.known} already known. End your turn without writing anything else.`,
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This check is no longer active. End your turn.",
  unreachable: "The workspace didn't take the report. Call it once more with the same report.",
  bad_params: `Check the report: at most ${WATCH_REPORT_LIMITS.itemsMax} items, most important first, each with key, title, reason and urgent. Services you could not read go in unavailable, each with service and fix.`,
} as const;

const cut = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max).trim() : v);
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** The report's body, or null when it does not have its shape. The API validates it again. */
export function watchReportOf(
  t: { eventId: string; agentId: string },
  params: unknown,
): AgentChannelWatchReport | null {
  const { items, summary, unavailable, ...extra } = record(params);
  if (Object.keys(extra).length > 0) return null;
  const overview = cut(summary, WATCH_REPORT_LIMITS.summaryMax);
  const body = AgentChannelWatchReport.safeParse({
    eventId: t.eventId,
    agentId: t.agentId,
    // Models send "" for "nothing".
    items: Array.isArray(items)
      ? items.map((i) => {
          const { status, ...rest } = record(i);
          const now = cut(status, WATCH_REPORT_LIMITS.statusMax);
          return {
            ...rest,
            ...(now === undefined || now === null || now === "" ? {} : { status: now }),
            title: cut(rest.title, WATCH_REPORT_LIMITS.titleMax),
            reason: cut(rest.reason, WATCH_REPORT_LIMITS.reasonMax),
          };
        })
      : items,
    ...(overview === undefined || overview === null || overview === "" ? {} : { summary: overview }),
    unavailable: Array.isArray(unavailable)
      ? unavailable.map((s) => ({
          ...record(s),
          service: cut(record(s).service, WATCH_REPORT_LIMITS.serviceMax),
          fix: cut(record(s).fix, WATCH_REPORT_LIMITS.reasonMax),
        }))
      : (unavailable ?? []),
  });
  return body.success ? body.data : null;
}

/** What the model reads for the API's answer: the counts, or the refusal's fixed sentence. */
export function renderWatchReport(r: AgentChannelWatchReportResponse): WatchReportToolResult {
  if (r.ok) return answer(WATCH_REPORT_TOOL_SENTENCES.taken(r));
  const known = Object.hasOwn(WATCH_REPORT_SENTENCES, r.code)
    ? WATCH_REPORT_SENTENCES[r.code as WatchReportRefusal]
    : undefined;
  return answer(known ?? approvalLabel(r.sentence, 300) ?? WATCH_REPORT_SENTENCES.not_in_turn, r.code);
}

const text = (maxLength: number, description: string) => ({
  type: "string",
  minLength: 1,
  maxLength,
  description,
});
const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    items: {
      type: "array",
      maxItems: WATCH_REPORT_LIMITS.itemsMax,
      description: "What matters to the person, most important first. Empty when nothing does.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          key: text(
            WATCH_REPORT_LIMITS.keyMax,
            "The item's own id at its source (message id, order number), the same every time you see it.",
          ),
          status: {
            type: "string",
            maxLength: WATCH_REPORT_LIMITS.statusMax,
            description:
              "Only for what changes over time (an order, a task, an invoice): how it is now, in the source's own words without counting days, like “Cancelled”, or “Late” once its date has passed. Leave it out for a message.",
          },
          title: text(WATCH_REPORT_LIMITS.titleMax, "What it is, like “Invoice 1042 from Acme”."),
          reason: text(
            WATCH_REPORT_LIMITS.reasonMax,
            "Why it matters to them, like “Due tomorrow and unpaid”.",
          ),
          urgent: { type: "boolean", description: "true only when it should interrupt them now." },
        },
        required: ["key", "title", "reason", "urgent"],
      },
    },
    summary: {
      type: "string",
      maxLength: WATCH_REPORT_LIMITS.summaryMax,
      description: "Only on the day's summary: a short overview above the list.",
    },
    unavailable: {
      type: "array",
      maxItems: WATCH_REPORT_LIMITS.servicesMax,
      description: "Services the order needs and you could not read.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          service: text(WATCH_REPORT_LIMITS.serviceMax, "Its name, always written the same way."),
          fix: text(WATCH_REPORT_LIMITS.reasonMax, "What is wrong and how the person fixes it."),
        },
        required: ["service", "fix"],
      },
    },
  },
  required: ["items"],
} as const;

export function createWatchReportTool(deps: Deps, ctx: WatchReportToolContext): OpenClawAgentTool {
  const name = WATCH_REPORT_TOOL;
  return {
    name,
    label: "Report what a watch found",
    description: WATCH_REPORT_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return answer(WATCH_REPORT_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return answer(WATCH_REPORT_SENTENCES.not_in_turn, "not_in_turn");
      const body = watchReportOf(t, params);
      if (!body) return answer(WATCH_REPORT_TOOL_SENTENCES.bad_params, "bad_params");
      const client = deps.client();
      if (!client) return answer(WATCH_REPORT_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.watchReport(body, signal);
        // Already reported = an earlier call got through and only its answer was lost.
        if (r.ok || r.code === "already_reported") t.task.reported = true;
        if (r.ok)
          deps.logger?.info?.(
            `${name}: ${t.eventId} taken (${r.told} told, ${r.held} held, ${r.known} known)`,
          );
        else deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return renderWatchReport(r);
      } catch (error) {
        if (error instanceof AgentChannelHttpError && error.status === 404 && error.code === "unknown_turn") {
          deps.logger?.warn?.(`${name}: ${t.eventId} refused (unknown_turn)`);
          return answer(WATCH_REPORT_TOOL_SENTENCES.unknown_turn, "unknown_turn");
        }
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (unreachable)`);
        return answer(WATCH_REPORT_TOOL_SENTENCES.unreachable, "unreachable");
      }
    },
  };
}

/** Registered for every bot; only a watch's run offers it, and the API decides each call. */
export function registerWatchReportTool(api: OpenClawPluginApi, deps: Deps): void {
  api.registerTool((ctx: WatchReportToolContext) => createWatchReportTool(deps, ctx), {
    name: WATCH_REPORT_TOOL,
  });
}
