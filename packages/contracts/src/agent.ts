import { z } from "zod";
import { AgentColor, defaultAgentColor } from "./agent-colors";
import { CHAT_MODELS_MAX, ChatModelRef } from "./bot-chat";
import { Id, IsoDateTime, isReservedHandle } from "./common";
import { ModelCheckError, ProviderModelStatus, readableModelName } from "./model-catalog";
import { OnboardingLocale } from "./onboarding";
import { Permission, UnitKind } from "./permissions";

/**
 * Bots (agents) and model providers. Agents are first-class principals (AGENTS principle 2): their own
 * table, usernames, channel memberships and audit trail. In MVP 0 every bot runs in the org's OpenClaw cell
 * and its model is fixed per bot, chosen from the org's allowed list.
 */

export const AgentRuntime = z.enum(["openclaw"]);
export const AgentStatus = z.enum(["provisioning", "ready", "error", "disabled"]);
export type AgentStatus = z.infer<typeof AgentStatus>;

/**
 * `mock` is only offered when the operator sets OCW_MODEL_PROVIDER=mock (E2E / CI, never metered).
 * `openai-codex` is a subscription provider: the customer's own ChatGPT plan, signed in through Codex
 * device authorization INSIDE their OpenClaw cell (no API key; ADR-0006).
 */
export const ModelProviderKind = z.enum([
  "anthropic",
  "openai",
  "openrouter",
  "openai-compatible",
  "openai-codex",
  "mock",
]);
export type ModelProviderKind = z.infer<typeof ModelProviderKind>;

/** Providers connected by signing in to an account (no API key). Credentials never leave the cell. */
export const SubscriptionProviderKind = z.enum(["openai-codex"]);
export type SubscriptionProviderKind = z.infer<typeof SubscriptionProviderKind>;

export function isSubscriptionProvider(p: string): p is SubscriptionProviderKind {
  return SubscriptionProviderKind.safeParse(p).success;
}

export const ProviderAuthMode = z.enum(["api_key", "subscription"]);
export type ProviderAuthMode = z.infer<typeof ProviderAuthMode>;

export const AgentUsername = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9-_]*$/, "lowercase letters, digits, - and _")
  .refine((u) => !isReservedHandle(u), { message: "@channel, @here and @everyone are reserved" });

