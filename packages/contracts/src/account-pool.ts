import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import type { RuntimeId } from "./session-events";

/**
 * Phase 07.18 (D-02, D-13, ADR-0044): the organization's pool of Claude and ChatGPT subscription accounts.
 *
 * Imports only `zod`, `common` and `session-events`; nothing it imports may import it back.
 *
 * This file defines no schema that carries a token toward a browser, the audit log or a log line. The token schema
 * (`ClaudeSetupToken`) is reused only by the payloads that go to the device that runs a session (`SessionAccount` in
 * `device-link.ts`) and to the cell (`CellAccountPool` in `agent-channel.ts`), plus the admin's own add/replace request.
 */

/** Bounds shared by the API, the daemon, the plugin and the web. */
export const POOL_LIMITS = {
  labelMax: 120,
  weightMin: 1,
  weightMax: 100,
  accountsPerProvider: 20,
  slotsPerDevice: 10,
  switchesPerTurn: 3,
  defaultCooldownMs: 300_000,
  maxCooldownMs: 604_800_000,
  tokenMin: 20,
  tokenMax: 512,
  signInCodeTtlMs: 900_000,
} as const;

/**
 * 07.13.1.1.1 (D-06, D-07, D-08; ADR-0048): the one place the pool keep-alive's timings live. Every 6 h (jittered by up
 * to 45 min) the API asks each holder (the cell, each service device) to refresh the profiles and slots that expire
 * within 24 h or have not been refreshed for 3 days, through the provider's own refresh (no model call, no quota).
 * A transient failure is counted but never turns an account into "needs sign-in" (ADR-0048, review HI-05); Claude
 * setup-tokens cannot be refreshed, so admins are warned 30 and 7 days before their 365-day lifetime ends.
 */
export const POOL_KEEPALIVE = Object.freeze({
  tickCron: "17 */6 * * *",
  intervalMs: 21_600_000,
  jitterMs: 2_700_000,
  refreshWithinMs: 86_400_000,
  idleRefreshMs: 259_200_000,
  expiryWarnDays: Object.freeze([30, 7] as const),
  claudeTokenLifetimeDays: 365,
});

/** A label an admin types (e.g. the account's e-mail); never read from a device or a provider. */
export const PoolLabel = z.string().trim().min(1).max(POOL_LIMITS.labelMax);
export type PoolLabel = z.infer<typeof PoolLabel>;

const API_KEY_PREFIX = "sk-ant-api";

/**
 * A long-lived token made with `claude setup-token` (PD-22). An Anthropic API key (`sk-ant-api…`) is refused: org API
 * keys already live in Settings › Models.
 */
export const ClaudeSetupToken = z
  .string()
  .trim()
  .min(POOL_LIMITS.tokenMin)
  .max(POOL_LIMITS.tokenMax)
  .regex(/^sk-ant-[A-Za-z0-9_-]+$/, "A Claude setup-token starts with sk-ant-")
  .refine((t) => !t.startsWith(API_KEY_PREFIX), {
    message: "This is an API key. Add it in Settings › Models.",
  });
export type ClaudeSetupToken = z.infer<typeof ClaudeSetupToken>;

/** Why an account stopped serving (PD-23, PD-24). `auth_failed` means it needs a new sign-in, not a cooldown. */
export const PoolLimitReason = z.enum([
  "five_hour",
  "seven_day",
  "weekly_model",
  "usage_limit",
  "rate_limit",
  "billing",
  "auth_failed",
  "unknown",
]);
export type PoolLimitReason = z.infer<typeof PoolLimitReason>;

/**
 * The account limit a Claude subscription window names (07.18-19 R1.1, R1.2; 07.18.1 D-09): the one mapping the daemon
 * (an SDK `rate_limit_event`'s `rateLimitType`) and the model proxy (`anthropic-ratelimit-unified-representative-claim`)
 * share. Only the shared 5-hour / 7-day windows (and a per-model weekly one) take an account out; `overage` (the overage
 * pot) and `seven_day_overage_included` (a model's included allowance) are model or credit refusals, never an account
 * limit (null). A window this build does not know is `unknown`.
 */
