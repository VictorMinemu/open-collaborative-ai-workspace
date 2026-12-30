import type {
  CellAgent,
  CellConversations,
  CellMcpServer,
  CellModelInfo,
  CellProvider,
  CellSnapshot,
  CellSubscription,
} from "./agent-channel-protocol.js";
import { BACKGROUND_TOOLS, CONFINED_TOOL_NAMES, FILE_SEND_TOOL } from "./agent-channel-protocol.js";
import { planCellAccountPool } from "./cell-account-pool.js";
import { openClawAgentIdFor, sanitizeName } from "./mention-mapper.js";
import { COMPUTER_TOOL, withTurnScopedTools } from "./turn-scoped-tools.js";

/** Prefix that marks agent entries owned by this plugin. Entries without it are never touched. */
export const OWNED_AGENT_PREFIX = "ocw-";

/**
 * Tools no bot may ever be offered (lockdown v2, D-08). Mirrors `DANGEROUS_TOOL_NAMES` in
 * packages/contracts/src/bot-capabilities.ts and `DANGEROUS_TOOLS` in infra/openclaw/render-config.mjs (parity
 * test in reconciler.test.ts). No wildcard: tools are an allowlist (profile `minimal` + per-agent `alsoAllow`),
 * and a global `*` deny would also remove the web tools (deny always wins).
 */
export const DANGEROUS_TOOLS = [
  "apply_patch",
  "edit",
  "exec",
  "ls",
  "openclaw",
  "process",
  "read",
  "write",
  "sessions_yield",
  "tool_call",
  "tool_describe",
  "tool_search",
  "presence",
  "session_status",
  "browser",
  "canvas",
  "message",
  "gateway",
  "nodes",
  "x_search",
  "code_execution",
  "group:runtime",
  "group:fs",
  "group:ui",
  "group:automation",
  "group:nodes",
  "group:sessions",
  "group:messaging",
  "group:media",
] as const;

const DANGEROUS_SET: ReadonlySet<string> = new Set(DANGEROUS_TOOLS.map((t) => t.toLowerCase()));
/**
 * Policy entries that grant a whole tool family at once: OpenClaw treats `bundle-mcp` as "every MCP server" and
 * `bundle-lsp` as every LSP tool. A bot is only ever granted exact names.
 */
const FAMILY_GRANTS: ReadonlySet<string> = new Set(["bundle-mcp", "bundle-lsp"]);

/**
 * 07.7 (C-01, D-02, ADR-0027): OpenClaw's own session and agent-to-agent tools (`sessions_send`, `sessions_spawn`,
 * `session_status`, `subagents`, `conversations_*`, `agents_*`) would let bots reach each other around the Agent Channel
 * API, the resolver and the audit. Mirrors those rules of `isDangerousToolName` in packages/contracts (the API never
 * lists them; the cell refuses them on its own as well, next to the `group:sessions` / `group:messaging` denies).
 */
const IN_CELL_SESSION_TOOL = /^(?:sessions?_|conversations_|agents_)|^subagents$/u;

// Mirror the cell host's word rules from isDangerousToolName. The exceptions
// are exact platform tools whose names include a protected word, never prefixes.
// No shared package can be loaded from an installed OpenClaw plugin.
const DECIDED_TOOLS = new Set<string>([
  ...CONFINED_TOOL_NAMES,
  ...BACKGROUND_TOOLS,
  FILE_SEND_TOOL,
  COMPUTER_TOOL,
]);
function refusedCellWords(name: string) {
  if (DECIDED_TOOLS.has(name.trim().toLowerCase())) return false;
  const words = new Set(
    name
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toLowerCase()
      .split(/[^a-z0-9]+/),
  );
  const anyOf = (values: string) => values.split(" ").some((word) => words.has(word));
  return (
    anyOf("exec execute execution shell bash zsh sh powershell cmd spawn process subprocess terminal pty") ||
    anyOf("browser puppeteer playwright computer canvas screen mouse keyboard gateway node nodes openclaw") ||
    anyOf("send message messages messaging sms sessions") ||
    (anyOf("fs file files filesystem dir directory folder path") &&
      anyOf("write edit delete remove rm move mv rename create mkdir patch chmod")) ||
    (anyOf("config configuration settings") && anyOf("set write update patch apply edit"))
  );
}

/** The tools a bot entry may list in `alsoAllow`: never a dangerous name, a group, a family or a wildcard. */
export function allowedAgentTools(tools: readonly string[] | undefined): string[] {
  return [...new Set(tools ?? [])].filter((t) => {
    const lower = t.trim().toLowerCase();
    return (
      lower.length > 0 &&
      !lower.includes("*") &&
      !lower.startsWith("group:") &&
      !DANGEROUS_SET.has(lower) &&
      !FAMILY_GRANTS.has(lower) &&
      !IN_CELL_SESSION_TOOL.test(lower) &&
      !refusedCellWords(t)
    );
  });
}

