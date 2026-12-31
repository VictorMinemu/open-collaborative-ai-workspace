import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { ZodError } from "zod";
import {
  AgentChannelConnect,
  AgentChannelConnections,
  type AgentChannelConnectionsResponse,
  type AgentChannelConnectResponse,
  CONNECT_LIMITS,
  CONNECT_MODEL_SENTENCES,
  CONNECT_TOOL_DESCRIPTION,
  CONNECTIONS_TOOL_DESCRIPTION,
  ConnectionsAction,
  type ConnectLanguage,
  ConnectLanguage as ConnectLanguageSchema,
  type ConnectListedAccount,
  ConnectOutcome,
  ConnectRefusal,
  ConnectWay,
  type ConnectWidget,
} from "./agent-channel-protocol.js";
import { type AgentChannelClient, AgentChannelHttpError } from "./api-client.js";
import { notShown, whoseText } from "./connector-tools.js";
// tool-guard.ts never imports this module (it reads the names from turn-scoped-tools.ts), so this import is one-way.
import { approvalLabel, type ToolGuard } from "./tool-guard.js";
import { CONNECT_TOOL_NAME, CONNECTIONS_TOOL_NAME } from "./turn-scoped-tools.js";

/**
 * `ocw_connect` and `ocw_connections` (07.41 D-01, D-05, R-05; ADR-0115 §2). Like `ocw_connector_find`
 * (connector-find-tool.ts) they are thin, credential-free callers of the Agent Channel API that never decide
 * (principle 9): the model asks, the API runs the fixed pipeline and posts the `connect` card the person taps.
 *   - Each resolves the active OCW turn from the trusted tool context and refuses locally without one, or when the turn
 *     does not offer it.
 *   - Each posts only the turn's event and agent (from the gate, never from the model) and an allowlist of the model's
 *     closed words: `{service, account?, for?, language?, workspace?, way?}` for `/connect` and
 *     `{action, service, account?, for?, language?}` for `/connections`. Any other key is dropped before the call; the
 *     rest is checked with the contracts' rules (the API re-validates).
 *   - The route decides everything else: the asker's rights, the audience, the way in, 3 (connect) or 5 (connections)
 *     a turn, taint (R-05: after outside content only the person's own account or narrowing; tool-guard.ts
 *     `ROUTE_DECIDES_TAINT`), the card and the ids-only audit.
 *   - The model reads only closed codes, labels and names (T-07.41-07-02): `renderConnectAnswer` and
 *     `renderConnectionsAnswer` pick the outcome's fixed sentence, the service and account labels and, for a list, each
 *     account's label and audience names, each cleaned to one bounded line. They never spread or stringify the answer,
 *     so a URL, a description, a host or a token riding on an answer never reaches the model. Logs carry ids and
 *     codes only: never a service, a label or a name.
 */

export { CONNECT_TOOL_NAME, CONNECTIONS_TOOL_NAME };

export type ConnectToolContext = Pick<
  OpenClawPluginToolContext,
  "sessionKey" | "nativeChannelId" | "agentId"
>;

type Logger = { info?: (m: string) => void; warn?: (m: string) => void };
export type ConnectToolDeps = {
  guard: ToolGuard;
  client: () => AgentChannelClient | null;
  logger?: Logger;
};

export type ConnectToolResult = {
  content: Array<{ type: "text"; text: string }>;
  details: { ok: boolean; code?: string; outcome?: string; card?: ConnectWidget; accounts?: number };
};

const answer = (text: string, details: ConnectToolResult["details"]): ConnectToolResult => ({
  content: [{ type: "text", text }],
  details,
});
const refused = (text: string, code: string) => answer(text, { ok: false, code });