export function poolLimitReasonOfWindow(type: unknown): PoolLimitReason | null {
  switch (type) {
    case "five_hour":
      return "five_hour";
    case "seven_day":
      return "seven_day";
    case "seven_day_opus":
    case "seven_day_sonnet":
      return "weekly_model";
    case "overage":
    case "seven_day_overage_included":
      return null;
    default:
      return "unknown";
  }
}

/** Why a device or cell sign-in ended without an account. */
export const PoolSignInErrorCode = z.enum([
  "expired",
  "denied",
  "cancelled",
  "device_offline",
  "runtime_too_old",
  "cell_offline",
  "unsupported",
  "failed",
]);
export type PoolSignInErrorCode = z.infer<typeof PoolSignInErrorCode>;

/** Usage windows as runtimes report them (Claude five-hour / seven-day / weekly model; Codex primary / secondary). */
export const AccountUsageWindowKind = z.enum([
  "five_hour",
  "seven_day",
  "weekly_model",
  "primary",
  "secondary",
  "other",
]);
export type AccountUsageWindowKind = z.infer<typeof AccountUsageWindowKind>;

export const AccountUsageWindow = z.object({
  kind: AccountUsageWindowKind,
  usedPercent: z.number().min(0).max(100).nullable(),
  resetsAt: IsoDateTime.nullable(),
});
export type AccountUsageWindow = z.infer<typeof AccountUsageWindow>;

/** The last usage a runtime reported for one account (D-09); never polled. */
export const AccountUsageSnapshot = z.object({
  windows: z.array(AccountUsageWindow).max(6),
  at: IsoDateTime,
});
export type AccountUsageSnapshot = z.infer<typeof AccountUsageSnapshot>;

// ---- providers, strategies, scopes (D-01, D-04, PD-18) ----

/** One pool per organization and provider: Claude (Pro/Max/Team) and ChatGPT (Plus/Pro/Business) accounts. */
export const PoolProvider = z.enum(["claude", "chatgpt"]);
export type PoolProvider = z.infer<typeof PoolProvider>;

/** The pool a Work Zone runtime draws from. */
export const POOL_PROVIDER_OF_RUNTIME: Readonly<Record<RuntimeId, PoolProvider>> = {
  "claude-code": "claude",
  codex: "chatgpt",
};

/** The stored strategy (D-04). Sticky per session: it picks only when a session starts or must change (D-05). */
export const PoolStrategy = z.enum(["failover", "round_robin", "weighted"]);
export type PoolStrategy = z.infer<typeof PoolStrategy>;

/** What an admin may choose: `fill_first` is the same as `failover` and is stored as it. */
export const PoolStrategyChoice = z.enum(["failover", "fill_first", "round_robin", "weighted"]);
export type PoolStrategyChoice = z.infer<typeof PoolStrategyChoice>;

export function normalizeStrategy(choice: PoolStrategyChoice): PoolStrategy {
  return choice === "fill_first" ? "failover" : choice;
}

/** User-facing strategy texts (Settings › Account pool, the new-session account line). */
export const POOL_STRATEGY_TEXT: Readonly<
  Record<PoolStrategy, { readonly label: string; readonly short: string; readonly description: string }>
> = {
  failover: {
    label: "Use one until its limit, then the next",
    short: "failover",
    description: "The first ready account in your order. The next one only while it cools down.",
  },
  round_robin: {
    label: "Round-robin",
    short: "round-robin",
    description: "The ready account used least recently.",
  },
  weighted: {
    label: "Weighted",
    short: "weighted",
    description: "Ready accounts in proportion to their weight.",
  },
};

/** OpenClaw has no weighted mode (PD-13). */
export const BOTS_WEIGHTED_NOTE = "Bots don't support weighted. They use round-robin.";

/**
 * Who a Claude token account serves (PD-18): `work_zone` keeps it out of the cell, `bots` out of the Work Zone. ChatGPT
 * kinds decide their consumer themselves (`device_slot` = that device's Work Zone, `cell_profile` = bots).
 */
