import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import type { z } from "zod";
import { ZodError } from "zod";
import {
  HR_PROFILE_KEY_PATTERN,
  HR_PROFILE_PROPOSE_LIMITS,
  HR_TOOL_LIMITS,
  HR_TOOL_NAMES,
  HR_TOOL_SENTENCES,
  type HrToolAnswer,
  HrToolBody,
  type HrToolName,
  HrToolRefusal,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError, type HrToolVerb } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the names from turn-scoped-tools.ts), so this import is one-way.
import type { ActiveTurn, ToolGuard } from "./tool-guard.js";

/**
 * `ocw_hr_*` (07.19 D-29, D-30, PD-18, PD-19, HRC-08; 07.20 D-32; 07.21 D-27): the HR agent's fourteen tools. Like the task tools
 * (task-tools.ts) they are thin, credential-free callers of the Agent Channel API that never decide:
 *   - each resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool (`not_in_turn`, the API's own refusal too),
 *   - each posts the turn's event and agent with the model's own fields, checked against the contracts mirror
 *     (`HrToolBody`) before any request; a body the mirror refuses is the mirror's `invalid` sentence. The model never
 *     names the asker, the conversation or the turn: the route takes them from the stored turn and re-decides the HR
 *     agent, the asker's rights and the audience (personal data only in a private chat with its owner or a manager),
 *   - `ocw_hr_propose.change` travels as the opaque bounded object the mirror allows; the API parses it (PD-18),
 *   - each answers exactly the API's server-rendered `text` (cut at `HR_TOOL_LIMITS.textMaxChars`) or the refusal's
 *     sentence. The plugin never computes, formats or rewrites an amount: every number the model may quote comes from
 *     the server's words (D-30, T-07.19-10-02),
 *   - HR calls are not counted against the local cap of 8: the API bounds them per turn (PD-19, tool-guard.ts).
 * Logs carry the turn's id and codes only: never an answer, a question, a note, a change or a person (P1).
 */

export type HrToolContext = Pick<OpenClawPluginToolContext, "sessionKey" | "nativeChannelId" | "agentId">;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
type Deps = { guard: ToolGuard; client: () => AgentChannelClient | null; logger?: Logger };

export type HrToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; personal?: boolean; approvalId?: string };
};

/** The fixed sentences of the outcomes the plugin decides itself (the refusals are the mirror's `HR_TOOL_SENTENCES`). */
export const HR_LOCAL_SENTENCES = {
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unreachable:
    "The workspace could not be reached, so I have no HR answer. Tell the person you could not check it now; never " +
    "estimate it.",
  unreadable:
    "The workspace answered in a form I can't read, so I have no HR answer. Tell the person you could not check it " +
    "now; never estimate it.",
} as const;

const answer = (text: string, details: HrToolResult["details"]): HrToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The route verb of a tool: its name without `ocw_hr_`. */
export function hrVerbOf(name: HrToolName): HrToolVerb {
  return name.slice("ocw_hr_".length) as HrToolVerb;
}