/** The plugin's own sentences: the outcomes it decides itself, what the person does on each widget, an empty list. */
export const CONNECT_TOOL_SENTENCES = {
  no_turn: "There is no active conversation turn, so I can't use this tool now.",
  unknown_turn: "This conversation turn is no longer active.",
  unreachable: "The workspace could not be reached, so nothing was connected or changed.",
  unreadable: "The workspace answered in a form I can't read, so I can't tell what happened.",
  bad_connect: `ocw_connect takes the service's name (${CONNECT_LIMITS.serviceMin} to ${CONNECT_LIMITS.serviceMax} characters, one line), and optionally an account name, for (me, company, teams or people with their names, or a bot with its name), language (es or en) and a workspace name (one word, letters, digits and hyphens).`,
  bad_connections: `ocw_connections takes an action (list, grant, revoke or disconnect) and the service's name (${CONNECT_LIMITS.serviceMin} to ${CONNECT_LIMITS.serviceMax} characters, one line), and optionally an account name, for (me, company, teams or people with their names, or a bot with its name) and language (es or en).`,
  widget: {
    en: {
      choice: "The card asks them to pick an option.",
      sign_in: "They sign in from the card.",
      secret: "They paste their key into the card, never into the chat.",
      confirm: "They confirm the change on the card; nothing changes until they do.",
      waiting_admin: "The card shows the request sent to your admins.",
      turn_on: "You can turn on advanced connections from the card.",
      receipt: "The card shows what changed.",
    },
    es: {
      choice: "La tarjeta le pide elegir una opción.",
      sign_in: "Inicia sesión desde la tarjeta.",
      secret: "Pega su clave en la tarjeta, nunca en el chat.",
      confirm: "Confirma el cambio en la tarjeta; no cambia nada hasta entonces.",
      waiting_admin: "La tarjeta muestra la solicitud enviada a tus administradores.",
      turn_on: "Puedes activar las conexiones avanzadas desde la tarjeta.",
      receipt: "La tarjeta muestra lo que cambió.",
    },
  } satisfies Record<ConnectLanguage, Record<ConnectWidget, string>>,
  account: { en: "Account: {label}.", es: "Cuenta: {label}." } satisfies Record<ConnectLanguage, string>,
  /** ADR-0191: what a list of accounts leaves out, and what the person cannot use, are said. */
  cannot_use: {
    en: "the person manages it but can't use it",
    es: "la persona la gestiona, pero no puede usarla",
  } satisfies Record<ConnectLanguage, string>,
  only_shared: {
    en: "Other people read this conversation, so only the accounts all of them may use are named here.",
    es: "Más personas leen esta conversación, así que aquí solo se nombran las cuentas que todas pueden usar.",
  } satisfies Record<ConnectLanguage, string>,
  more_accounts: {
    en: "{n} more are not shown. Call ocw_connections again with account to check one by its name.",
    es: "Hay {n} más que no se muestran. Llama otra vez a ocw_connections con account para mirar una por su nombre.",
  } satisfies Record<ConnectLanguage, string>,
  no_accounts: {
    en: "No account is connected yet.",
    es: "Todavía no hay ninguna cuenta conectada.",
  } satisfies Record<ConnectLanguage, string>,
} as const;

/** Words for an audience in a list, per language (names come from the answer, cleaned). */
const AUDIENCE_TEXT = {
  en: {
    me: "only the person asking",
    company: "the whole company",
    bot: "only {name}",
    and_more: "{names} and {n} more",
    nobody: "nobody named",
  },
  es: {
    me: "solo la persona que pregunta",
    company: "toda la empresa",
    bot: "solo {name}",
    and_more: "{names} y {n} más",
    nobody: "nadie con nombre",
  },
} as const;

/** The only keys each tool takes from the model (the turn's ids are added by the tool). */
const CONNECT_KEYS: readonly string[] = ["service", "account", "for", "language", "workspace", "way"];
const CONNECTIONS_KEYS: readonly string[] = ["action", "service", "account", "for", "language"];

const asParams = (params: unknown): Record<string, unknown> =>
  params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};

/** Only the allowlisted keys, in a fresh object (never the model's own object, so nothing else rides along). */
function pick(p: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) if (Object.hasOwn(p, key) && p[key] !== undefined) out[key] = p[key];
  return out;
}

/** The call's language for the plugin's own sentences: the model's `language` when valid, otherwise English. */
function languageOf(p: Record<string, unknown>): ConnectLanguage {
  const parsed = ConnectLanguageSchema.safeParse(p.language);
  return parsed.success ? parsed.data : "en";
}