export const PoolScope = z.enum(["all", "work_zone", "bots"]);
export type PoolScope = z.infer<typeof PoolScope>;

/**
 * Where the credential lives (D-02): sealed server-side, signed in on a device, or signed in inside the cell.
 *
 * `server_chatgpt` (07.18.1, D-03, D-08): a ChatGPT account signed in through the server's Sign in with ChatGPT flow,
 * sealed for the organization. The server is its only holder and refresher; it serves the Work Zone only through the
 * model proxy (ADR-0057).
 */
export const PoolAccountKind = z.enum(["token", "device_slot", "cell_profile", "server_chatgpt"]);
export type PoolAccountKind = z.infer<typeof PoolAccountKind>;

export const PoolAccountStatus = z.enum(["ready", "cooling", "needs_sign_in", "disabled"]);
export type PoolAccountStatus = z.infer<typeof PoolAccountStatus>;

/** 07.13.1.1.1 (D-05, D-07, D-08): why an account needs a new sign-in (set together with `needs_sign_in`). */
export const PoolCredentialReason = z.enum([
  /** The provider refused a turn right after a successful refresh (or the cell held the token out for auth). */
  "auth_failed",
  /** The holder's refresh failed for good (refresh token reused, invalidated or expired), or failed 3 times running. */
  "refresh_failed",
  /** The credential reached its expiry (a Claude setup-token after its lifetime). */
  "expired",
  /** The holder no longer has the sign-in (the slot's or profile's credentials are gone). */
  "signed_out",
  /**
   * 07.18.1 review pool WR-03: a server-held ChatGPT account's refresh came back without plan usage
   * (`chatgpt.tokens.use.direct`); it serves again only after Connect again with an account that allows it.
   */
  "plan_usage_disabled",
]);
export type PoolCredentialReason = z.infer<typeof PoolCredentialReason>;

/** Who added the row: an admin, a device owner's CLI (arrives disabled, PD-11), or the pre-07.18 bot sign-in (PD-12). */
export const PoolAccountOrigin = z.enum(["admin", "device_cli", "adopted"]);
export type PoolAccountOrigin = z.infer<typeof PoolAccountOrigin>;

// ---- DTOs (admins; no token, no secret id, no e-mail field: P1, P2) ----

export const PoolAccount = z.object({
  id: Id,
  provider: PoolProvider,
  kind: PoolAccountKind,
  label: z.string().max(POOL_LIMITS.labelMax),
  enabled: z.boolean(),
  priority: z.number().int().nonnegative(),
  weight: z.number().int().min(POOL_LIMITS.weightMin).max(POOL_LIMITS.weightMax),
  status: PoolAccountStatus,
  cooldownUntil: IsoDateTime.nullable(),
  limitReason: PoolLimitReason.nullable(),
  lastUsedAt: IsoDateTime.nullable(),
  usage: AccountUsageSnapshot.nullable(),
  planType: z.string().max(64).nullable(),
  origin: PoolAccountOrigin,
  /** The device a `device_slot` lives on; null for the other kinds. */
  device: z.object({ id: Id, name: z.string().max(200), online: z.boolean() }).nullable(),
  createdAt: IsoDateTime,
  // 07.13.1.1.1 (D-07, D-08): the account's real health. An older API omits these keys; read `undefined` as `null`.
  /** Why the account needs a new sign-in; null while it is usable. */
  needsSignInReason: PoolCredentialReason.nullable().optional(),
  /** When the credential expires (a Claude token's lifetime, a cell profile's stored expiry); null when unknown. */
  expiresAt: IsoDateTime.nullable().optional(),
  /** The last refresh that succeeded, as its holder reported it; null when never refreshed. */
  lastRefreshAt: IsoDateTime.nullable().optional(),
});
export type PoolAccount = z.infer<typeof PoolAccount>;

// ---- admin alerts (07.13.1.1.1 D-08; `provider.manage` holders only) ----

/** Why an account shows in the admins' alert banner. */
export const PoolAlertReason = z.enum(["needs_sign_in", "expires_soon", "expired"]);
export type PoolAlertReason = z.infer<typeof PoolAlertReason>;