/** Env var that carries a provider key inside the gateway process (never written to config). */
export function providerKeyEnvName(providerId: string): string {
  return `OCW_PROVIDER_KEY_${providerId.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}`;
}

/** `${NAME}`: OpenClaw substitutes it from its process env when it loads the config. */
export function envRef(name: string): string {
  return `$${"{"}${name}}`;
}

/** Plugin-owned MCP server names: the API's immutable `m` + 8 hex (`safeServerName`). Nothing else is touched. */
export const OWNED_MCP_SERVER = /^m[0-9a-f]{8}$/u;
/** Env var names the API assigns to MCP header values (`cellEnvName`). */
const MCP_ENV_NAME = /^OCW_MCP_[A-Z0-9_]{1,64}$/u;
/** RFC 9110 token: what an HTTP header name may be. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u;

/**
 * `mcp.servers.<safeName>` for one snapshot server (D-13): exact tool names in `toolFilter.include` (never a glob),
 * header values as `${ENV}` references (the value goes to the gateway env only). Null when the entry cannot be
 * rendered safely (not a plugin-owned name, an env or header name we would not write, or no enabled tool).
 */
export function desiredMcpServerEntry(s: CellMcpServer): McpServerEntry | null {
  if (!OWNED_MCP_SERVER.test(s.safeName)) return null;
  // OpenClaw validates the whole config on write: one unusable URL must not block every bot's sync.
  if (!isHttpUrl(s.url)) return null;
  if (s.headers.some((h) => !MCP_ENV_NAME.test(h.envName) || !HEADER_NAME.test(h.name))) return null;
  const include = [...new Set(s.tools.map((t) => t.trim()))]
    .filter((t) => t.length > 0 && !t.includes("*"))
    .sort();
  if (include.length === 0) return null;
  return {
    url: s.url,
    transport: s.transport,
    ...(s.headers.length > 0
      ? { headers: Object.fromEntries(s.headers.map((h) => [h.name, envRef(h.envName)])) }
      : {}),
    toolFilter: { include },
  };
}

function isHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function includeOf(filter: unknown): string[] {
  const include = (filter as { include?: unknown } | undefined)?.include;
  return Array.isArray(include) ? include.filter((t): t is string => typeof t === "string").sort() : [];
}

/**
 * Semantic MCP server comparison (a needless write retires the server's live connections): OpenClaw's runtime view shows `${ENV}` header refs already resolved, so a header
 * matches when it is the ref or the secret it stands for.
 */
function sameMcpServer(
  before: McpServerEntry | undefined,
  desired: McpServerEntry,
  secrets: ReadonlyMap<string, string>,
): boolean {
  if (!before) return false;
  const want = (desired.headers ?? {}) as Record<string, string>;
  const have = (before.headers && typeof before.headers === "object" ? before.headers : {}) as Record<
    string,
    unknown
  >;
  const headersMatch =
    Object.keys(want).length === Object.keys(have).length &&
    Object.entries(want).every(([name, ref]) => have[name] === ref || have[name] === secrets.get(ref));
  return (
    headersMatch &&
    before.url === desired.url &&
    before.transport === desired.transport &&
    stableStringify(includeOf(before.toolFilter)) === stableStringify(includeOf(desired.toolFilter))
  );
}

export type McpServerEntry = { headers?: Record<string, string> } & Record<string, unknown>;
export type McpServerEntries = Record<string, McpServerEntry>;
export type AgentEntry = Record<string, unknown>;
export type AgentEntries = Record<string, AgentEntry>;
export type ProviderEntry = Record<string, unknown>;
export type ProviderEntries = Record<string, ProviderEntry>;

/**
 * OpenClaw id for the API-key OpenAI provider while a ChatGPT subscription is connected: OpenClaw keeps
 * ChatGPT sign-ins and OpenAI API keys under ONE provider id (`openai`), so the key-based provider moves to
 * a plain custom id and both work side by side without auth-order games.
 */
export const RENAMED_OPENAI_PROVIDER = "ocw-openai";

/** Pins a subscription model to OpenClaw's embedded runtime (never the native Codex harness, which has its own tools). */
const EMBEDDED_RUNTIME_PIN = { agentRuntime: { id: "openclaw" } } as const;

/**
 * 07.24-26 (D-15, D-24): one more model a bot's session may be switched to (an automation's chosen model), as OpenClaw
 * names it. `declare`: the API-key provider model to declare (null for a subscription model, whose catalog OpenClaw
 * owns); `pin`: a subscription model, pinned to the embedded runtime like the bot's own.
 */
export type ExtraModel = {
  ref: string;
  declare: { providerId: string; modelId: string } | null;
  pin: boolean;
};