/** The `/connect` body, or why the params are invalid (the API re-validates). */
export function connectOf(
  t: { eventId: string; agentId: string },
  p: Record<string, unknown>,
): { body: AgentChannelConnect } | { error: string; code: string } {
  const body = AgentChannelConnect.safeParse({
    ...pick(p, CONNECT_KEYS),
    eventId: t.eventId,
    agentId: t.agentId,
  });
  if (!body.success) return { error: CONNECT_TOOL_SENTENCES.bad_connect, code: "bad_params" };
  return { body: body.data };
}

/** The `/connections` body, or why the params are invalid (the API re-validates). */
export function connectionsOf(
  t: { eventId: string; agentId: string },
  p: Record<string, unknown>,
): { body: AgentChannelConnections } | { error: string; code: string } {
  const body = AgentChannelConnections.safeParse({
    ...pick(p, CONNECTIONS_KEYS),
    eventId: t.eventId,
    agentId: t.agentId,
  });
  if (!body.success) return { error: CONNECT_TOOL_SENTENCES.bad_connections, code: "bad_params" };
  return { body: body.data };
}

/** One value on one bounded line (no control, invisible or structural characters); undefined when nothing is left. */
const line = (value: unknown, max: number): string | undefined =>
  typeof value === "string" ? approvalLabel(value, max) : undefined;

/** `{placeholders}` filled in one pass (an inserted value is never read as a template again). */
const fill = (template: string, vars: Readonly<Record<string, string>>): string =>
  template.replace(/\{([a-z]+)\}/g, (whole, name: string) =>
    Object.hasOwn(vars, name) ? String(vars[name]) : whole,
  );

const OUTCOMES: ReadonlySet<string> = new Set(ConnectOutcome.options);
const REFUSALS: ReadonlySet<string> = new Set(ConnectRefusal.options);
const WIDGETS: ReadonlySet<string> = new Set(Object.keys(CONNECT_TOOL_SENTENCES.widget.en));

/** The audience of one listed account, from its kind and names only. */
function audienceText(
  audience: ConnectListedAccount["audience"] | undefined,
  language: ConnectLanguage,
): string {
  const words = AUDIENCE_TEXT[language];
  const kind = audience?.kind;
  if (kind === "me") return words.me;
  if (kind === "company") return words.company;
  const raw = Array.isArray(audience?.names) ? audience.names.slice(0, CONNECT_LIMITS.lineNamesMax) : [];
  const names = raw.map((n) => line(n, 120)).filter((n): n is string => n !== undefined);
  if (kind === "bot") return fill(words.bot, { name: names[0] ?? "" }).trim();
  const more =
    typeof audience?.more === "number" && Number.isInteger(audience.more) && audience.more > 0
      ? audience.more
      : 0;
  if (names.length === 0)
    return more > 0 ? fill(words.and_more, { names: "", n: String(more) }).trim() : words.nobody;
  const joined = names.join(", ");
  return more > 0 ? fill(words.and_more, { names: joined, n: String(more) }) : joined;
}

/** The accounts `already_connected` stands for (ADR-0191), so the model uses one instead of asking for another. */
function usableAccounts(r: AgentChannelConnectResponse, language: ConnectLanguage): string[] {
  if (r.ok !== true || r.outcome !== "already_connected" || !Array.isArray(r.accounts)) return [];
  const rows = r.accounts.flatMap((a) => {
    const name = line(a?.name, CONNECT_LIMITS.labelMax);
    if (!name) return [];
    const address = line(a.address, 200);
    const facts = [
      whoseText(a),
      a.needsReconnect ? "must sign in again" : "",
      a.canUse === false ? CONNECT_TOOL_SENTENCES.cannot_use[language] : "",
    ].filter(Boolean);
    return [`- ${name}${address ? ` <${address}>` : ""}${facts.length ? ` · ${facts.join(" · ")}` : ""}`];
  });
  const left = notShown(r.accountsNotShown).trim();
  return rows.length > 0 && left ? [...rows, left] : rows;
}

