import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelReminderCancel,
  type AgentChannelReminderCancelResponse,
  AgentChannelReminderCreate,
  type AgentChannelReminderCreateResponse,
  AgentChannelReminderList,
  type AgentChannelReminderListResponse,
  AUTOMATION_LIMITS,
  BOARD_DATE_OFFSET_MAX,
  REMINDER_NOTE_MAX,
  REMINDER_TOOL_DESCRIPTIONS,
  REMINDER_TOOL_SENTENCES,
  type ReminderListedSchedule,
  type ReminderListItem,
  type ReminderRefusal,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the names from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import {
  REMINDER_CANCEL_TOOL,
  REMINDER_CREATE_TOOL,
  REMINDER_LIST_TOOL,
  type REMINDER_TOOL_NAMES,
} from "./turn-scoped-tools.js";

/**
 * `ocw_reminder_create`, `ocw_reminder_list`, `ocw_reminder_cancel` (07.24 D-16, D-18, D-19, D-31): a personal bot
 * sets, lists and cancels its owner's reminders and scheduled tasks. Like `ocw_chat_open` (chat-open-tool.ts) they are
 * thin, credential-free callers of the Agent Channel API that never decide (principle 9):
 *   - each resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool (the API offers them only on a personal bot's turns run for its owner),
 *   - create posts (`POST /agent-channel/v1/reminders`) only the turn's event and agent with the model's own fields
 *     (`kind`, `name`, `note`, `prompt`, `when`, `boardId`), exactly as the model wrote them: `when` is a local wall
 *     time (`YYYY-MM-DDTHH:mm`), a cron or a board date, always with an IANA zone (the person's, which the model reads
 *     in its turn context, D-18). The plugin never parses a date, never computes an instant, never defaults a zone and
 *     never chooses between a reminder that is created now and a task that waits for the owner's approval (D-19): the
 *     API decides all of it. The schemas are closed and the contracts' own rules (mirrored) are checked here, so free
 *     text such as "tuesday 9", an offset or a day that does not exist is refused before a request,
 *   - list (`/reminders/list`) posts only the turn's ids; cancel (`/reminders/cancel`) the turn's ids and the
 *     automation id the list gave,
 *   - the route decides everything else: the personal bot, the owner turn, 100 active per person per bot, created or
 *     proposed, taint (D-31: a notice reminder is allowed after outside content, anything that runs later is refused
 *     `tainted`; tool-guard.ts `ROUTE_DECIDES_TAINT`), the tool cap and the ids-only audit,
 *   - the model reads a fixed line naming the id it needs (created, cancelled), the API's own sentence for a proposal
 *     (approve it in Approvals), the list as returned, or the refusal's fixed sentence; never an error body. Logs carry
 *     ids and codes only: never a name, a note, a prompt or a time.
 */

export { REMINDER_CANCEL_TOOL, REMINDER_CREATE_TOOL, REMINDER_LIST_TOOL };

export type ReminderToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type ReminderToolDeps = { guard: ToolGuard; client: () => AgentChannelClient | null; logger?: Logger };

export type ReminderToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: {
    ok: boolean;
    code?: string;
    status?: "created" | "proposed";
    automationId?: string;
    approvalId?: string;
    count?: number;
  };
};

type ToolName = (typeof REMINDER_TOOL_NAMES)[number];
type Verb = "create" | "list" | "cancel";

const answer = (text: string, details: ReminderToolResult["details"]): ReminderToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** A server id shown to the model: id characters only, else a placeholder (the mirror is lenient on answer ids). */
const shownId = (id: string) => (/^[A-Za-z0-9_-]{1,64}$/u.test(id) ? id : "?");