/**
 * @param modelRef OpenClaw model ref (defaults to the cell's ref).
 * @param pinEmbeddedRuntime subscription models: force OpenClaw's embedded runtime (never the native Codex
 *   harness, which has its own tools) for this agent's model.
 * @param extraModels 07.24-26 (D-15, D-24): the other models its sessions may switch to (`resolveExtraModels`).
 *   `modelPolicy.allow` (the plugin's key) always holds the primary and these, nothing else: OpenClaw refuses a
 *   `sessions.patch` to any other model, and without an allowlist it would accept any.
 */
export function desiredAgentEntry(
  agent: CellAgent,
  modelRef: string = agent.modelRef,
  pinEmbeddedRuntime = false,
  extraModels: readonly ExtraModel[] = [],
): AgentEntry {
  const name = sanitizeName(agent.displayName);
  const pinned = [
    ...(pinEmbeddedRuntime ? [modelRef] : []),
    ...extraModels.filter((m) => m.pin).map((m) => m.ref),
  ];
  return {
    name,
    model: { primary: modelRef, fallbacks: [] },
    modelPolicy: { allow: [...new Set([modelRef, ...extraModels.map((m) => m.ref)])] },
    // Explicitly unset for API-key bots so a bot moved off a subscription loses the old pin.
    models:
      pinned.length > 0 ? Object.fromEntries(pinned.map((ref) => [ref, EMBEDDED_RUNTIME_PIN])) : undefined,
    skills: [],
    identity: { name },
    // Allowlist: only this bot's effective tools on top of `minimal`; dangerous names stay denied regardless.
    tools: (() => {
      // Plus the turn-scoped tools (`ocw_board_card`): each turn's `toolsAllow` still decides (turn-scoped-tools.ts).
      const alsoAllow = allowedAgentTools(withTurnScopedTools(agent.capabilities?.tools));
      return {
        profile: "minimal",
        ...(alsoAllow.length > 0 ? { alsoAllow } : {}),
        deny: [...DANGEROUS_TOOLS],
        // Code Mode (default `auto` for catalog-preferred models such as ChatGPT's) hides every tool behind
        // `exec`, which stays denied, so the bot could call nothing. Per agent, it beats per-model defaults.
        codeMode: false,
      };
    })(),
  };
}

/** What a model that accepts images declares (07.8 D-14, spike ii); every other model stays text only (no `input`). */
export const IMAGE_MODEL_INPUT = ["text", "image"] as const;

/**
 * ADR-0187: a model this OpenClaw does not ship, in its words (proved on the pinned 2026.9.7 image). Without them it
 * talks to it as to an old model:
 * - Claude: `canonicalModelId` names a shipped Claude that thinks adaptively, so thinking and effort go the way every
 *   later Claude takes them. The request still carries the model's own id.
 * - GPT on a key: the Responses API. The older one has no tools for a reasoning GPT.
 */
const ADAPTIVE_CLAUDE = "claude-opus-5-5";
function describedModel(kind: string, info: CellModelInfo): Record<string, unknown> {
  const limits = { contextWindow: info.contextWindow, maxTokens: info.maxOutputTokens };
  if (!info.reasoning) return limits;
  if (kind === "anthropic")
    return { ...limits, reasoning: true, params: { canonicalModelId: ADAPTIVE_CLAUDE } };
  if (kind === "openai") return { ...limits, reasoning: true, api: "openai-responses" };
  return { ...limits, reasoning: true };
}

/** OpenClaw's address and wire format for a ChatGPT sign-in. */
export const CHATGPT_PLAN_API = "openai-chatgpt-responses";
const CHATGPT_PLAN_URL = "https://chatgpt.com/backend-api/codex";

/**
 * ADR-0187: the ChatGPT plan's models this OpenClaw does not ship. The ones it ships need no entry, so without any
 * other there is none, as before. The sign-in stays OpenClaw's own profile (`auth: "oauth"`).
 */
export function desiredPlanEntry(subscription: CellSubscription): ProviderEntry | null {
  const models = subscription.modelInfo ?? [];
  if (models.length === 0) return null;
  return {
    baseUrl: CHATGPT_PLAN_URL,
    api: CHATGPT_PLAN_API,
    auth: "oauth",
    // The API-key provider may have lived under this id before.
    apiKey: undefined,
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      input: m.images ? [...IMAGE_MODEL_INPUT] : ["text"],
      ...describedModel(subscription.kind, m),
      ...(m.reasoning && m.efforts?.length
        ? { compat: { supportsReasoningEffort: true, supportedReasoningEfforts: m.efforts } }
        : {}),
    })),
  };
}

/**
 * @param opts.keyInProfiles 07.18 (D-02, A-05): the `anthropic` entry carries no `apiKey` while Claude pool tokens serve
 *   bots; the org key is then the last auth profile (cell-account-pool.ts). `undefined` here = remove it on write.
 */