/** The ok half of both answers: the outcome's fixed sentence, the account label and the widget's line. */
function renderOutcome(
  r: { outcome: unknown; service?: unknown; label?: unknown; card?: unknown },
  language: ConnectLanguage,
  modelService: string,
): { lines: string[]; outcome: string; card?: ConnectWidget } | undefined {
  if (typeof r.outcome !== "string" || !OUTCOMES.has(r.outcome)) return undefined;
  const outcome = r.outcome as ConnectOutcome;
  const service =
    line(r.service, CONNECT_LIMITS.serviceMax) ?? line(modelService, CONNECT_LIMITS.serviceMax) ?? "";
  const lines = [fill(CONNECT_MODEL_SENTENCES[language][outcome], { service })];
  const card = typeof r.card === "string" && WIDGETS.has(r.card) ? (r.card as ConnectWidget) : undefined;
  if (outcome === "card_posted") {
    const label = line(r.label, CONNECT_LIMITS.labelMax);
    if (label) lines.push(fill(CONNECT_TOOL_SENTENCES.account[language], { label }));
    if (card) lines.push(CONNECT_TOOL_SENTENCES.widget[language][card]);
  }
  return { lines, outcome, ...(card && outcome === "card_posted" ? { card } : {}) };
}

/** A refusal: the API's own one-line sentence; without one, the fixed sentence of its code. */
function renderRefusal(code: unknown, sentence: unknown, language: ConnectLanguage): ConnectToolResult {
  const known = typeof code === "string" && REFUSALS.has(code) ? (code as ConnectRefusal) : undefined;
  const text = line(sentence, 300) ?? CONNECT_MODEL_SENTENCES[language][known ?? "not_allowed"];
  const shown = typeof code === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(code) ? code : "refused";
  return refused(text, shown);
}

const unreadable = () => refused(CONNECT_TOOL_SENTENCES.unreadable, "unreadable");

/** What the model reads for an `ocw_connect` answer (allowlisted; never a spread of the answer). */
export function renderConnectAnswer(
  r: AgentChannelConnectResponse,
  language: ConnectLanguage,
  modelService: string,
): ConnectToolResult {
  if (r.ok !== true) return renderRefusal(r.code, r.sentence, language);
  if (r.outcome === "has_api") {
    const sentence = line(r.sentence, 300);
    if (!sentence || !r.requestId) return unreadable();
    return answer(`${sentence}\nrequest: ${r.requestId}`, { ok: true, outcome: r.outcome });
  }
  const done = renderOutcome(r, language, modelService);
  if (!done) return unreadable();
  return answer([...done.lines, ...usableAccounts(r, language)].join("\n"), {
    ok: true,
    outcome: done.outcome,
    ...(done.card ? { card: done.card } : {}),
  });
}

/** What the model reads for an `ocw_connections` answer; a list adds one line per account (label · audience). */
export function renderConnectionsAnswer(
  r: AgentChannelConnectionsResponse,
  language: ConnectLanguage,
  modelService: string,
): ConnectToolResult {
  if (r.ok !== true) return renderRefusal(r.code, r.sentence, language);
  const done = renderOutcome(r, language, modelService);
  if (!done) return unreadable();
  const lines = [...done.lines];
  let count: number | undefined;
  if (done.outcome === "listed") {
    const accounts = Array.isArray(r.accounts) ? r.accounts.slice(0, CONNECT_LIMITS.listAccountsMax) : [];
    const rows = accounts.flatMap((a) => {
      const label = line(a?.label, CONNECT_LIMITS.labelMax);
      const cannot = a.canUse === false ? ` · ${CONNECT_TOOL_SENTENCES.cannot_use[language]}` : "";
      return label ? [`- ${label} · ${audienceText(a.audience, language)}${cannot}`] : [];
    });
    count = rows.length;
    if (r.onlyShared) lines.push(CONNECT_TOOL_SENTENCES.only_shared[language]);
    if (rows.length > 0 || !r.onlyShared)
      lines.push(...(rows.length > 0 ? rows : [CONNECT_TOOL_SENTENCES.no_accounts[language]]));
    if (r.accountsNotShown)
      lines.push(fill(CONNECT_TOOL_SENTENCES.more_accounts[language], { n: String(r.accountsNotShown) }));
  }
  return answer(lines.join("\n"), {
    ok: true,
    outcome: done.outcome,
    ...(done.card ? { card: done.card } : {}),
    ...(count !== undefined ? { accounts: count } : {}),
  });
}