/** The fixed sentences of the outcomes the plugin decides itself (no request, or no usable answer) and of the answers. */
export const REMINDER_LOCAL_SENTENCES = {
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: {
    create:
      "The workspace could not be reached, so the reminder may or may not have been saved. Call ocw_reminder_list " +
      "to check before creating it again.",
    list: "The workspace could not be reached, so I can't list the reminders now.",
    cancel:
      "The workspace could not be reached, so it may not have been cancelled. Call ocw_reminder_list to check.",
  } satisfies Record<Verb, string>,
  unreadable: {
    create:
      "The workspace answered in a form I can't read, so I can't tell whether it was saved. Call ocw_reminder_list " +
      "to check.",
    list: "The workspace answered in a form I can't read, so I can't list the reminders now.",
    cancel:
      "The workspace answered in a form I can't read, so I can't tell whether it was cancelled. Call " +
      "ocw_reminder_list to check.",
  } satisfies Record<Verb, string>,
  extra_keys: {
    create:
      "That tool only takes kind, name, note, prompt, when and boardId. The reminder or task is always for your " +
      "owner, and the workspace decides who runs it and when it needs their approval.",
    list: "That tool takes no parameters: it lists your owner's reminders and scheduled tasks with you.",
    cancel: "That tool only takes the automationId that ocw_reminder_list gives.",
  } satisfies Record<Verb, string>,
  bad_kind:
    "kind must be notice (a reminder your owner gets in their notices) or agent_run (something you do then, after " +
    "they approve it).",
  bad_name: `name must be a short name, 1 to ${AUTOMATION_LIMITS.nameMax} characters.`,
  bad_note: `note is only for a notice reminder: what they should read then, up to ${REMINDER_NOTE_MAX} characters.`,
  bad_prompt:
    `prompt is what you will do then: required for agent_run (1 to ` +
    `${AUTOMATION_LIMITS.instructionsMax.toLocaleString("en-US")} characters) and never sent for a notice.`,
  bad_when:
    'when must be one of {kind: "once", runAt: "YYYY-MM-DDTHH:mm", timeZone}, {kind: "cron", cron: five cron ' +
    'fields, timeZone, endsOn?: "YYYY-MM-DD"} or {kind: "board_date", fieldKey, offsetDays: 0 to ' +
    `${BOARD_DATE_OFFSET_MAX}, time: "HH:MM", timeZone, endsOn?}: a real local date and time in your owner's IANA ` +
    'time zone (like "Europe/Madrid"), never free text, seconds or an offset.',
  bad_board: "boardId is the id of the board of a board_date schedule, and is sent only with one.",
  bad_automation_id: "automationId must be the id of a reminder or task that ocw_reminder_list gives.",
  created: (automationId: string) => `Reminder created for your owner (id ${shownId(automationId)}).`,
  proposed: (approvalId: string) =>
    `Sent to your owner for approval (approval ${shownId(approvalId)}). Nothing runs until they approve it in ` +
    "Approvals.",
  cancelled: "Cancelled. It will not run again.",
  list_empty: "Your owner has no reminders or scheduled tasks with you.",
  list_header:
    "Your owner's reminders and scheduled tasks with you (cancel one with ocw_reminder_cancel and its automationId):",
} as const;

type Params = Record<string, unknown>;
type Built<T> = { body: T } | { error: string; code: string };
type TurnIds = { eventId: string; agentId: string };

const asParams = (params: unknown): Params =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Params) : {};
const extraKeys = (p: Params, keys: ReadonlySet<string>) => Object.keys(p).some((k) => !keys.has(k));
const bad = (error: string, code = "bad_params") => ({ error, code });
/** A model may send `null` for an optional field it does not use: the same as leaving it out (nothing else changes). */
const withoutNulls = (p: Params): Params =>
  Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null));

const CREATE_KEYS: ReadonlySet<string> = new Set(["kind", "name", "note", "prompt", "when", "boardId"]);
const CANCEL_KEYS: ReadonlySet<string> = new Set(["automationId"]);
const NO_KEYS: ReadonlySet<string> = new Set();

/** Which field a create body failed on → its fixed sentence (the first issue; `when` covers the schedule's fields). */
const CREATE_FIELD_SENTENCES: Readonly<Record<string, string>> = {
  kind: REMINDER_LOCAL_SENTENCES.bad_kind,
  name: REMINDER_LOCAL_SENTENCES.bad_name,
  note: REMINDER_LOCAL_SENTENCES.bad_note,
  prompt: REMINDER_LOCAL_SENTENCES.bad_prompt,
  when: REMINDER_LOCAL_SENTENCES.bad_when,
  boardId: REMINDER_LOCAL_SENTENCES.bad_board,
};