/** One account an admin must act on (Settings › Account pool banner). No token, no e-mail field. */
export const PoolAlert = z.object({
  accountId: Id,
  provider: PoolProvider,
  kind: PoolAccountKind,
  label: z.string().max(POOL_LIMITS.labelMax),
  reason: PoolAlertReason,
  needsSignInReason: PoolCredentialReason.nullable(),
  expiresAt: IsoDateTime.nullable(),
  since: IsoDateTime,
});
export type PoolAlert = z.infer<typeof PoolAlert>;

export const PoolAlertList = z.object({
  alerts: z.array(PoolAlert).max(2 * POOL_LIMITS.accountsPerProvider),
});
export type PoolAlertList = z.infer<typeof PoolAlertList>;

/**
 * `account_pool.alert` on `user:<admin>` (durable; `provider.manage` holders only): ids and the reason only; the web
 * refetches the alert list. `resolved` = the account is usable again.
 */
export const PoolAlertEvent = z.strictObject({
  accountId: Id,
  provider: PoolProvider,
  reason: z.enum([...PoolAlertReason.options, "resolved"]),
});
export type PoolAlertEvent = z.infer<typeof PoolAlertEvent>;

export const PoolPolicy = z.object({
  provider: PoolProvider,
  strategy: PoolStrategy,
  scope: PoolScope,
  /** D-06: no usable account → the device's own login (default on), else the start is refused. */
  fallbackToDeviceLogin: z.boolean(),
  /** Null until an admin changed the default policy. */
  updatedAt: IsoDateTime.nullable(),
});
export type PoolPolicy = z.infer<typeof PoolPolicy>;

const ProviderPool = z.object({
  policy: PoolPolicy,
  accounts: z.array(PoolAccount).max(POOL_LIMITS.accountsPerProvider),
});

/** Settings › Account pool (D-10). */
export const AccountPoolView = z.object({
  claude: ProviderPool,
  chatgpt: ProviderPool,
  /** ADR-0156: something here (or an API key) can name the members' chats. Absent from an older server. */
  namesChats: z.boolean().optional(),
  /** ADR-0195: bots use the organization's Anthropic key, at its own address, and no Claude account of the pool. */
  claudeBotsUseKey: z.boolean().optional(),
});
export type AccountPoolView = z.infer<typeof AccountPoolView>;

/** Shown to admins while `namesChats` is false. */
export const CHATS_UNNAMED_TEXT =
  "Chats can't get an automatic name yet. Add a ChatGPT account for the Work Zone or for bots. Until then a chat is called by its first message, and it is named as soon as there is an account.";

// ---- admin requests (strict; `provider.manage` only, PD-19) ----

const PoolWeight = z.number().int().min(POOL_LIMITS.weightMin).max(POOL_LIMITS.weightMax);
const atLeastOneKey = (v: Record<string, unknown>) => Object.values(v).some((x) => x !== undefined);

export const AddClaudeTokenRequest = z.strictObject({ label: PoolLabel, token: ClaudeSetupToken });
export type AddClaudeTokenRequest = z.infer<typeof AddClaudeTokenRequest>;

export const UpdatePoolAccountRequest = z
  .strictObject({
    label: PoolLabel.optional(),
    enabled: z.boolean().optional(),
    weight: PoolWeight.optional(),
    /** Replace a token account's setup-token (sealed again; never echoed back). */
    token: ClaudeSetupToken.optional(),
  })
  .refine(atLeastOneKey, { message: "change at least one field" });
export type UpdatePoolAccountRequest = z.infer<typeof UpdatePoolAccountRequest>;

/** The full new order of one provider's accounts (priority = index). */
export const ReorderPoolRequest = z.strictObject({
  accountIds: z
    .array(Id)
    .min(1)
    .max(POOL_LIMITS.accountsPerProvider)
    .refine((ids) => new Set(ids).size === ids.length, { message: "each account once" }),
});
export type ReorderPoolRequest = z.infer<typeof ReorderPoolRequest>;