export function desiredProviderEntry(
  provider: CellProvider,
  extraModels: string[] = [],
  opts: { keyInProfiles?: boolean } = {},
): ProviderEntry {
  const ids = [...new Set([...provider.models, ...extraModels])];
  // 07.8 (D-14): OpenClaw passes a tool's image to the model only when the model declares image input; our custom
  // providers have no catalog discovery, so the API's per-model flag is the only source.
  const images = new Set(provider.imageModels ?? []);
  const info = new Map((provider.modelInfo ?? []).map((m) => [m.id, m]));
  const keyInProfiles = opts.keyInProfiles === true && provider.id === "anthropic";
  return {
    baseUrl: provider.baseUrl,
    api: provider.api,
    // The ChatGPT plan's entry may have lived under this id before (`desiredPlanEntry`).
    ...(provider.kind === "openai" ? { auth: undefined } : {}),
    apiKey: keyInProfiles ? undefined : provider.apiKey ? envRef(providerKeyEnvName(provider.id)) : "none",
    models: ids.map((id) => {
      const about = info.get(id);
      return {
        id,
        name: about?.name ?? id,
        ...(images.has(id) ? { input: [...IMAGE_MODEL_INPUT] } : {}),
        ...(about ? describedModel(provider.kind, about) : {}),
      };
    }),
  };
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sameOwnedKeys(
  before: Record<string, unknown> | undefined,
  desired: Record<string, unknown>,
): boolean {
  if (!before) return false;
  const owned = Object.fromEntries(Object.keys(desired).map((k) => [k, before[k]]));
  return stableStringify(owned) === stableStringify(desired);
}

/** The allowlist as a set: OpenClaw's runtime view may list the same refs in another order. */
function allowSet(policy: unknown): string[] {
  const allow = (policy as { allow?: unknown } | undefined)?.allow;
  return Array.isArray(allow)
    ? [...new Set(allow.filter((r): r is string => typeof r === "string"))].sort()
    : [];
}

/** An agent entry's owned keys, its `modelPolicy` compared as the set of its allowed refs (and nothing else in it). */
function sameAgentEntry(before: AgentEntry | undefined, desired: AgentEntry): boolean {
  if (!before) return false;
  const { modelPolicy: wantPolicy, ...want } = desired;
  const { modelPolicy: havePolicy, ...have } = before;
  if (!sameOwnedKeys(have, want)) return false;
  if (wantPolicy === undefined) return havePolicy === undefined;
  const extraKeys =
    havePolicy && typeof havePolicy === "object" ? Object.keys(havePolicy).filter((k) => k !== "allow") : [];
  return (
    extraKeys.length === 0 && stableStringify(allowSet(havePolicy)) === stableStringify(allowSet(wantPolicy))
  );
}

/** `<provider id>/<model id>` split at the first slash (OpenClaw's own rule); null when either part is empty. */
export function splitModelRef(ref: string): { providerId: string; modelId: string } | null {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  return { providerId: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

/**
 * How this cell names the API's model refs in OpenClaw (shared by the reconciler and the turn's model switch):
 * an API-key provider keeps its id, except the API-key OpenAI provider while a ChatGPT subscription is connected
 * (`RENAMED_OPENAI_PROVIDER`); a subscription's models belong to OpenClaw's own provider (`openai/<model>`).
 */
export function cellModelNaming(cell: Pick<CellSnapshot, "providers" | "subscriptions" | "accountPool">) {
  const providersById = new Map(cell.providers.map((p) => [p.id, p]));
  const subscriptions = new Map<string, CellSubscription>((cell.subscriptions ?? []).map((s) => [s.id, s]));
  const renameOpenAI =
    providersById.has("openai") && [...subscriptions.values()].some((s) => s.runtimeProvider === "openai");
  const withheld: ReadonlySet<string> = new Set(cell.accountPool?.withheldByPool ?? []);
  /** OpenClaw provider id for an API-key provider of the cell. */
  const openClawProviderId = (id: string) => (renameOpenAI && id === "openai" ? RENAMED_OPENAI_PROVIDER : id);
  return { providersById, subscriptions, withheld, renameOpenAI, openClawProviderId };
}
export type CellModelNaming = ReturnType<typeof cellModelNaming>;

/**
 * 07.24-26 (D-15, D-24): the agent's `extraModelRefs` as OpenClaw names them. A ref is kept only when the cell can
 * serve it: an API-key provider of the snapshot (declared there, never an invented provider entry), or a subscription
 * signed in here (`readySubscriptions`) that the pool does not withhold. Its primary and duplicates are left out.
 */
export function resolveExtraModels(
  agent: Pick<CellAgent, "extraModelRefs">,
  naming: CellModelNaming,
  readySubscriptions: ReadonlySet<string>,
): ExtraModel[] {
  const out = new Map<string, ExtraModel>();
  for (const raw of agent.extraModelRefs ?? []) {
    const parts = splitModelRef(raw);
    if (!parts) continue;
    const subscription = naming.subscriptions.get(parts.providerId);
    if (subscription) {
      if (!readySubscriptions.has(parts.providerId)) continue;
      const ref = `${subscription.runtimeProvider}/${parts.modelId}`;
      out.set(ref, { ref, declare: null, pin: true });
      continue;
    }
    if (naming.withheld.has(parts.providerId) || !naming.providersById.has(parts.providerId)) continue;
    const ref = `${naming.openClawProviderId(parts.providerId)}/${parts.modelId}`;
    out.set(ref, { ref, declare: parts, pin: false });
  }
  return [...out.values()];
}

function modelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((m) => (m && typeof m === "object" ? (m as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string")
    .sort();
}

/** The ids of the models that declare image input (an enriched runtime view fills `input: ["text"]` for the rest). */
function imageModelIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((m) => m && typeof m === "object" && Array.isArray((m as { input?: unknown }).input))
    .filter((m) => ((m as { input: unknown[] }).input as unknown[]).includes("image"))
    .map((m) => (m as { id?: unknown }).id)
    .filter((id): id is string => typeof id === "string")
    .sort();
}

const DESCRIBED_KEYS = ["api", "reasoning", "contextWindow", "maxTokens"] as const;
/**
 * ADR-0187: what we say of the models OpenClaw does not ship, as it stands in `before`. Only what `desired` says of a
 * model counts: OpenClaw fills in the rest by itself.
 */
function sameDescriptions(before: unknown, desired: unknown): boolean {
  const byId = (value: unknown) =>
    new Map(
      (Array.isArray(value) ? value : [])
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
        .map((m) => [m.id, m]),
    );
  const have = byId(before);
  return [...byId(desired)].every(([id, want]) => {
    const has = have.get(id);
    if (!has) return false;
    return (
      DESCRIBED_KEYS.every((k) => want[k] === undefined || has[k] === want[k]) &&
      (want.params === undefined || sub(has.params).canonicalModelId === sub(want.params).canonicalModelId) &&
      (want.compat === undefined ||
        stableStringify(sub(has.compat).supportedReasoningEfforts) ===
          stableStringify(sub(want.compat).supportedReasoningEfforts))
    );
  });
}

/**
 * Semantic provider comparison. OpenClaw's runtime view enriches model entries and shows `${ENV}`
 * refs already resolved, so compare baseUrl, api, key (ref or resolved secret), model id sets and (07.8) the ids of the
 * image models.
 */
function sameProvider(
  before: ProviderEntry | undefined,
  desired: ProviderEntry,
  secret: string | null,
): boolean {
  if (!before) return false;
  const keyMatches = before.apiKey === desired.apiKey || (secret !== null && before.apiKey === secret);
  return (
    keyMatches &&
    before.baseUrl === desired.baseUrl &&
    before.api === desired.api &&
    stableStringify(modelIds(before.models)) === stableStringify(modelIds(desired.models)) &&
    stableStringify(imageModelIds(before.models)) === stableStringify(imageModelIds(desired.models)) &&
    sameDescriptions(before.models, desired.models)
  );
}

export type AgentProvisioningResult = { agentId: string; status: "ready" | "error"; detail?: string };

/**
 * Quick 261113-id6: the `agents.defaults.compaction` keys the plugin owns, from the snapshot's `conversations` (absent =
 * the lenient defaults, the same infra/openclaw/render-config.mjs pins at boot). `mode` stays `safeguard` (summaries in
 * chunks; `default` summarizes the whole transcript in one call and can overflow itself) and the pre-compaction memory
 * flush stays off (no background model call). Keys verified in the pinned 2026.9.7 image's zod schema
 * (`compaction.{mode, qualityGuard.enabled, identifierPolicy, keepRecentTokens, memoryFlush.enabled}`).
 */
export type CompactionSettings = {
  mode: "safeguard";
  qualityGuard: { enabled: boolean };
  identifierPolicy: "strict" | "off";
  keepRecentTokens: number;
  memoryFlush: { enabled: false };
};

export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

export function desiredCompaction(conversations: CellConversations | undefined): CompactionSettings {
  return {
    mode: "safeguard",
    qualityGuard: { enabled: conversations?.strictSummaries ?? false },
    identifierPolicy: conversations?.keepIdentifiers ? "strict" : "off",
    keepRecentTokens: conversations?.keepRecentTokens ?? DEFAULT_KEEP_RECENT_TOKENS,
    memoryFlush: { enabled: false },
  };
}

const sub = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : {};

/** Only the owned keys count: OpenClaw's other compaction keys (timeouts, retries) never cause a write. */
function sameCompaction(current: Record<string, unknown>, desired: CompactionSettings): boolean {
  return (
    current.mode === desired.mode &&
    sub(current.qualityGuard).enabled === desired.qualityGuard.enabled &&
    current.identifierPolicy === desired.identifierPolicy &&
    current.keepRecentTokens === desired.keepRecentTokens &&
    sub(current.memoryFlush).enabled === desired.memoryFlush.enabled
  );
}

export type ReconcilePlan = {
  upsertAgents: Record<string, AgentEntry>;
  /**
   * Owned entries of bots absent from the snapshot (D-01). The port removes them only through OpenClaw's
   * `agents.delete` (agent-delete.ts, D-02) and passes `[]` to `applyPlanToDraft`, so a config write never drops one.
   */
  removeAgents: string[];
  upsertProviders: Record<string, ProviderEntry>;
  /** Plugin-written provider entries that must go (the API-key OpenAI entry moving to/from its renamed id). */
  removeProviders: string[];
  /** env var → secret value; applied to process.env, never written to the config file. */
  env: Record<string, string>;
  /** What to report via POST /agents/:id/status once the write succeeded. */
  results: AgentProvisioningResult[];
  /** Legacy field for the cell adapter. The API now owns web search (07.28). */
  webSearchProvider: string | null;
  /** `mcp.servers.<safeName>` to write (D-13). */
  upsertMcpServers: McpServerEntries;
  /** Plugin-owned MCP servers that must go (left the snapshot or lost every enabled tool). */
  removeMcpServers: string[];
  /** Quick 261113-id6: the owned `agents.defaults.compaction` keys to write, or null to leave them alone. */
  compaction: CompactionSettings | null;
  changed: boolean;
};

export const SUBSCRIPTION_NOT_SIGNED_IN =
  "The ChatGPT subscription is not signed in on the bot runtime. Reconnect it in Settings › Models.";
/** 07.13.1.1.1 (D-01): the account pool keeps bots off the subscription (`accountPool.withheldByPool`). */
export const SUBSCRIPTION_WITHHELD =
  "Every ChatGPT account for bots is off or needs a new sign-in. An admin can reconnect it in Settings › Account pool.";
/** The status detail of a bot whose model provider is not in the cell's config (the bridge answers by it, D-03). */
export function providerNotConfiguredDetail(providerId: string): string {
  return `Model provider "${providerId}" is not configured (Settings › Models).`;
}

/**
 * Pure diff between OpenClaw's current config and what the cell snapshot asks for.
 * `readySubscriptions`: subscription ids whose credentials OpenClaw holds right now (see
 * subscription-auth.ts); bots on any other listed subscription are reported as `error`.
 *
 * 07.13.1.1.1 (D-01): only a bot absent from the snapshot (really deleted) is ever in `removeAgents`. A bot still in
 * the snapshot keeps its existing OpenClaw entry, untouched, when it cannot run right now: disabled (no report), on a
 * subscription that is not ready or that the pool withholds, or on a provider missing from the snapshot (`error`).
 * Removing and later re-creating such a bot under the running gateway is what broke every later turn of it (research
 * root cause B); its entry and transcripts simply wait until it can run again.
 */
export function planReconcile(
  current: {
    agents?: AgentEntries;
    providers?: ProviderEntries;
    webSearchProvider?: string;
    mcpServers?: McpServerEntries;
    /**
     * Quick 261113-id6: OpenClaw's current `agents.defaults.compaction` (null = none rendered). Omitted = the caller
     * does not manage compaction (it is then left alone).
     */
    compaction?: Record<string, unknown> | null;
  },
  cell: Pick<
    CellSnapshot,
    "agents" | "providers" | "subscriptions" | "webSearch" | "mcpServers" | "conversations" | "accountPool"
  >,
  opts: {
    readySubscriptions?: ReadonlySet<string>;
    /** Kept for callers that still report native search plugins. Ignored since 07.28. */
    searchProviders?: ReadonlySet<string>;
    /**
     * The gateway env as OpenClaw last resolved it (the port passes `process.env`): an MCP header whose value
     * changed there forces a re-render, so a rotated credential is applied even when the runtime view shows the
     * unresolved `${ref}`.
     */
    env?: Readonly<Record<string, string | undefined>>;
  } = {},
): ReconcilePlan {
  const existingAgents = current.agents ?? {};
  const existingProviders = current.providers ?? {};
  const naming = cellModelNaming(cell);
  const { providersById, subscriptions, withheld, renameOpenAI, openClawProviderId } = naming;
  const ready = opts.readySubscriptions ?? new Set<string>();
  const results: AgentProvisioningResult[] = [];
  const desiredAgents = new Map<string, AgentEntry>();
  /** D-01: bots in the snapshot that cannot run now; their existing entries are neither upserted nor removed. */
  const keptAgents = new Set<string>();
  const extraModels = new Map<string, string[]>();
  const declareModel = (providerId: string, modelId: string) => {
    const list = extraModels.get(providerId) ?? [];
    list.push(modelId);
    extraModels.set(providerId, list);
  };
  for (const agent of cell.agents) {
    const id = openClawAgentIdFor(agent.id);
    const slash = agent.modelRef.indexOf("/");
    const providerId = slash > 0 ? agent.modelRef.slice(0, slash) : agent.model.providerId;
    const modelId = slash > 0 ? agent.modelRef.slice(slash + 1) : agent.model.id;
    const subscription = subscriptions.get(providerId);
    // 07.24-26 (D-15, D-24): the models its automations may switch a session to, declared on their providers.
    const extras = resolveExtraModels(agent, naming, ready);
    const declareExtras = () => {
      for (const m of extras) if (m.declare) declareModel(m.declare.providerId, m.declare.modelId);
    };
    if (agent.status === "disabled") {
      keptAgents.add(id);
      // A kept entry may still name its model: keep it declared on its provider (API-key providers only).
      if (!subscription && providersById.has(providerId)) declareModel(providerId, modelId);
      declareExtras();
      continue;
    }
    if (subscription) {
      if (!ready.has(providerId)) {
        keptAgents.add(id);
        results.push({ agentId: agent.id, status: "error", detail: SUBSCRIPTION_NOT_SIGNED_IN });
        continue;
      }
      // The subscription's credential and catalog belong to OpenClaw's own provider (`openai/<model>`).
      const ref = `${subscription.runtimeProvider}/${modelId}`;
      declareExtras();
      desiredAgents.set(id, desiredAgentEntry(agent, ref, true, extras));
      results.push({ agentId: agent.id, status: "ready" });
      continue;
    }
    if (withheld.has(providerId)) {
      keptAgents.add(id);
      results.push({ agentId: agent.id, status: "error", detail: SUBSCRIPTION_WITHHELD });
      continue;
    }
    if (!providersById.has(providerId)) {
      keptAgents.add(id);
      results.push({ agentId: agent.id, status: "error", detail: providerNotConfiguredDetail(providerId) });
      continue;
    }
    declareModel(providerId, modelId);
    declareExtras();
    const ref = `${openClawProviderId(providerId)}/${modelId}`;
    desiredAgents.set(id, desiredAgentEntry(agent, ref, false, extras));
    results.push({ agentId: agent.id, status: "ready" });
  }

  const upsertAgents: Record<string, AgentEntry> = {};
  for (const [id, entry] of desiredAgents) {
    // Compare only the keys we own so OpenClaw-added defaults (workspace, agentDir) don't cause churn.
    if (!sameAgentEntry(existingAgents[id], entry)) upsertAgents[id] = entry;
  }
  // D-01: only bots absent from the snapshot (really deleted). The port deletes them through OpenClaw (D-02).
  const removeAgents = Object.keys(existingAgents).filter(
    (id) => id.startsWith(OWNED_AGENT_PREFIX) && !desiredAgents.has(id) && !keptAgents.has(id),
  );

  const upsertProviders: Record<string, ProviderEntry> = {};
  const env: Record<string, string> = {};
  // 07.18 (A-05): Claude pool tokens serve bots as auth profiles; the anthropic key then is the last profile.
  const { keyInProfiles } = planCellAccountPool(cell.accountPool, { anthropicKeyEnv: null });
  for (const provider of cell.providers) {
    const id = openClawProviderId(provider.id);
    const entry = desiredProviderEntry({ ...provider, id }, extraModels.get(provider.id), { keyInProfiles });
    if (!sameProvider(existingProviders[id], entry, provider.apiKey)) upsertProviders[id] = entry;
    if (provider.apiKey) env[providerKeyEnvName(id)] = provider.apiKey;
  }
  // The API-key OpenAI entry lives under exactly one id; drop the other one if we wrote it before.
  const staleOpenAIId = renameOpenAI ? "openai" : RENAMED_OPENAI_PROVIDER;
  // ADR-0187: with a ChatGPT sign-in, `openai` holds the plan's models OpenClaw does not ship, when there are any.
  const plan = [...subscriptions.values()].find((s) => s.runtimeProvider === "openai");
  const planEntry = plan ? desiredPlanEntry(plan) : null;
  if (planEntry && !sameProvider(existingProviders.openai, planEntry, null))
    upsertProviders.openai = planEntry;
  const stalePlan =
    !planEntry && !("openai" in upsertProviders) && existingProviders.openai?.api === CHATGPT_PLAN_API;
  const removeProviders = [staleOpenAIId, ...(stalePlan ? ["openai"] : [])].filter(
    (id, i, all) => id in existingProviders && !(id === "openai" && planEntry) && all.indexOf(id) === i,
  );

  // MCP servers (D-13): only servers with an enabled tool are rendered, so the cell never connects to the rest.
  const existingMcp = current.mcpServers ?? {};
  const upsertMcpServers: McpServerEntries = {};
  const desiredMcp = new Set<string>();
  for (const server of cell.mcpServers ?? []) {
    const entry = desiredMcpServerEntry(server);
    if (!entry) continue;
    desiredMcp.add(server.safeName);
    const secrets = new Map<string, string>();
    for (const h of server.headers) {
      env[h.envName] = h.value;
      secrets.set(envRef(h.envName), h.value);
    }
    const rotated = opts.env !== undefined && server.headers.some((h) => opts.env?.[h.envName] !== h.value);
    if (rotated || !sameMcpServer(existingMcp[server.safeName], entry, secrets)) {
      upsertMcpServers[server.safeName] = entry;
    }
  }
  const removeMcpServers = Object.keys(existingMcp).filter(
    (name) => OWNED_MCP_SERVER.test(name) && !desiredMcp.has(name),
  );

  // Quick 261113-id6: how long conversations are summarized (the organization's choice; `freshSessionOnFailure` is the
  // bridge's, never OpenClaw's).
  const wantedCompaction = desiredCompaction(cell.conversations);
  const compaction =
    current.compaction !== undefined && !sameCompaction(sub(current.compaction), wantedCompaction)
      ? wantedCompaction
      : null;

  return {
    upsertAgents,
    removeAgents,
    upsertProviders,
    removeProviders,
    env,
    results,
    webSearchProvider: null,
    upsertMcpServers,
    removeMcpServers,
    compaction,
    changed:
      compaction !== null ||
      Object.keys(upsertMcpServers).length > 0 ||
      removeMcpServers.length > 0 ||
      Object.keys(upsertAgents).length > 0 ||
      removeAgents.length > 0 ||
      Object.keys(upsertProviders).length > 0 ||
      removeProviders.length > 0,
  };
}

export type MutableConfig = {
  agents?: { entries?: AgentEntries; [k: string]: unknown };
  models?: { providers?: ProviderEntries; [k: string]: unknown };
  tools?: { web?: { search?: Record<string, unknown>; [k: string]: unknown }; [k: string]: unknown };
  plugins?: { allow?: unknown; [k: string]: unknown };
  mcp?: { servers?: McpServerEntries; [k: string]: unknown };
  [k: string]: unknown;
};

/** Applies a plan to a mutable config draft (inside OpenClaw's `mutateConfigFile`). */
export function applyPlanToDraft(draft: MutableConfig, plan: ReconcilePlan): void {
  draft.agents ??= {};
  draft.agents.defaults = { ...sub(draft.agents.defaults), reasoningDefault: "on" };
  if (plan.compaction) {
    draft.agents ??= {};
    const defaults = sub(draft.agents.defaults);
    const current = sub(defaults.compaction);
    // Merged: OpenClaw's other compaction keys (and the sub-objects' other keys) stay as they are.
    draft.agents.defaults = {
      ...defaults,
      compaction: {
        ...current,
        mode: plan.compaction.mode,
        qualityGuard: { ...sub(current.qualityGuard), ...plan.compaction.qualityGuard },
        identifierPolicy: plan.compaction.identifierPolicy,
        keepRecentTokens: plan.compaction.keepRecentTokens,
        memoryFlush: { ...sub(current.memoryFlush), ...plan.compaction.memoryFlush },
      },
    };
  }
  if (Object.keys(plan.upsertProviders).length > 0) {
    draft.models ??= {};
    draft.models.providers ??= {};
    for (const [id, entry] of Object.entries(plan.upsertProviders)) {
      const next: ProviderEntry = { ...(draft.models.providers[id] ?? {}), ...entry };
      // An owned key set to undefined is removed (07.18: the anthropic key moved to an auth profile).
      for (const [k, v] of Object.entries(entry)) if (v === undefined) delete next[k];
      draft.models.providers[id] = next;
    }
  }
  for (const id of plan.removeProviders ?? []) delete draft.models?.providers?.[id];
  const mcpUpserts = Object.entries(plan.upsertMcpServers ?? {});
  if (mcpUpserts.length > 0) {
    draft.mcp ??= {};
    draft.mcp.servers ??= {};
    // Replaced whole: a header or filter entry removed by the admin must not survive a merge.
    for (const [name, entry] of mcpUpserts) draft.mcp.servers[name] = entry;
  }
  for (const name of plan.removeMcpServers ?? []) delete draft.mcp?.servers?.[name];
  if (Object.keys(plan.upsertAgents).length > 0 || plan.removeAgents.length > 0) {
    draft.agents ??= {};
    draft.agents.entries ??= {};
    const entries = draft.agents.entries;
    for (const [id, entry] of Object.entries(plan.upsertAgents)) {
      const next: AgentEntry = { ...(entries[id] ?? {}), ...entry };
      for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
      entries[id] = next;
    }
    for (const id of plan.removeAgents) delete entries[id];
  }
}