/**
 * The create body, or why the params are invalid (the contracts' rules, mirrored; the API re-validates everything).
 * The body is the model's fields as parsed by the mirror (trimmed names and notes), plus the turn's ids: no date, zone or
 * kind is ever derived or defaulted here.
 */
export function reminderCreateOf(t: TurnIds, p: Params): Built<AgentChannelReminderCreate> {
  if (extraKeys(p, CREATE_KEYS)) return bad(REMINDER_LOCAL_SENTENCES.extra_keys.create, "extra_keys");
  const fields = withoutNulls(p);
  const when = fields.when;
  if (when && typeof when === "object" && !Array.isArray(when)) fields.when = withoutNulls(when as Params);
  const parsed = AgentChannelReminderCreate.safeParse({ eventId: t.eventId, agentId: t.agentId, ...fields });
  if (parsed.success) return { body: parsed.data };
  const field = String(parsed.error.issues[0]?.path[0] ?? "when");
  return bad(CREATE_FIELD_SENTENCES[field] ?? REMINDER_LOCAL_SENTENCES.bad_when);
}

export function reminderListOf(t: TurnIds, p: Params): Built<AgentChannelReminderList> {
  if (extraKeys(p, NO_KEYS)) return bad(REMINDER_LOCAL_SENTENCES.extra_keys.list, "extra_keys");
  const parsed = AgentChannelReminderList.safeParse({ eventId: t.eventId, agentId: t.agentId });
  return parsed.success ? { body: parsed.data } : bad(REMINDER_LOCAL_SENTENCES.extra_keys.list);
}

export function reminderCancelOf(t: TurnIds, p: Params): Built<AgentChannelReminderCancel> {
  if (extraKeys(p, CANCEL_KEYS)) return bad(REMINDER_LOCAL_SENTENCES.extra_keys.cancel, "extra_keys");
  const parsed = AgentChannelReminderCancel.safeParse({
    eventId: t.eventId,
    agentId: t.agentId,
    automationId: p.automationId,
  });
  return parsed.success ? { body: parsed.data } : bad(REMINDER_LOCAL_SENTENCES.bad_automation_id);
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(REMINDER_TOOL_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): ReminderToolResult {
  const known =
    code && KNOWN_REFUSALS.has(code) ? REMINDER_TOOL_SENTENCES[code as ReminderRefusal] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? REMINDER_TOOL_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/** Created: a fixed line with the automation id. Proposed: the API's sentence (one line), else a fixed one. */
export function renderReminderCreate(r: AgentChannelReminderCreateResponse): ReminderToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  if (r.status === "created") {
    return answer(REMINDER_LOCAL_SENTENCES.created(r.automationId), {
      ok: true,
      status: "created",
      automationId: r.automationId,
    });
  }
  const said = approvalLabel(r.sentence, 500);
  return answer(said ?? REMINDER_LOCAL_SENTENCES.proposed(r.approvalId), {
    ok: true,
    status: "proposed",
    approvalId: r.approvalId,
  });
}

/** A stored value shown on one line, bounded (it is the owner's or the bot's own text, or the API's). */
const shown = (value: string | undefined, max: number) => approvalLabel(value, max) ?? "?";
const until = (endsOn: string | undefined) => (endsOn ? `, until ${shown(endsOn, 10)}` : "");

/** The schedule as stored: the local wall time or day and the zone, as given (never converted). */
function scheduleText(when: ReminderListedSchedule): string {
  if ("runAt" in when) return `once at ${shown(when.runAt, 16)} ${shown(when.timeZone, 64)}`;
  if ("fieldKey" in when) {
    return (
      `${when.offsetDays} days before each card's ${shown(when.fieldKey, 64)} date, at ${shown(when.time, 5)} ` +
      `${shown(when.timeZone, 64)}${until(when.endsOn)}`
    );
  }
  if ("cron" in when)
    return `cron "${shown(when.cron, 100)}" in ${shown(when.timeZone, 64)}${until(when.endsOn)}`;
  return `a ${shown(when.kind, 64)} schedule`;
}

function itemLine(item: ReminderListItem): string {
  const kind =
    item.kind === "notice" ? "reminder" : item.kind === "agent_run" ? "task" : shown(item.kind, 64);
  const next = item.nextRunAt === null ? "no next run" : `next run ${shown(item.nextRunAt, 40)}`;
  const watch = item.watch
    ? `; watch ${JSON.stringify(item.watch)}, version ${item.version}`
    : item.appReview
      ? `; appReview ${JSON.stringify(item.appReview)}, version ${item.version}`
      : "";
  return (
    `- «${shown(item.name, AUTOMATION_LIMITS.nameMax)}» (${kind}): ${scheduleText(item.when)}; ${next}${watch} ` +
    `[automationId ${shownId(item.automationId)}]`
  );
}

/** The list as returned: one line per item with its schedule as stored and its id, or the empty sentence. */
export function renderReminderList(r: AgentChannelReminderListResponse): ReminderToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  if (r.items.length === 0) return answer(REMINDER_LOCAL_SENTENCES.list_empty, { ok: true, count: 0 });
  return answer([REMINDER_LOCAL_SENTENCES.list_header, ...r.items.map(itemLine)].join("\n"), {
    ok: true,
    count: r.items.length,
  });
}