/** What a failed request tells the model: a refusal body, an ended turn, an answer it cannot read, or unreachable. */
function failureOf(error: unknown, language: ConnectLanguage): { result: ConnectToolResult; log: string } {
  if (error instanceof ZodError) return { result: unreadable(), log: "unreadable" };
  if (error instanceof AgentChannelHttpError) {
    const log = `${error.status}${error.code ? ` ${error.code}` : ""}`;
    if (error.answer)
      return { result: renderRefusal(error.answer.code, error.answer.sentence, language), log };
    if (
      (error.status === 404 && error.code === "unknown_turn") ||
      (error.status === 403 && error.code === "no_trigger")
    ) {
      return { result: refused(CONNECT_TOOL_SENTENCES.unknown_turn, "unknown_turn"), log };
    }
    return { result: refused(CONNECT_TOOL_SENTENCES.unreachable, "unreachable"), log };
  }
  const kind = error instanceof Error ? error.name : "error";
  return {
    result: refused(CONNECT_TOOL_SENTENCES.unreachable, "unreachable"),
    log: /^[A-Za-z]{1,40}$/u.test(kind) ? kind : "error",
  };
}

const SERVICE = {
  type: "string",
  minLength: CONNECT_LIMITS.serviceMin,
  maxLength: CONNECT_LIMITS.serviceMax,
  description: "The service's name, as the person said it (for example Notion or Outlook).",
} as const;
const ACCOUNT = {
  type: "string",
  minLength: 1,
  maxLength: CONNECT_LIMITS.labelMax,
  description:
    "Only when the person named one: the account's name (for example info@ or Ventas), never a key.",
} as const;
const FOR = {
  type: "object",
  additionalProperties: false,
  description:
    "Only when the person said who it is for: me, the whole company, teams or people by the names they said, or one bot by its name (that bot's own account, whoever asks it).",
  properties: {
    kind: { type: "string", enum: ["me", "company", "teams", "people", "bot"] },
    names: {
      type: "array",
      maxItems: CONNECT_LIMITS.peopleNamesMax,
      items: { type: "string", minLength: 1, maxLength: 120 },
      description: `For teams (up to ${CONNECT_LIMITS.teamNamesMax}) or people (up to ${CONNECT_LIMITS.peopleNamesMax}): their names as said.`,
    },
    name: {
      type: "string",
      minLength: 1,
      maxLength: 80,
      description: "For a bot: its name as said.",
    },
  },
  required: ["kind"],
} as const;
/** ADR-0182: `ocw_connect` alone may leave the choice to the person. */
const WHO_FOR = {
  ...FOR,
  description:
    "Leave it out when it is for the person themselves or they did not say: that means just them. Otherwise who they said: the whole company, teams or people by the names they said, or one bot by its name (that bot's own account, whoever asks it). Use ask only when they said it is for others without saying whom: the card then asks them. Never ask this in the chat.",
  properties: {
    ...FOR.properties,
    kind: { type: "string", enum: ["me", "company", "teams", "people", "bot", "ask"] },
  },
} as const;
const LANGUAGE = {
  type: "string",
  enum: ["es", "en"],
  description: "The language of this conversation.",
} as const;

const CONNECT_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    service: SERVICE,
    account: ACCOUNT,
    for: WHO_FOR,
    language: LANGUAGE,
    workspace: {
      type: "string",
      minLength: 1,
      maxLength: 63,
      description:
        "Only when the service needs it and the person gave it: their company's workspace name, one word of letters, digits and hyphens.",
    },
    way: {
      type: "string",
      enum: [...ConnectWay.options],
      description:
        "Only when the person said where the connection should come from. own_api: the company's own connection, built from the service's API documentation. public_list: see the unreviewed servers other people publish.",
    },
  },
  required: ["service"],
} as const;

const CONNECTIONS_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: {
      type: "string",
      enum: [...ConnectionsAction.options],
      description:
        "list: who can use it; grant: give access; revoke: remove access; disconnect: turn it off for everyone.",
    },
    service: SERVICE,
    account: ACCOUNT,
    for: FOR,
    language: LANGUAGE,
  },
  required: ["action", "service"],
} as const;