/** Emoji (1-16 chars) or an http(s) image URL. */
export const AgentAvatar = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((v) => /^https?:\/\//.test(v) || [...v].length <= 16, "an emoji or an http(s) image URL");

export const ModelId = z.string().trim().min(1).max(200);

/** D-01: `team` bots belong to the organization; a `personal` bot to one member (`ownerUserId`). */
export const AgentScope = z.enum(["team", "personal"]);
export type AgentScope = z.infer<typeof AgentScope>;

export const Agent = z.object({
  chatModels: z.array(ChatModelRef).max(CHAT_MODELS_MAX).optional(),
  id: Id,
  organizationId: Id,
  name: z.string(),
  username: z.string(),
  /** Emoji or image URL (null → initials). */
  avatarUrl: z.string().nullable(),
  description: z.string().nullable(),
  instructions: z.string(),
  modelProvider: ModelProviderKind,
  modelId: z.string(),
  runtime: AgentRuntime,
  status: AgentStatus,
  statusMessage: z.string().nullable(),
  createdBy: Id.nullable(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  scope: AgentScope,
  /**
   * The member accountable for the bot. Personal bots: the owner (and the only one who can see or use it). Shared
   * personas (AGENT-01): optional; the owner reads and configures it.
   */
  ownerUserId: Id.nullable(),
  /**
   * AGENT-01: the department, team or project a shared persona belongs to (null = the organization). Members of
   * that unit's subtree, its leads, its owner and admins see and mention it. Always null for personal bots.
   */
  unitId: Id.nullable().optional(),
  /** The persona's unit as the caller sees it (name and kind for the scope badge); null = the organization. */
  unit: z.object({ id: Id, name: z.string(), kind: UnitKind }).nullable().optional(),
  /**
   * What the caller may do with this bot, decided per bot by the resolver (`bot.read`, `bot.configure`,
   * `bot.manage`). Lists and details carry it; realtime payloads omit it (the client keeps its last value).
   */
  viewerCan: z.array(Permission).optional(),
  /**
   * 07.23 (D-08, R11): the agent's colour, a key of `AGENT_COLORS`. Servers from 07.23 always send the stored key or
   * the one derived from the id (plan 07.23-11); optional so older payloads and existing fixtures parse. Read it with
   * `agentColorOf`.
   */
  color: AgentColor.optional(),
});
export type Agent = z.infer<typeof Agent>;

/** An agent's colour: the stored key, else the one derived from its id. The one place a missing colour is derived. */
export function agentColorOf(agent: { id: string; color?: AgentColor | null | undefined }): AgentColor {
  return agent.color ?? defaultAgentColor(agent.id);
}

export const AgentList = z.object({
  agents: z.array(Agent),
  /**
   * Where the caller may create a shared persona (AGENT-01): the organization (`bot.manage`) and the units where the
   * resolver allows `bot.manage_unit` (admins: every unit; unit leads: the subtrees they lead).
   */
  create: z.object({ organization: z.boolean(), unitIds: z.array(Id) }).optional(),
});
export type AgentList = z.infer<typeof AgentList>;

export const CreateAgentRequest = z.object({
  name: z.string().trim().min(1).max(80),
  /** Omit to derive one from the name (unique per org). */
  username: AgentUsername.optional(),
  avatarUrl: AgentAvatar.optional(),
  description: z.string().trim().max(500).optional(),
  instructions: z.string().trim().min(1).max(20_000),
  modelProvider: ModelProviderKind,
  modelId: ModelId,
  /** AGENT-01: a department, team or project persona (`bot.manage_unit` on it); omitted = the organization. */
  unitId: Id.optional(),
  /** An active member accountable for it. Default: none for organization personas, the creator for unit ones. */
  ownerUserId: Id.optional(),
});
export type CreateAgentRequest = z.infer<typeof CreateAgentRequest>;

/**
 * `POST /api/v1/agents/personal`: one click, every field optional. Defaults: "<first name>'s assistant",
 * the organization's default allowed model, a short assistant persona.
 */
export const CreatePersonalBotRequest = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  avatarUrl: AgentAvatar.optional(),
  instructions: z.string().trim().min(1).max(20_000).optional(),
  modelProvider: ModelProviderKind.optional(),
  modelId: ModelId.optional(),
  /** Phase 35 D-21: the browser's language tag, the language the new agent's interview starts in. */
  locale: OnboardingLocale.optional(),
});
export type CreatePersonalBotRequest = z.infer<typeof CreatePersonalBotRequest>;

/** The new personal bot and its private direct conversation with the caller. */
export const CreatePersonalBotResponse = z.object({ agent: Agent, dmId: Id });
export type CreatePersonalBotResponse = z.infer<typeof CreatePersonalBotResponse>;

/** `POST /agents/:id/dm`: the caller's private chat with a bot, created on first use (D-03). */
export const OpenDmResponse = z.object({ dmId: Id, created: z.boolean() });
export type OpenDmResponse = z.infer<typeof OpenDmResponse>;