export function renderReminderCancel(
  r: AgentChannelReminderCancelResponse,
  automationId: string,
): ReminderToolResult {
  if (!r.ok) return renderRefusal(r.code, r.sentence);
  return answer(REMINDER_LOCAL_SENTENCES.cancelled, { ok: true, automationId });
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown, verb: Verb): { result: ReminderToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(REMINDER_LOCAL_SENTENCES.unreadable[verb], "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer?.code) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    // An ended turn; a 404 without the code is an older API without the route (the unreachable sentence below).
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(REMINDER_LOCAL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(REMINDER_LOCAL_SENTENCES.unreachable[verb], "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(REMINDER_LOCAL_SENTENCES.unreachable[verb], "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

/** What the log shows of an answer: its codes and ids, never the model's text. */
function logOf(r: ReminderToolResult): string {
  const d = r.details;
  if (!d.ok) return `refused (${approvalLabel(d.code, 64) ?? "refused"})`;
  if (d.status === "created") return `answered (created ${d.automationId})`;
  if (d.status === "proposed") return `answered (proposed ${d.approvalId})`;
  if (d.count !== undefined) return `answered (${d.count} items)`;
  return `answered (cancelled ${d.automationId})`;
}

const LOCAL_TIME_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$";
const LOCAL_DAY_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2}$";

const CREATE_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: {
      type: "string",
      enum: ["notice", "agent_run"],
      description:
        "notice: a reminder your owner gets in their notices at that time. agent_run: something you do then (it " +
        "waits for their approval first).",
    },
    name: {
      type: "string",
      minLength: 1,
      maxLength: AUTOMATION_LIMITS.nameMax,
      description: "A short name your owner will recognise.",
    },
    note: {
      type: "string",
      maxLength: REMINDER_NOTE_MAX,
      description: "Only for a notice: what they should read when it fires, in plain text.",
    },
    prompt: {
      type: "string",
      minLength: 1,
      maxLength: AUTOMATION_LIMITS.instructionsMax,
      description: "Only for agent_run (required there): what you will do when it runs.",
    },
    when: {
      type: "object",
      additionalProperties: false,
      description:
        "When, in your owner's IANA time zone from your turn context: once (runAt), repeating (cron, optional endsOn) " +
        "or N days before a date field of a board's cards (board_date, with boardId).",
      properties: {
        kind: { type: "string", enum: ["once", "cron", "board_date"], description: "The kind of schedule." },
        runAt: {
          type: "string",
          pattern: LOCAL_TIME_PATTERN,
          description: "once: the local date and time, YYYY-MM-DDTHH:mm (no seconds, no offset).",
        },
        cron: {
          type: "string",
          maxLength: AUTOMATION_LIMITS.cronMax,
          description: 'cron: five cron fields in the time zone, like "0 9 * * 1" for Mondays at 09:00.',
        },
        fieldKey: { type: "string", description: "board_date: the key of the board's date field." },
        offsetDays: {
          type: "integer",
          minimum: 0,
          maximum: BOARD_DATE_OFFSET_MAX,
          description: "board_date: how many days before that date (0 is on the day).",
        },
        time: {
          type: "string",
          pattern: "^[0-9]{2}:[0-9]{2}$",
          description: "board_date: the local time, HH:MM.",
        },
        endsOn: {
          type: "string",
          pattern: LOCAL_DAY_PATTERN,
          description: "cron or board_date, optional: the last local day it runs, YYYY-MM-DD.",
        },
        timeZone: {
          type: "string",
          maxLength: 64,
          description: 'Your owner\'s IANA time zone, like "Europe/Madrid" (never an offset).',
        },
      },
      required: ["kind", "timeZone"],
    },
    boardId: { type: "string", description: "Only with a board_date schedule: the board's id." },
  },
  required: ["kind", "name", "when"],
} as const;

const LIST_PARAMETERS = { type: "object", additionalProperties: false, properties: {} } as const;

const CANCEL_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    automationId: {
      type: "string",
      description: "The automationId of the reminder or task, from ocw_reminder_list.",
    },
  },
  required: ["automationId"],
} as const;