/** The server's text, bounded (the client bounds it too; this holds for any client). */
function bounded(text: string): string {
  if (text.length <= HR_TOOL_LIMITS.textMaxChars) return text;
  const cut = text.slice(0, HR_TOOL_LIMITS.textMaxChars);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** What the model reads of an answer: the server's text or sentence, verbatim. */
export function renderHrAnswer(r: HrToolAnswer): HrToolResult {
  if (!r.ok) return refused(r.sentence, r.code);
  return answer(bounded(r.text), {
    ok: true,
    personal: r.personal,
    ...(r.approvalId ? { approvalId: r.approvalId } : {}),
  });
}

type Params = Record<string, unknown>;

/**
 * The body of one call, or undefined when the mirror refuses it. The model's top-level `null` is the same as leaving
 * the field out; the turn's ids are the plugin's, so a model that sends its own is refused, never overridden silently.
 */
export function hrBodyOf(
  name: HrToolName,
  t: { eventId: string; agentId: string },
  params: unknown,
): HrToolBody | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const p = params as Params;
  if ("eventId" in p || "agentId" in p) return undefined;
  const fields = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null && v !== undefined));
  const parsed = HrToolBody[name].safeParse({ eventId: t.eventId, agentId: t.agentId, ...fields });
  return parsed.success ? parsed.data : undefined;
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(HrToolRefusal.options);

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: HrToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(HR_LOCAL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    const coded = error.answer;
    if (coded?.code && KNOWN_REFUSALS.has(coded.code)) {
      return { result: refused(coded.sentence.slice(0, 300), coded.code), log };
    }
    // An ended turn; a 404 without the code is an older API without the route (the unreachable sentence below).
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(HR_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(HR_LOCAL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(HR_LOCAL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

// ---------------------------------------------------------------- JSON schemas (the mirror's bodies, without the ids)

type Shape = Record<string, z.ZodType>;
const shapeOf = (name: HrToolName): Shape => (HrToolBody[name] as unknown as { shape: Shape }).shape;
/** The options of a mirror enum field (optional or not), so the schema lists exactly what the mirror accepts. */
function optionsOf(schema: z.ZodType | undefined): string[] {
  let s = schema as unknown as { options?: readonly string[]; unwrap?: () => unknown } | undefined;
  while (s && !s.options && typeof s.unwrap === "function") s = s.unwrap() as typeof s;
  return [...(s?.options ?? [])];
}
const fieldOf = (name: HrToolName, key: string) => shapeOf(name)[key];
/** The object shape of a nested mirror field (`terms`, `inputs`). */
function nestedShape(name: HrToolName, key: string): Shape {
  let s = fieldOf(name, key) as unknown as { shape?: Shape; unwrap?: () => unknown } | undefined;
  while (s && !s.shape && typeof s.unwrap === "function") s = s.unwrap() as typeof s;
  return s?.shape ?? {};
}

const CURRENCIES = optionsOf(fieldOf("ocw_hr_convert", "from"));
const BASES = optionsOf(nestedShape("ocw_hr_simulate", "terms").basis);
const STATUSES = optionsOf(fieldOf("ocw_hr_people", "status"));

const uuid = (description: string) => ({ type: "string", format: "uuid", description });
const period = (description: string) => ({
  type: "string",
  pattern: "^\\d{4}-(0[1-9]|1[0-2])$",
  description,
});
const decimal = (description: string) => ({
  type: "string",
  pattern: "^\\d{1,9}(\\.\\d{1,12})?$",
  description,
});
const quantity = (description: string) => ({
  type: "string",
  pattern: "^\\d{1,6}(\\.\\d{1,2})?$",
  description,
});
const currency = (description: string) => ({ type: "string", enum: CURRENCIES, description });
const PERSON_ID = uuid("The person's id, from an ocw_hr_people or ocw_hr_person answer.");
const PERIOD = period("The month as YYYY-MM; leave it out for the current month.");
const OTHER_PERSON = uuid("Another person's id (HR managers only); leave it out for the asking person.");
/** 07.21 (D-27): `ocw_hr_profile.propose`, the mirror's `HrProfileValues` bounds (key pattern, count, length). */
const PROFILE_VALUES = {
  type: "object",
  maxProperties: HR_PROFILE_PROPOSE_LIMITS.values,
  propertyNames: { pattern: HR_PROFILE_KEY_PATTERN.source },
  additionalProperties: { type: "string", maxLength: HR_PROFILE_PROPOSE_LIMITS.valueMaxChars },
  description:
    "The values to propose, by field key (like legal_name), exactly as the person gave them; leave it out to read.",
};
/** The `ocw_hr_absences.year` bounds of the mirror body (`HrAbsencesBody`). */
function boundsOf(name: HrToolName, key: string): { minimum?: number; maximum?: number } {
  let s = fieldOf(name, key) as unknown as
    | { minValue?: number | null; maxValue?: number | null; unwrap?: () => unknown }
    | undefined;
  while (s && s.minValue === undefined && typeof s.unwrap === "function") s = s.unwrap() as typeof s;
  return {
    ...(typeof s?.minValue === "number" ? { minimum: s.minValue } : {}),
    ...(typeof s?.maxValue === "number" ? { maximum: s.maxValue } : {}),
  };
}

type Spec = {
  name: HrToolName;
  label: string;
  description: string;
  properties: Record<string, unknown>;
  required: string[];
};

const SPECS: readonly Spec[] = [
  {
    name: "ocw_hr_me",
    label: "My HR",
    description:
      "Show the asking person's own HR record: group, current pay terms and recent payments, as the workspace " +
      "states them.",
    properties: {},
    required: [],
  },
  {
    name: "ocw_hr_people",
    label: "HR people",
    description:
      "List the people the asking person may see in HR (everyone for an HR manager), optionally filtered by name, " +
      "group or status.",
    properties: {
      query: { type: "string", maxLength: 80, description: "Part of a name to search for." },
      groupId: uuid("Only people in this group."),
      status: { type: "string", enum: STATUSES, description: "Only people with this status." },
    },
    required: [],
  },
  {
    name: "ocw_hr_person",
    label: "HR person",
    description:
      "Show one person's HR record (terms, group, pay route) if the asking person may see it; the workspace decides " +
      "what is shown here.",
    properties: { personId: PERSON_ID },
    required: ["personId"],
  },
  {
    name: "ocw_hr_month",
    label: "HR month",
    description:
      "Show a month's pay run: its state, the totals per currency and what is missing, as computed by the HR " +
      "engine.",
    properties: { period: PERIOD },
    required: [],
  },
  {
    name: "ocw_hr_history",
    label: "HR history",
    description:
      "Show the pay history of the asking person, or of one person for an HR manager, for the last months.",
    properties: {
      personId: uuid("The person's id; leave it out for the asking person."),
      months: { type: "integer", minimum: 1, maximum: 12, description: "How many months back (1 to 12)." },
    },
    required: [],
  },
  {
    name: "ocw_hr_calc",
    label: "HR calculation",
    description:
      "Compute a person's month with the HR engine. Quote the answer's text, never your own arithmetic.",
    properties: { personId: PERSON_ID, period: PERIOD },
    required: ["personId"],
  },
  {
    name: "ocw_hr_simulate",
    label: "HR simulation",
    description:
      "Compute what a person's month would be with other terms or inputs, without saving anything. Quote the " +
      "answer's text, never your own arithmetic.",
    properties: {
      personId: PERSON_ID,
      period: PERIOD,
      terms: {
        type: "object",
        additionalProperties: false,
        description: "The pay terms to try instead of the current ones.",
        properties: {
          basis: { type: "string", enum: BASES, description: "How the amount is paid." },
          amount: decimal("The amount as a decimal string, like 1240.00."),
          currency: currency("The amount's currency."),
          effectiveFrom: { type: "string", format: "date", description: "The first day these terms apply." },
        },
        required: ["basis", "amount", "currency"],
      },
      inputs: {
        type: "object",
        additionalProperties: false,
        description: "The month's inputs to try, as decimal strings.",
        properties: {
          days: quantity("Days worked."),
          hours: quantity("Hours worked."),
          units: quantity("Units delivered."),
          missedDays: quantity("Days missed."),
        },
      },
    },
    required: ["personId"],
  },
  {
    name: "ocw_hr_convert",
    label: "HR currency conversion",
    description:
      "Convert an amount between currencies with the exchange rate the workspace holds for the month. Quote the " +
      "answer's text, never your own arithmetic.",
    properties: {
      amount: decimal("The amount as a decimal string, like 1240.00."),
      from: currency("The amount's currency."),
      to: currency("The currency to convert to."),
      period: PERIOD,
    },
    required: ["amount", "from", "to"],
  },
  {
    name: "ocw_hr_fx_rate",
    label: "HR exchange rate",
    description:
      "Show the exchange rate the workspace uses between two currencies, with its source and date.",
    properties: {
      from: currency("The base currency."),
      to: currency("The quote currency."),
      refresh: { type: "boolean", description: "Ask the workspace to fetch a fresh rate first." },
    },
    required: ["from", "to"],
  },
  {
    name: "ocw_hr_propose",
    label: "Propose an HR change",
    description:
      "Propose a change to HR records (terms, a person, a group, a pay route, inputs, an adjustment, a rate); it " +
      "applies only after an HR manager confirms it on the card the workspace posts.",
    properties: {
      change: {
        type: "object",
        additionalProperties: true,
        description: "The change, with its kind (for example terms.add) and that kind's fields.",
        properties: { kind: { type: "string", minLength: 1, description: "The kind of change." } },
        required: ["kind"],
      },
      note: {
        type: "string",
        maxLength: HR_TOOL_LIMITS.noteMaxChars,
        description: "Why, for the manager who confirms it.",
      },
    },
    required: ["change"],
  },
  {
    name: "ocw_hr_ask",
    label: "Ask a person for HR input",
    description:
      "Ask one person a short question for a missing HR input (for example the days they worked); the workspace " +
      "sends it in your private chat with them.",
    properties: {
      personId: PERSON_ID,
      question: {
        type: "string",
        minLength: 1,
        maxLength: HR_TOOL_LIMITS.questionMaxChars,
        description: "The question, in one or two short sentences.",
      },
    },
    required: ["personId", "question"],
  },
  {
    name: "ocw_hr_time",
    label: "HR hours",
    description:
      "Your own hours for a day, a week or a month; managers may name a person. Personal data is answered only in a " +
      "private chat. Give at most one of date, weekOf and period (none = today and this week). Quote the answer's " +
      "text; never add up hours yourself.",
    properties: {
      personId: OTHER_PERSON,
      date: { type: "string", format: "date", description: "One day, as YYYY-MM-DD." },
      weekOf: { type: "string", format: "date", description: "Any day of the week to show, as YYYY-MM-DD." },
      period: period("A whole month, as YYYY-MM."),
    },
    required: [],
  },
  {
    name: "ocw_hr_absences",
    label: "HR time off",
    description:
      "Your own time-off balances and requests; managers may name a person. Personal data is answered only in a " +
      "private chat. Quote the answer's text; never count days yourself.",
    properties: {
      personId: OTHER_PERSON,
      year: {
        type: "integer",
        ...boundsOf("ocw_hr_absences", "year"),
        description: "The balance year, labelled by the year it starts in; leave it out for the current one.",
      },
    },
    required: [],
  },
  {
    name: "ocw_hr_profile",
    label: "HR profile",
    description:
      "Read or propose a person's HR profile (legal name, ID, address …). With no personId: your own. Managers " +
      "may name a person. Propose sends a summary card the person confirms. Personal: only in a private chat.",
    properties: { personId: OTHER_PERSON, propose: PROFILE_VALUES },
    required: [],
  },
];

/** What the log shows of a result: its code or flags, never the text. */
function logOf(r: HrToolResult): string {
  const d = r.details;
  if (!d.ok) return `refused (${d.code ?? "refused"})`;
  return `answered (personal ${d.personal === true}${d.approvalId ? `, approval ${d.approvalId}` : ""})`;
}

function hrTool(spec: Spec, deps: Deps, ctx: HrToolContext): OpenClawAgentTool {
  const { name } = spec;
  const verb = hrVerbOf(name);
  return {
    name,
    label: spec.label,
    description: spec.description,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: spec.properties,
      ...(spec.required.length > 0 ? { required: spec.required } : {}),
    },
    async execute(_toolCallId, params, signal): Promise<HrToolResult> {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(HR_LOCAL_SENTENCES.no_turn, "no_turn");
      return run(t);

      async function run(turn: ActiveTurn): Promise<HrToolResult> {
        if (!turn.turn.tools.includes(name)) return refused(HR_TOOL_SENTENCES.not_in_turn, "not_in_turn");
        const body = hrBodyOf(name, turn, params);
        if (!body) return refused(HR_TOOL_SENTENCES.invalid, "invalid");
        const client = deps.client();
        if (!client) return refused(HR_LOCAL_SENTENCES.unreachable, "unreachable");
        try {
          const r = renderHrAnswer(await client.hr(verb, body, signal));
          const line = `${name}: ${turn.eventId} ${logOf(r)}`;
          if (r.details.ok) deps.logger?.info?.(line);
          else deps.logger?.warn?.(line);
          return r;
        } catch (error) {
          const failure = failureOf(error);
          deps.logger?.warn?.(`${name}: ${turn.eventId} failed (${failure.log})`);
          return failure.result;
        }
      }
    },
  };
}

export function registerHrTools(api: OpenClawPluginApi, deps: Deps): void {
  for (const spec of SPECS) {
    api.registerTool((ctx: HrToolContext) => hrTool(spec, deps, ctx), { name: spec.name });
  }
}

/** The fourteen definitions are exactly the mirror's names, in order (checked once at load). */
if (SPECS.map((s) => s.name).join(",") !== HR_TOOL_NAMES.join(",")) {
  throw new Error("hr-tools: the HR tool definitions drifted from HR_TOOL_NAMES");
}
