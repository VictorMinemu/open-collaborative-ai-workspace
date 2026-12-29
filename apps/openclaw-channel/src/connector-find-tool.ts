import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelConnectorFind,
  type AgentChannelConnectorFindResponse,
  CONNECTOR_FIND_LIMITS,
  CONNECTOR_FIND_SENTENCES,
  CONNECTOR_FIND_TOOL_DESCRIPTION,
  type ConnectorFindAuth,
  type ConnectorFindModelItem,
  type ConnectorFindModelResult,
  type ConnectorFindRefusal,
  type ConnectorFindState,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
// tool-guard.ts never imports this module (it reads the name from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { CONNECTOR_FIND_TOOL_NAME } from "./turn-scoped-tools.js";

/**
 * `ocw_connector_find` (07.26 D-25, D-26, D-36): a bot searches for a way to connect a service the person names: the
 * organization's catalog, OCW's reviewed directory, the official MCP registry and the person's keys. Like `ocw_notice`
 * (notice-tool.ts) it is a thin, credential-free caller of the Agent Channel API that never decides (principle 9):
 *   - it resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer the tool,
 *   - it posts (`POST /agent-channel/v1/connectors/find`) only the turn's event and agent and the query (2–80
 *     characters); any other key is refused and nothing is sent,
 *   - the route decides everything else: the search as the turn's asker, 5 a turn and 50 a day per bot, the registry
 *     step, the card it may post, taint (D-25: allowed after outside content; tool-guard.ts `ROUTE_DECIDES_TAINT`) and
 *     the ids-only audit,
 *   - the model reads only trusted or pattern-checked fields (D-26): `renderConnectorFind` builds its text from an
 *     allowlist per group (name, host, sign-in, the source badge, the state), each value cleaned to one bounded line; it
 *     never spreads or stringifies the answer, so a registry publisher's title, description, repository or website
 *     never reaches the model even if an answer carried one. Logs carry ids and codes only: never the query or a
 *     result.
 */

export { CONNECTOR_FIND_TOOL_NAME };

export type ConnectorFindToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type ConnectorFindToolDeps = {
  guard: ToolGuard;
  client: () => AgentChannelClient | null;
  logger?: Logger;
};

type Counts = { catalog: number; directory: number; registry: number; keys: number };
export type ConnectorFindToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; registryState?: string; card?: string; counts?: Counts };
};

const answer = (text: string, details: ConnectorFindToolResult["details"]): ConnectorFindToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The fixed sentences of the outcomes the plugin decides itself, of the registry's states and of a posted card. */
export const CONNECTOR_FIND_TOOL_SENTENCES = {
  none_found: "No connector matched that search.",
  off: "The public MCP registry is turned off on this workspace, so it was not searched.",
  failed: "The public MCP registry could not be reached, so its results are missing.",
  too_short: "The public MCP registry needs at least 3 characters, so it was not searched.",
  card_posted: "A card was posted in this conversation so the person can connect, set up or propose it.",
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: "The workspace could not be reached, so the search did not run.",
  unreadable: "The workspace answered in a form I can't read, so I can't tell what the search found.",
  extra_keys: "That tool only takes the query: the name of the service to connect.",
  bad_query: `query must be the service's name, ${CONNECTOR_FIND_LIMITS.queryMin} to ${CONNECTOR_FIND_LIMITS.queryMax} characters.`,
} as const;

/** The only keys the tool takes (the turn's ids are added by the tool). */
const KEYS: ReadonlySet<string> = new Set(["query"]);

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

/** The find body, or why the params are invalid (checked locally with the contracts' rules; the API re-validates). */
export function connectorFindOf(
  t: { eventId: string; agentId: string },
  p: Record<string, unknown>,
): { body: AgentChannelConnectorFind } | { error: string; code: string } {
  if (Object.keys(p).some((k) => !KEYS.has(k))) {
    return { error: CONNECTOR_FIND_TOOL_SENTENCES.extra_keys, code: "extra_keys" };
  }
  const body = AgentChannelConnectorFind.safeParse({
    eventId: t.eventId,
    agentId: t.agentId,
    query: p.query,
  });
  if (!body.success) return { error: CONNECTOR_FIND_TOOL_SENTENCES.bad_query, code: "bad_query" };
  return { body: body.data };
}