type Spec<T> = {
  name: ToolName;
  verb: Verb;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  build: (t: TurnIds, p: Params) => Built<T>;
  call: (client: AgentChannelClient, body: T, signal?: AbortSignal) => Promise<ReminderToolResult>;
};

const CREATE: Spec<AgentChannelReminderCreate> = {
  name: REMINDER_CREATE_TOOL,
  verb: "create",
  label: "Create a reminder",
  description: REMINDER_TOOL_DESCRIPTIONS.create,
  parameters: CREATE_PARAMETERS,
  build: reminderCreateOf,
  call: async (client, body, signal) => renderReminderCreate(await client.reminderCreate(body, signal)),
};

const LIST: Spec<AgentChannelReminderList> = {
  name: REMINDER_LIST_TOOL,
  verb: "list",
  label: "List reminders",
  description: REMINDER_TOOL_DESCRIPTIONS.list,
  parameters: LIST_PARAMETERS,
  build: reminderListOf,
  call: async (client, body, signal) => renderReminderList(await client.reminderList(body, signal)),
};

const CANCEL: Spec<AgentChannelReminderCancel> = {
  name: REMINDER_CANCEL_TOOL,
  verb: "cancel",
  label: "Cancel a reminder",
  description: REMINDER_TOOL_DESCRIPTIONS.cancel,
  parameters: CANCEL_PARAMETERS,
  build: reminderCancelOf,
  call: async (client, body, signal) =>
    renderReminderCancel(await client.reminderCancel(body, signal), body.automationId),
};

function reminderTool<T>(spec: Spec<T>, deps: ReminderToolDeps, ctx: ReminderToolContext): OpenClawAgentTool {
  const { name } = spec;
  return {
    name,
    label: spec.label,
    description: spec.description,
    parameters: spec.parameters,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(REMINDER_LOCAL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(REMINDER_TOOL_SENTENCES.not_in_turn, "not_in_turn");
      const built = spec.build(t, asParams(params));
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(REMINDER_LOCAL_SENTENCES.unreachable[spec.verb], "unreachable");
      try {
        const r = await spec.call(client, built.body, signal);
        const line = `${name}: ${t.eventId} ${logOf(r)}`;
        if (r.details.ok) deps.logger?.info?.(line);
        else deps.logger?.warn?.(line);
        return r;
      } catch (error) {
        const failure = failureOf(error, spec.verb);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/** The three tools' factories, in registration order (exported for the tests and the registration). */
export function createReminderTools(
  deps: ReminderToolDeps,
): Array<{ name: ToolName; factory: (ctx: ReminderToolContext) => OpenClawAgentTool }> {
  return [
    { name: CREATE.name, factory: (ctx) => reminderTool(CREATE, deps, ctx) },
    { name: LIST.name, factory: (ctx) => reminderTool(LIST, deps, ctx) },
    { name: CANCEL.name, factory: (ctx) => reminderTool(CANCEL, deps, ctx) },
  ];
}

/** 07.24 (D-19): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerReminderTools(api: OpenClawPluginApi, deps: ReminderToolDeps): void {
  for (const { name, factory } of createReminderTools(deps)) {
    api.registerTool((ctx: ReminderToolContext) => factory(ctx), { name });
  }
}