export const UpdateAgentRequest = z.object({
  chatModels: z.array(ChatModelRef).max(CHAT_MODELS_MAX).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  username: AgentUsername.optional(),
  avatarUrl: AgentAvatar.nullable().optional(),
  description: z.string().trim().max(500).nullable().optional(),
  instructions: z.string().trim().min(1).max(20_000).optional(),
  modelProvider: ModelProviderKind.optional(),
  modelId: ModelId.optional(),
  /** false → status `disabled` (no mentions delivered); true → re-provision in the cell. */
  enabled: z.boolean().optional(),
  /**
   * AGENT-01: move a shared persona to another unit (null = the organization); needs the right on both sides.
   * Personal bots never take a unit (400 `personal_bot_unit`).
   */
  unitId: Id.nullable().optional(),
  /** Reassign (or clear, null) the accountable owner of a shared persona; an active member. */
  ownerUserId: Id.nullable().optional(),
  /** 07.23 (D-08, R11): the agent's colour, one of `AGENT_COLORS` (needs `bot.configure`). */
  color: AgentColor.optional(),
});
export type UpdateAgentRequest = z.infer<typeof UpdateAgentRequest>;

// ---------------------------------------------------------------- model providers

/**
 * The signed-in account of a subscription provider, as reported by the cell. Identity metadata only:
 * tokens stay in the OpenClaw cell's own auth store and never reach the API.
 */
export const ProviderAccount = z.object({
  /** Account email from the ID token, when the provider exposes it. */
  email: z.string().nullable(),
  /** e.g. `plus`, `pro`, `business` (ChatGPT plan type claim), when exposed. */
  planType: z.string().nullable(),
  connectedAt: IsoDateTime,
  /** The cell reported that its credentials are gone (volume reset, revoked): sign in again. */
  needsReconnect: z.boolean(),
});
export type ProviderAccount = z.infer<typeof ProviderAccount>;