/** Words for a result's state, as the model reads them. */
const STATE_TEXT: Readonly<Record<ConnectorFindState, string>> = {
  connected: "connected",
  not_connected: "not connected yet",
  needs_reconnect: "needs reconnecting",
  organization: "uses the organization's account",
  bot_account: "uses this agent's own account",
  not_in_catalog: "not in the organization yet",
  key_usable: "you may use it here",
  key_not_usable: "you may not use it yet",
};

/** Words for how a result signs in. */
const AUTH_TEXT: Readonly<Record<ConnectorFindAuth, string>> = {
  oauth: "OAuth sign-in",
  key: "API key",
  none: "no sign-in",
  unknown: "sign-in not stated",
};

/** One value on one bounded line (no control, invisible or structural characters); a fallback when nothing is left. */
const line = (value: unknown, max: number, fallback: string): string =>
  (typeof value === "string" ? approvalLabel(value, max) : undefined) ?? fallback;

const nameOf = (item: ConnectorFindModelItem) => line(item.name, 200, "unnamed");
const hostOf = (item: ConnectorFindModelItem) => line(item.host, 253, "unknown host");
const stateOf = (item: ConnectorFindModelItem) => STATE_TEXT[item.state] ?? "state not known";
const authOf = (item: ConnectorFindModelItem) => AUTH_TEXT[item.auth] ?? AUTH_TEXT.unknown;
const badgeOf = (item: ConnectorFindModelItem) =>
  item.checked === true ? "checked by Tandem" : "not reviewed";

/** The groups in D-25's order, each with its heading and the allowlisted fields of its lines. */
const GROUPS: ReadonlyArray<{
  key: keyof Counts;
  heading: string;
  line: (item: ConnectorFindModelItem) => string;
}> = [
  { key: "catalog", heading: "In your organization:", line: (i) => `${nameOf(i)} · ${stateOf(i)}` },
  {
    key: "directory",
    heading: "In Tandem's reviewed list:",
    line: (i) => `${nameOf(i)} · ${hostOf(i)} · ${authOf(i)} · ${badgeOf(i)}`,
  },
  {
    key: "registry",
    heading: "In the public MCP registry:",
    line: (i) => `${nameOf(i)} · ${hostOf(i)} · ${authOf(i)} · ${badgeOf(i)}`,
  },
  { key: "keys", heading: "Your keys:", line: (i) => `${nameOf(i)} · ${stateOf(i)}` },
];

const groupOf = (result: ConnectorFindModelResult, key: keyof Counts): ConnectorFindModelItem[] => {
  const items = result[key];
  return Array.isArray(items) ? items.slice(0, CONNECTOR_FIND_LIMITS.perGroup) : [];
};

/**
 * What the model reads for a find (D-26): per group, a fixed heading and one line per result built only from the
 * allowlisted fields; then the registry state's sentence (when it was not searched or failed) and the card sentence.
 * Nothing else of the answer is read, so free text riding on an answer never reaches the model.
 */