type Spec<B extends { service: string; language?: ConnectLanguage }, R> = {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  build: (
    t: { eventId: string; agentId: string },
    p: Record<string, unknown>,
  ) => { body: B } | { error: string; code: string };
  call: (client: AgentChannelClient, body: B, signal?: AbortSignal) => Promise<R>;
  render: (r: R, language: ConnectLanguage, modelService: string) => ConnectToolResult;
};

function createTool<B extends { service: string; language?: ConnectLanguage }, R>(
  spec: Spec<B, R>,
  deps: ConnectToolDeps,
  ctx: ConnectToolContext,
): OpenClawAgentTool {
  const { name } = spec;
  return {
    name,
    label: spec.label,
    description: spec.description,
    parameters: spec.parameters,
    async execute(_toolCallId, params, signal) {
      const p = asParams(params);
      const language = languageOf(p);
      const t = deps.guard.findTurn(ctx);
      if (!t) return refused(CONNECT_TOOL_SENTENCES.no_turn, "no_turn");
      if (!t.turn.tools.includes(name))
        return refused(CONNECT_MODEL_SENTENCES[language].not_in_turn, "not_in_turn");
      const built = spec.build(t, p);
      if ("error" in built) return refused(built.error, built.code);
      const client = deps.client();
      if (!client) return refused(CONNECT_TOOL_SENTENCES.unreachable, "unreachable");
      try {
        const r = await spec.call(client, built.body, signal);
        const rendered = spec.render(r, built.body.language ?? language, built.body.service);
        if (rendered.details.ok) {
          deps.logger?.info?.(`${name}: ${t.eventId} answered (${rendered.details.outcome ?? "ok"})`);
        } else deps.logger?.warn?.(`${name}: ${t.eventId} refused (${rendered.details.code ?? "refused"})`);
        return rendered;
      } catch (error) {
        const failure = failureOf(error, built.body.language ?? language);
        deps.logger?.warn?.(`${name}: ${t.eventId} failed (${failure.log})`);
        return failure.result;
      }
    },
  };
}

const CONNECT_SPEC: Spec<AgentChannelConnect, AgentChannelConnectResponse> = {
  name: CONNECT_TOOL_NAME,
  label: "Connect a service",
  description: CONNECT_TOOL_DESCRIPTION,
  parameters: CONNECT_PARAMETERS as unknown as Record<string, unknown>,
  build: connectOf,
  call: (client, body, signal) => client.connect(body, signal),
  render: renderConnectAnswer,
};

const CONNECTIONS_SPEC: Spec<AgentChannelConnections, AgentChannelConnectionsResponse> = {
  name: CONNECTIONS_TOOL_NAME,
  label: "Who can use a service",
  description: CONNECTIONS_TOOL_DESCRIPTION,
  parameters: CONNECTIONS_PARAMETERS as unknown as Record<string, unknown>,
  build: connectionsOf,
  call: (client, body, signal) => client.connections(body, signal),
  render: renderConnectionsAnswer,
};

/** `ocw_connect` for one OpenClaw tool context (the registered factory; exported for the tests). */
export function createConnectTool(deps: ConnectToolDeps, ctx: ConnectToolContext): OpenClawAgentTool {
  return createTool(CONNECT_SPEC, deps, ctx);
}

/** `ocw_connections` for one OpenClaw tool context (the registered factory; exported for the tests). */
export function createConnectionsTool(deps: ConnectToolDeps, ctx: ConnectToolContext): OpenClawAgentTool {
  return createTool(CONNECTIONS_SPEC, deps, ctx);
}

/** 07.41 (D-01): registered for every bot (turn-scoped: each turn's offer decides, the API decides each call). */
export function registerConnectTools(api: OpenClawPluginApi, deps: ConnectToolDeps): void {
  api.registerTool((ctx: ConnectToolContext) => createConnectTool(deps, ctx), { name: CONNECT_TOOL_NAME });
  api.registerTool((ctx: ConnectToolContext) => createConnectionsTool(deps, ctx), {
    name: CONNECTIONS_TOOL_NAME,
  });
}