/** A configured model provider. The API key is write-only: only `hasKey` and a 4-char hint are returned. */
export const ModelProvider = z.object({
  id: Id,
  provider: ModelProviderKind,
  /** `subscription` providers have no key; see `account`. */
  authMode: ProviderAuthMode,
  baseUrl: z.string().nullable(),
  allowedModels: z.array(z.string()),
  enabled: z.boolean(),
  hasKey: z.boolean(),
  /** Last 4 characters of the key, e.g. "x9Qa" (never more). */
  keyHint: z.string().nullable(),
  /** Subscription providers only: who is signed in (null for API-key providers). */
  account: ProviderAccount.nullable(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ModelProvider = z.infer<typeof ModelProvider>;

/** One model the provider has today, as Settings shows it (ADR-0187). */
export const ListedModel = z.object({
  id: z.string(),
  label: z.string(),
  status: ProviderModelStatus,
  releasedAt: IsoDateTime.nullable(),
  retiresAt: IsoDateTime.nullable(),
  /** The last check no longer found it. It stays allowed if it was. */
  missing: z.boolean(),
  /** The daily check turned it on and nobody has looked at the list since. */
  isNew: z.boolean(),
  images: z.boolean(),
});
export type ListedModel = z.infer<typeof ListedModel>;

/** What the daily check knows about one provider of the organization. */
export const ModelCheck = z.object({
  provider: ModelProviderKind,
  /** The models it lists are read from it (never for `openai-compatible`: no common way to describe them). */
  lastOkAt: IsoDateTime.nullable(),
  lastTryAt: IsoDateTime.nullable(),
  error: ModelCheckError.nullable(),
  /** New models are turned on by themselves. */
  autoAdd: z.boolean(),
  models: z.array(ListedModel),
});
export type ModelCheck = z.infer<typeof ModelCheck>;

export const UpdateModelCheckRequest = z.strictObject({ autoAdd: z.boolean() });
export type UpdateModelCheckRequest = z.infer<typeof UpdateModelCheckRequest>;

export const ModelProviderList = z.object({
  providers: z.array(ModelProvider),
  /** One per provider that can be checked and has been set up (Claude also through the account pool alone). */
  checks: z.array(ModelCheck),
  /** True when the operator enabled the deterministic mock provider (OCW_MODEL_PROVIDER=mock). */
  mockEnabled: z.boolean(),
});
export type ModelProviderList = z.infer<typeof ModelProviderList>;

export const UpsertModelProviderRequest = z.object({
  /**
   * Subscription providers (`openai-codex`) are created by signing in (`POST /model-providers/:p/auth`);
   * upsert only edits their allowed models / enabled flag and rejects `apiKey`.
   */
  provider: ModelProviderKind.exclude(["mock"]),
  /** Write-only. Stored encrypted in app.secrets; omit to keep the current key. */
  apiKey: z.string().trim().min(8).max(500).optional(),
  /** Required for `openai-compatible`; optional override for the others. */
  baseUrl: z.url().max(500).nullable().optional(),
  allowedModels: z.array(ModelId).min(1).max(50),
  enabled: z.boolean().default(true),
});
export type UpsertModelProviderRequest = z.infer<typeof UpsertModelProviderRequest>;

export const ProviderParams = z.object({ provider: ModelProviderKind.exclude(["mock"]) });

export const AllowedModel = z.object({
  provider: ModelProviderKind,
  modelId: z.string(),
  label: z.string(),
  /** The recommended default for new bots. */
  isDefault: z.boolean(),
  /** ADR-0187: it came by itself and no administrator has looked at the list since. Auto never picks it. */
  isNew: z.boolean().optional(),
});
export type AllowedModel = z.infer<typeof AllowedModel>;
export const AllowedModelList = z.object({ models: z.array(AllowedModel) });
export type AllowedModelList = z.infer<typeof AllowedModelList>;

export interface CatalogModel {
  id: string;
  label: string;
  hint: string;
  /** Pre-selected when the provider is first configured. */
  preselected: boolean;
}

export interface ProviderCatalogEntry {
  provider: ModelProviderKind;
  /** `subscription`: connect by signing in (device code), no key fields apply. */
  authMode: ProviderAuthMode;
  label: string;
  /** Short label for model pickers ("via …"). */
  shortLabel: string;
  description: string;
  defaultBaseUrl: string | null;
  baseUrlRequired: boolean;
  keyPlaceholder: string;
  keyUrl: string | null;
  models: CatalogModel[];
}

/** Default model for new bots (owner decision 5, 01-BUILD-SPEC). */
export const DEFAULT_MODEL = { provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;

/**
 * Where an installation starts: what Settings › Models shows before the first check, or always without a connection
 * (2026-12-30). The daily check adds what each provider really has (ADR-0187). Admins can also add any id.
 */
export const MODEL_PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = [
  {
    provider: "anthropic",
    authMode: "api_key",
    label: "Anthropic",
    shortLabel: "Anthropic",
    description: "Claude models, direct from Anthropic.",
    defaultBaseUrl: "https://api.anthropic.com",
    baseUrlRequired: false,
    keyPlaceholder: "sk-ant-…",
    keyUrl: "https://console.anthropic.com/settings/keys",
    models: [
      { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", hint: "Balanced", preselected: true },
      { id: "claude-opus-5-6", label: "Claude Opus 5.6", hint: "Most capable", preselected: true },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", hint: "Fastest, lowest cost", preselected: true },
      {
        id: "claude-sonnet-5-5",
        label: "Claude Sonnet 5.5",
        hint: "Balanced · recommended",
        preselected: true,
      },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", hint: "Previous Opus", preselected: true },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", hint: "Previous Haiku", preselected: true },
    ],
  },
  {
    provider: "openai",
    authMode: "api_key",
    label: "OpenAI",
    shortLabel: "OpenAI API",
    description: "GPT models through the OpenAI API.",
    defaultBaseUrl: "https://api.openai.com/v1",
    baseUrlRequired: false,
    keyPlaceholder: "sk-…",
    keyUrl: "https://platform.openai.com/api-keys",
    models: [
      { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", hint: "Most capable", preselected: false },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", hint: "Balanced", preselected: true },
      { id: "gpt-6-luna", label: "GPT-6 Luna", hint: "Fastest", preselected: true },
      { id: "gpt-5", label: "GPT-5", hint: "Previous generation", preselected: true },
      { id: "gpt-5-mini", label: "GPT-5 mini", hint: "Previous generation, fast", preselected: true },
      { id: "gpt-4.1", label: "GPT-4.1", hint: "Previous generation", preselected: false },
    ],
  },
  {
    provider: "openrouter",
    authMode: "api_key",
    label: "OpenRouter",
    shortLabel: "OpenRouter",
    description: "Hundreds of models behind one key.",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    baseUrlRequired: false,
    keyPlaceholder: "sk-or-…",
    keyUrl: "https://openrouter.ai/keys",
    models: [
      {
        id: "anthropic/claude-sonnet-5.5",
        label: "Claude Sonnet 5.5",
        hint: "via OpenRouter",
        preselected: true,
      },
      { id: "openai/gpt-5", label: "GPT-5", hint: "via OpenRouter", preselected: true },
    ],
  },
  {
    provider: "openai-compatible",
    authMode: "api_key",
    label: "OpenAI-compatible",
    shortLabel: "OpenAI-compatible",
    description: "Any server that speaks the OpenAI Chat Completions API (vLLM, Ollama, LiteLLM…).",
    defaultBaseUrl: null,
    baseUrlRequired: true,
    keyPlaceholder: "API key",
    keyUrl: null,
    models: [],
  },
  {
    provider: "openai-codex",
    authMode: "subscription",
    label: "ChatGPT subscription (Codex)",
    shortLabel: "ChatGPT subscription",
    description:
      "Your own ChatGPT plan, signed in through Codex. No API key; usage counts against your plan's Codex limits.",
    defaultBaseUrl: null,
    baseUrlRequired: false,
    keyPlaceholder: "",
    keyUrl: null,
    // Which ones a given account may use depends on its plan: the daily check asks the account itself.
    models: [
      { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", hint: "Most capable", preselected: false },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", hint: "Balanced", preselected: false },
      { id: "gpt-6-astra", label: "GPT-6 Astra", hint: "Codex default · recommended", preselected: true },
      { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", hint: "Balanced", preselected: true },
      { id: "gpt-5.6-luna", label: "GPT-5.6 Luna", hint: "Fastest", preselected: true },
      { id: "gpt-5.5", label: "GPT-5.5", hint: "Previous generation", preselected: false },
    ],
  },
];

/** Default model when a ChatGPT subscription is the only provider. */
export const DEFAULT_SUBSCRIPTION_MODEL = { provider: "openai-codex", modelId: "gpt-6-astra" } as const;

/** Deterministic, never-metered model used by E2E (served by infra/fake-model). */
export const MOCK_MODEL = { provider: "mock", modelId: "mock-1", label: "Mock model (E2E)" } as const;

export function catalogEntry(provider: ModelProviderKind): ProviderCatalogEntry | undefined {
  return MODEL_PROVIDER_CATALOG.find((p) => p.provider === provider);
}

export function providerShortLabel(provider: ModelProviderKind): string {
  if (provider === "mock") return "Mock";
  return catalogEntry(provider)?.shortLabel ?? provider;
}

export function modelLabel(provider: ModelProviderKind, modelId: string): string {
  if (provider === "mock" && modelId === MOCK_MODEL.modelId) return MOCK_MODEL.label;
  return (
    catalogEntry(provider)?.models.find((m) => m.id === modelId)?.label ??
    readableModelName(provider, modelId)
  );
}

// ---------------------------------------------------------------- bots runtime (OpenClaw cell)

/**
 * Why a running cell does not run its `ocw` channel. `restart_loop_breaker`: OpenClaw (2026.9.7+) saw 3 or more
 * unclean boots within 5 minutes (e.g. a starved Docker VM) and suppressed channel auto-start; the cell starts the
 * channel itself after a back-off.
 */
export const CellRuntimePauseReason = z.enum(["restart_loop_breaker"]);
export type CellRuntimePauseReason = z.infer<typeof CellRuntimePauseReason>;

export const CellRuntimePause = z.object({
  reason: CellRuntimePauseReason,
  /** Short operator detail (e.g. "6 unclean restarts within 5 min"); never secrets. */
  detail: z.string().max(300).nullable(),
  /** When the cell starts the channel itself; null when nothing is scheduled. */
  resumeAt: IsoDateTime.nullable(),
});
export type CellRuntimePause = z.infer<typeof CellRuntimePause>;

export const AgentCellStatus = z.object({
  /** MVP 0: one cell per organization; the cell id is the organization id. */
  cellId: Id,
  connected: z.boolean(),
  /** Open plugin WebSocket connections across API instances. */
  connections: z.number().int().nonnegative(),
  connectedAt: IsoDateTime.nullable(),
  lastSeenAt: IsoDateTime.nullable(),
  /** OCW_CELL_TOKEN / _FILE is set for the API (compose bootstrap). */
  envTokenConfigured: z.boolean(),
  /** A token created from the UI is active. */
  uiTokenCreatedAt: IsoDateTime.nullable(),
  /** Set while the cell is up but its channel is paused (never while connected). */
  paused: CellRuntimePause.extend({ since: IsoDateTime }).nullable(),
});
export type AgentCellStatus = z.infer<typeof AgentCellStatus>;

/** Returned ONCE by `POST /agent-cell/token`; only its SHA-256 is stored. */
export const RotateCellTokenResponse = z.object({ token: z.string(), createdAt: IsoDateTime });
export type RotateCellTokenResponse = z.infer<typeof RotateCellTokenResponse>;

// ---------------------------------------------------------------- subscription sign-in (device code)

/**
 * Sign-in flow of a subscription provider, run by the org's OpenClaw cell (OpenClaw owns the device
 * authorization, token storage and refresh). `starting` = asked the cell; `pending` = code ready, waiting
 * for the admin to approve it in their browser.
 */
export const ProviderAuthState = z.enum(["idle", "starting", "pending", "connected", "error"]);
export type ProviderAuthState = z.infer<typeof ProviderAuthState>;

export const ProviderAuthErrorCode = z.enum([
  /** The code expired before it was approved. */
  "expired",
  /** The account owner denied the request. */
  "denied",
  "cancelled",
  /** No OpenClaw cell is connected, or it stopped answering. */
  "cell_offline",
  /** The provider rejected device sign-in for this account/workspace. */
  "unsupported",
  "failed",
]);
export type ProviderAuthErrorCode = z.infer<typeof ProviderAuthErrorCode>;

export const ProviderAuthError = z.object({
  code: ProviderAuthErrorCode,
  /** Human-readable, never contains tokens or codes. */
  message: z.string().max(300),
});
export type ProviderAuthError = z.infer<typeof ProviderAuthError>;

/** `GET/POST/DELETE /api/v1/model-providers/:provider/auth` (admin only). */
export const ProviderAuthStatus = z.object({
  provider: SubscriptionProviderKind,
  state: ProviderAuthState,
  flowId: Id.nullable(),
  /** Where the admin approves the code (shown only while `pending`). */
  verificationUrl: z.string().nullable(),
  /** One-time code to type on the verification page (short-lived; only while `pending`). */
  userCode: z.string().nullable(),
  expiresAt: IsoDateTime.nullable(),
  startedAt: IsoDateTime.nullable(),
  error: ProviderAuthError.nullable(),
  /** Current connection (from the provider row), independent of any flow. */
  account: ProviderAccount.nullable(),
  /** Is an OpenClaw cell connected right now (sign-in needs one). */
  cellConnected: z.boolean(),
});
export type ProviderAuthStatus = z.infer<typeof ProviderAuthStatus>;

export const SubscriptionProviderParams = z.object({ provider: SubscriptionProviderKind });