export function renderConnectorFind(result: ConnectorFindModelResult): ConnectorFindToolResult {
  const lines: string[] = [];
  const counts: Counts = { catalog: 0, directory: 0, registry: 0, keys: 0 };
  for (const group of GROUPS) {
    const items = groupOf(result, group.key);
    counts[group.key] = items.length;
    if (items.length === 0) continue;
    lines.push(group.heading, ...items.map((item) => `- ${group.line(item)}`));
  }
  const text =
    lines.length > 0 ? ["Connectors for that search:", ...lines] : [CONNECTOR_FIND_TOOL_SENTENCES.none_found];
  const state = result.registryState;
  if (state === "off" || state === "failed" || state === "too_short")
    text.push(CONNECTOR_FIND_TOOL_SENTENCES[state]);
  const card =
    result.card === "connect" || result.card === "setup" || result.card === "offer" ? result.card : undefined;
  if (card) text.push(CONNECTOR_FIND_TOOL_SENTENCES.card_posted);
  return answer(text.join("\n"), {
    ok: true,
    registryState: ["ok", "off", "failed", "too_short"].includes(state) ? state : "unknown",
    ...(card ? { card } : {}),
    counts,
  });
}

const KNOWN_REFUSALS: ReadonlySet<string> = new Set(Object.keys(CONNECTOR_FIND_SENTENCES));

/** A refusal: the contracts' sentence for its code; for a code from a newer API, the API's own one-line sentence. */
function renderRefusal(code: string | null, sentence: string): ConnectorFindToolResult {
  const known =
    code && KNOWN_REFUSALS.has(code) ? CONNECTOR_FIND_SENTENCES[code as ConnectorFindRefusal] : undefined;
  const text = known ?? approvalLabel(sentence, 300) ?? CONNECTOR_FIND_SENTENCES.not_in_turn;
  return refused(text, code ?? "refused");
}

/** What the model reads for an answer: the allowlisted results, or the refusal's fixed sentence. */
export function renderConnectorFindAnswer(r: AgentChannelConnectorFindResponse): ConnectorFindToolResult {
  return r.ok ? renderConnectorFind(r.result) : renderRefusal(r.code, r.sentence);
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown): { result: ConnectorFindToolResult; log: string } {
  if (error instanceof ZodError) {
    return { result: refused(CONNECTOR_FIND_TOOL_SENTENCES.unreadable, "unreadable"), log: "unreadable" };
  }
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer) return { result: renderRefusal(error.answer.code, error.answer.sentence), log };
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(CONNECTOR_FIND_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(CONNECTOR_FIND_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(CONNECTOR_FIND_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: {
      type: "string",
      minLength: CONNECTOR_FIND_LIMITS.queryMin,
      maxLength: CONNECTOR_FIND_LIMITS.queryMax,
      description: "The service's name, as the person said it (for example Holded).",
    },
  },
  required: ["query"],
} as const;

/** The tool for one OpenClaw tool context (the registered factory; exported for the tests and the registration). */
export function createConnectorFindTool(
  deps: ConnectorFindToolDeps,
  ctx: ConnectorFindToolContext,
): OpenClawAgentTool {
  const name = CONNECTOR_FIND_TOOL_NAME;
  return {
    name,
    label: "Find a connector",
    description: CONNECTOR_FIND_TOOL_DESCRIPTION,
    parameters: PARAMETERS as unknown as Record<string, unknown>,
    async execute(_toolCallId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(CONNECTOR_FIND_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name)) return refused(CONNECTOR_FIND_SENTENCES.not_in_turn, "not_in_turn");
      const built = connectorFindOf(t, asParams(params));
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(CONNECTOR_FIND_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await client.connectorFind(built.body, signal);
        const rendered = renderConnectorFindAnswer(r);
        if (r.ok) {
          deps.logger?.info?.(`${name}: ${t.eventId} answered (registry ${rendered.details.registryState})`);
        } else
          deps.logger?.warn?.(`${name}: ${t.eventId} refused (${approvalLabel(r.code, 64) ?? "refused"})`);
        return rendered;
      } catch (error) {
        const failure = failureOf(error);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

/** 07.26 (D-25, D-36): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerConnectorFindTool(api: OpenClawPluginApi, deps: ConnectorFindToolDeps): void {
  api.registerTool((ctx: ConnectorFindToolContext) => createConnectorFindTool(deps, ctx), {
    name: CONNECTOR_FIND_TOOL_NAME,
  });
}