export const UpdatePoolPolicyRequest = z
  .strictObject({
    strategy: PoolStrategyChoice.optional(),
    scope: PoolScope.optional(),
    fallbackToDeviceLogin: z.boolean().optional(),
  })
  .refine(atLeastOneKey, { message: "change at least one field" });
export type UpdatePoolPolicyRequest = z.infer<typeof UpdatePoolPolicyRequest>;

// ---- Connect a Claude account from Settings (07.18-19 R3.1: the `claude setup-token` flow, run by the API) ----

/** How long a started Claude sign-in waits for its code (the PKCE verifier's lifetime in Redis). */
export const CLAUDE_SIGN_IN_TTL_S = 600;

/** Start: a new account, or (`accountId`) a new token for an existing token account. */
export const StartClaudeSignInRequest = z.strictObject({ accountId: Id.optional() });
export type StartClaudeSignInRequest = z.infer<typeof StartClaudeSignInRequest>;

/** What the admin opens: Anthropic's own sign-in page; the verifier and state never leave the server. */
export const ClaudeSignInStart = z.object({
  flowId: Id,
  authorizeUrl: z.url().max(2000),
  expiresAt: IsoDateTime,
});
export type ClaudeSignInStart = z.infer<typeof ClaudeSignInStart>;

/**
 * Complete: what Anthropic's page shows (`code#state`) or the address it ended on. `label` names a new account (not
 * used when the sign-in replaces a token). Answered with the `PoolAccount`; never the token.
 */
export const CompleteClaudeSignInRequest = z.strictObject({
  flowId: Id,
  code: z.string().trim().min(1).max(4096),
  label: PoolLabel.optional(),
});
export type CompleteClaudeSignInRequest = z.infer<typeof CompleteClaudeSignInRequest>;

/**
 * Sign a ChatGPT account in on a service device (a new Codex slot there). 07.13.1.1.1 (D-08): `accountId` signs this
 * live account in again (Reconnect); absent = a new account.
 */
export const StartDeviceSignInRequest = z.strictObject({
  deviceId: Id,
  label: PoolLabel,
  accountId: Id.optional(),
});
export type StartDeviceSignInRequest = z.infer<typeof StartDeviceSignInRequest>;

/**
 * Sign a ChatGPT account in inside the cell, for bots. 07.13.1.1.1 (D-08): `accountId` signs this live account in
 * again (Reconnect); absent = a new account.
 */
export const BotPoolSignIn = z.strictObject({ label: PoolLabel, accountId: Id.optional() });
export type BotPoolSignIn = z.infer<typeof BotPoolSignIn>;

// ---- Connect a ChatGPT account for the Work Zone (07.18.1 D-03, D-08: server-held, sealed for the organization) ----

/** How long a started server ChatGPT sign-in waits for its redirect (the PKCE verifier's lifetime in Redis). */
export const SERVER_CHATGPT_SIGN_IN_TTL_S = 600;

/**
 * Start: a new account, or (`accountId`) a new sign-in for an existing `server_chatgpt` account (Reconnect).
 * `redirectPort`: the loopback port the admin's browser lands on, as in a member's own Sign in with ChatGPT.
 */
export const StartServerChatgptSignInRequest = z.strictObject({
  accountId: Id.optional(),
  redirectPort: z.number().int().min(1024).max(65535).optional(),
});
export type StartServerChatgptSignInRequest = z.infer<typeof StartServerChatgptSignInRequest>;

/** What the admin opens: OpenAI's own sign-in page; the verifier and state never leave the server. */
export const ServerChatgptSignInStart = z.object({
  flowId: z.uuid(),
  authorizeUrl: z.url(),
  expiresAt: IsoDateTime,
});
export type ServerChatgptSignInStart = z.infer<typeof ServerChatgptSignInStart>;

/**
 * Complete: the address the sign-in ended on (`…?code=…&state=…`). `label` names a new account (not used when the
 * sign-in reconnects one). Answered with the `PoolAccount`; never a token.
 */
export const CompleteServerChatgptSignInRequest = z.strictObject({
  flowId: z.uuid(),
  redirectUrl: z.string().min(1).max(4096),
  label: PoolLabel.optional(),
});
export type CompleteServerChatgptSignInRequest = z.infer<typeof CompleteServerChatgptSignInRequest>;

