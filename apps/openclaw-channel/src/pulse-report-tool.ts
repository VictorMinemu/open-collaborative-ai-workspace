import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import {
  AgentChannelPulseReport,
  type AgentChannelPulseReportResponse,
  PULSE_REPORT_LIMITS as LIMITS,
  PULSE_REPORT_SENTENCES,
  PULSE_REPORT_TOOL_DESCRIPTION,
  type PulseReportRefusal,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { PULSE_REPORT_TOOL } from "./turn-scoped-tools.js";

/**
 * `ocw_pulse_report` (ADR-0198): the one answer of a wake of Pulse. The agent says what it would tell the person, or
 * nothing, and what it keeps in mind; the API decides whether the message is sent. A thin, credential-free caller like
 * `ocw_watch_report`: it posts only the turn's ids and the report, never a person or a chat. A text over the limit is
 * refused and not cut, because a person may say yes to exactly what they read. A report the API took marks the turn
 * (`ActiveTurn.task.reported`), which then ends in silence. Logs carry ids and codes only.
 */

export type PulseReportToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;
type Deps = {
  guard: ToolGuard;
  client: () => AgentChannelClient | null;
  logger?: { info?: (m: string) => void; warn?: (m: string) => void };
};
export type PulseReportToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string };
};

const answer = (text: string, code?: string): PulseReportToolResult => ({
  content: [{ type: "text", text }],
  details: code ? { ok: false, code } : { ok: true },
});

export const PULSE_REPORT_TOOL_SENTENCES = {
  taken: "Report received. End your turn without writing anything else.",
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This wake is no longer active. End your turn.",
  unreachable: "The workspace didn't take the report. Call it once more with the same report.",
  bad_params: `Check the report: message up to ${LIMITS.messageMax} characters with at least one key in about; draft up to ${LIMITS.draftMax} and only with a message; up to ${LIMITS.mattersMax} matters, a new one with what, an open one with its id, and lookAgainAt as a date and time with its offset.`,
} as const;

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
/** Models send "" or null for "nothing"; `lookAgainAt: null` does mean something. */
const filled = (v: unknown, keep: readonly string[] = []) =>
  Object.fromEntries(
    Object.entries(record(v)).filter(
      ([k, x]) => x !== "" && x !== undefined && (x !== null || keep.includes(k)),
    ),
  );

/** The report's body, or null when it does not have its shape. The API validates it again. */
export function pulseReportOf(
  t: { eventId: string; agentId: string },
  params: unknown,
): AgentChannelPulseReport | null {
  const { about, matters, gaps, ...rest } = filled(params);
  const body = AgentChannelPulseReport.safeParse({
    ...rest,
    gaps: Array.isArray(gaps) ? gaps.filter((g) => g !== "" && g !== null) : (gaps ?? []),
    about: Array.isArray(about) ? about.map((a) => filled(a)) : (about ?? []),
    matters: Array.isArray(matters) ? matters.map((m) => filled(m, ["lookAgainAt"])) : (matters ?? []),
    eventId: t.eventId,
    agentId: t.agentId,
  });
  return body.success ? body.data : null;
}

export function renderPulseReport(r: AgentChannelPulseReportResponse): PulseReportToolResult {
  if (r.ok) return answer(PULSE_REPORT_TOOL_SENTENCES.taken);
  const known = Object.hasOwn(PULSE_REPORT_SENTENCES, r.code)
    ? PULSE_REPORT_SENTENCES[r.code as PulseReportRefusal]
    : undefined;
  return answer(known ?? approvalLabel(r.sentence, 300) ?? PULSE_REPORT_SENTENCES.not_in_turn, r.code);
}

const text = (maxLength: number, description: string) => ({ type: "string", maxLength, description });
export const PULSE_REPORT_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    message: text(LIMITS.messageMax, "What the person reads. Leave it out when there is no reason to write."),
    draft: text(
      LIMITS.draftMax,
      "A text ready to send for them, whole: who it goes to with the exact address, the subject and the account it leaves from on its first lines, then the words as they would go out. Only with a message.",
    ),
    gaps: {
      type: "array",
      maxItems: LIMITS.gapsMax,
      description:
        "Each piece of the draft that this person still has to say or decide, as it stands there. With one, their yes does not send it.",
      items: text(LIMITS.gapMax, "The gap, with its square brackets."),
    },
    about: {
      type: "array",
      maxItems: LIMITS.aboutMax,
      description: "What the message is about. Needed with a message.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          key: text(
            LIMITS.keyMax,
            "The item's key exactly as given, or your own short key, always the same.",
          ),
          state: text(
            LIMITS.stateMax,
            "How it is now, for something that is not an item and changes over time.",
          ),
        },
        required: ["key"],
      },
    },
    matters: {
      type: "array",
      maxItems: LIMITS.mattersMax,
      description: "What you want to keep in mind for this person, and changes to what you already do.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", description: "Of an open matter you change. Leave it out for a new one." },
          what: text(LIMITS.whatMax, "What it is, in one line."),
          why: text(LIMITS.whyMax, "Why it matters to them."),
          lookAgainAt: {
            type: ["string", "null"],
            description:
              "When to think about it again, like 2027-01-04T10:00:00+01:00. null = no time of its own.",
          },
          done: { type: "boolean", description: "true closes it." },
        },
      },
    },
    unwanted: {
      type: "boolean",
      description:
        "Only in your first message: true, with no message, when the profile they confirmed says that they never want you to write first. Pulse then stays off.",
    },
  },
} as const;

export function createPulseReportTool(deps: Deps, ctx: PulseReportToolContext): OpenClawAgentTool {
  const name = PULSE_REPORT_TOOL;
  return {
    name,
    label: "Report what matters now",
    description: PULSE_REPORT_TOOL_DESCRIPTION,
    parameters: PULSE_REPORT_PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return answer(PULSE_REPORT_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return answer(PULSE_REPORT_SENTENCES.not_in_turn, "not_in_turn");
      const body = pulseReportOf(t, params);
      if (!body) return answer(PULSE_REPORT_TOOL_SENTENCES.bad_params, "bad_params");
      const client = deps.client();
      if (!client) return answer(PULSE_REPORT_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.pulseReport(body, signal);
        // Already reported = an earlier call got through and only its answer was lost.
        if (r.ok || r.code === "already_reported") t.task.reported = true;
        if (r.ok) deps.logger?.info?.(`${name}: ${t.eventId} taken`);
        else deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return renderPulseReport(r);
      } catch (error) {
        if (error instanceof AgentChannelHttpError && error.status === 404 && error.code === "unknown_turn") {
          deps.logger?.warn?.(`${name}: ${t.eventId} refused (unknown_turn)`);
          return answer(PULSE_REPORT_TOOL_SENTENCES.unknown_turn, "unknown_turn");
        }
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (unreachable)`);
        return answer(PULSE_REPORT_TOOL_SENTENCES.unreachable, "unreachable");
      }
    },
  };
}

/** Registered for every bot; only a wake of Pulse offers it, and the API decides each call. */
export function registerPulseReportTool(api: OpenClawPluginApi, deps: Deps): void {
  api.registerTool((ctx: PulseReportToolContext) => createPulseReportTool(deps, ctx), {
    name: PULSE_REPORT_TOOL,
  });
}