// ---- device sign-ins (D-10) ----

export const DeviceSignInState = z.enum(["starting", "pending", "connected", "error"]);
export type DeviceSignInState = z.infer<typeof DeviceSignInState>;

/** One device sign-in as the admin who started it sees it; the user code is never audited (PD-20). */
export const DeviceSignIn = z.object({
  id: Id,
  deviceId: Id,
  label: z.string().max(POOL_LIMITS.labelMax),
  state: DeviceSignInState,
  verificationUrl: z.url().max(500).nullable(),
  userCode: z.string().max(32).nullable(),
  expiresAt: IsoDateTime.nullable(),
  error: z.object({ code: PoolSignInErrorCode, message: z.string().max(300) }).nullable(),
  accountId: Id.nullable(),
  startedAt: IsoDateTime,
});
export type DeviceSignIn = z.infer<typeof DeviceSignIn>;

export const AccountPoolErrorCode = z.enum([
  "api_key_not_allowed",
  "too_many_accounts",
  "not_a_service_device",
  /** 07.18-19 R3.2: a desktop device the admin may not use (`ocw-runtime account add codex` on it instead). */
  "device_not_allowed",
  "device_offline",
  "account_not_found",
  "sign_in_in_progress",
  "wrong_kind",
  "no_account",
  // 07.18-19 R3.1: Connect a Claude account.
  "sign_in_expired",
  "invalid_code",
  "state_mismatch",
  "label_required",
  "code_refused",
  "claude_unavailable",
  // 07.18.1 (D-08): Connect a ChatGPT account for the Work Zone (server-held).
  "signin_cancelled",
  "invalid_redirect",
  "plan_usage_disabled",
  "chatgpt_unavailable",
]);
export type AccountPoolErrorCode = z.infer<typeof AccountPoolErrorCode>;

// ---- members: previews and the session's account (labels only, D-11, PD-19) ----

/** Where a new session on a device would get its account. */
export const AccountSourcePreview = z.discriminatedUnion("source", [
  z.object({ source: z.literal("pool"), strategy: PoolStrategy, ready: z.number().int().nonnegative() }),
  z.object({ source: z.literal("device_login") }),
  z.object({ source: z.literal("none"), resetsAt: IsoDateTime.nullable() }),
  /** 07.18.1 (D-13): the pool could serve this runtime if the device's app supported the model proxy. */
  z.object({ source: z.literal("update_needed") }),
]);
export type AccountSourcePreview = z.infer<typeof AccountSourcePreview>;

export const AccountPoolPreview = z.object({
  "claude-code": AccountSourcePreview,
  codex: AccountSourcePreview,
});
export type AccountPoolPreview = z.infer<typeof AccountPoolPreview>;

// ---- one copy rule for every device surface (07.18.1 D-12, D-13) ----

/** A runtime the pool serves on this device. */
export const ORG_ACCOUNT_POOL_TEXT = "Org account pool";
/** The pool could serve this runtime, but the device's app is too old for the model proxy. */
export const UPDATE_FOR_POOL_TEXT = "Update Tandem on this device to use the account pool";
/** No pool account is ready and the device's own login is not a fallback. */
export const NO_POOL_ACCOUNT_TEXT = "No pool account is ready";
const DEVICE_LOGIN_TEXT = "This device's login";

/**
 * 07.18.1 (D-14, ADR-0057): the one sentence an admin sees next to the Claude pool in Settings › Account pool. It only
 * informs: it never blocks, gates or toggles anything.
 */
export const CLAUDE_POOL_TERMS_NOTE =
  "Anthropic's terms don't allow Claude subscriptions to be shared through a server like this one, so Anthropic may suspend these accounts without notice; your organization accepts that risk.";

/** The new-session dialog's account line. */
export function accountSourceLabel(preview: AccountSourcePreview): string {
  switch (preview.source) {
    case "pool":
      return `Account: pool (${POOL_STRATEGY_TEXT[preview.strategy].short})`;
    case "device_login":
      return DEVICE_LOGIN_TEXT;
    case "none":
      return NO_POOL_ACCOUNT_TEXT;
    case "update_needed":
      return UPDATE_FOR_POOL_TEXT;
  }
}

/** Where a runtime on a device would get its account, as every device surface says it (D-12). */
export type RuntimeAccountState =
  | "not_installed"
  | "sandbox_unavailable"
  | "pool"
  | "own_login"
  | "update_needed"
  | "sign_in_needed"
  | "no_account";

/**
 * The single rule every device surface uses (D-12): the device's own report (`installed`, `loggedIn`; structural, so
 * this file keeps its import rule) and the server's preview for that runtime. Installation and execution readiness take precedence over the server's
 * answer (pool, update needed, no account); without one (an older API), the device's own login decides as before.
 */
export function runtimeAccountState(
  info: { installed: boolean; loggedIn: boolean; unavailable?: "sandbox_unavailable" } | undefined,
  source: AccountSourcePreview | undefined,
): RuntimeAccountState {
  if (!info?.installed) return "not_installed";
  if (info.unavailable) return info.unavailable;
  switch (source?.source) {
    case "pool":
      return "pool";
    case "update_needed":
      return "update_needed";
    case "none":
      return "no_account";
    default:
      return info.loggedIn ? "own_login" : "sign_in_needed";
  }
}

const RUNTIME_ACCOUNT_STATE_TEXT: Readonly<Record<RuntimeAccountState, string>> = {
  not_installed: "not installed",
  sandbox_unavailable: "Codex sandbox unavailable",
  pool: ORG_ACCOUNT_POOL_TEXT,
  own_login: DEVICE_LOGIN_TEXT,
  update_needed: UPDATE_FOR_POOL_TEXT,
  sign_in_needed: "sign in needed",
  no_account: NO_POOL_ACCOUNT_TEXT,
};

/** The state in words (D-13). */
export function runtimeAccountStateText(state: RuntimeAccountState): string {
  return RUNTIME_ACCOUNT_STATE_TEXT[state];
}

/** A session can start only on the pool or the device's own login. */
export function runtimeCanStart(state: RuntimeAccountState): boolean {
  return state === "pool" || state === "own_login";
}

/** The pool account a session runs on, as every viewer of the session sees it (label only). */
export const SessionPoolAccountRef = z.object({
  id: Id,
  label: z.string().max(POOL_LIMITS.labelMax),
  provider: PoolProvider,
});
export type SessionPoolAccountRef = z.infer<typeof SessionPoolAccountRef>;

/**
 * Whether bots get Claude setup-tokens through the cell (A-05). When the probe in 07.18-07 fails, plan 14 sets it to
 * false: the API then sends no Claude tokens to the cell and Settings says "Bots use the Anthropic API key".
 */
export const CELL_CLAUDE_TOKENS: boolean = true;

// ---- the switch line (D-08, PD-14) ----

export const AccountSwitchReason = z.enum(["limit", "unavailable"]);
export type AccountSwitchReason = z.infer<typeof AccountSwitchReason>;

const DEVICE_LOGIN = "this device's login";
const cutLabel = (label: string) => label.trim().slice(0, POOL_LIMITS.labelMax);

/**
 * The session timeline's switch line: "Switched to account B: A reached its limit until 15:40". A null label is the
 * device's own login; `formatTime` renders the ISO reset time in the viewer's locale.
 */
export function accountSwitchedSentence(
  e: { fromLabel: string | null; toLabel: string | null; reason: AccountSwitchReason; until: string | null },
  formatTime: (iso: string) => string,
): string {
  const to =
    e.toLabel === null ? `Switched to ${DEVICE_LOGIN}` : `Switched to account ${cutLabel(e.toLabel)}`;
  const from = e.fromLabel === null ? DEVICE_LOGIN : cutLabel(e.fromLabel);
  if (e.reason === "unavailable") return `${to}: ${from} is no longer available`;
  const until = e.until === null ? "" : ` until ${formatTime(e.until)}`;
  return `${to}: ${from} reached its limit${until}`;
}
