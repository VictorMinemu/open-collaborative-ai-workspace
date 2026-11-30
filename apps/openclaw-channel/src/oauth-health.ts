import type { CellOAuthHealth, CellOAuthRefreshCode } from "./agent-channel-protocol.js";
import type { EventStreamLogger } from "./event-stream.js";
import type { PluginRuntimeLike } from "./openclaw-port.js";

/**
 * 07.13.1.1.1 (D-05, D-06, D-08): the health of the ChatGPT pool profiles OpenClaw holds in the shared `main` auth
 * store, and OpenClaw's own forced refresh of one of them. Ids, states, codes and stored expiries only: a token never
 * leaves this module, and no error text either (an error is reduced to a closed `CellOAuthRefreshCode`).
 *
 * Every OpenClaw string and shape used here was read from the pinned 2026.9.7 image and is pinned by
 * `testing/fixtures/openclaw-2026.9.7-oauth.json` (file and line per entry). Re-check it on every OpenClaw bump.
 */

/** ChatGPT sign-ins live in OpenClaw's `openai` store provider (`openai:pool-<accountId>` or `openai:<email>`). */
export const CHATGPT_PROFILE_PREFIX = "openai:";
const CHATGPT_STORE_PROVIDER = "openai";
const PROFILE_ID_MAX = 120;

/**
 * OpenClaw's inert refresh marker (`dist/credential-state-BkcsouDD.mjs:6`): while a refresh owner holds a profile, its
 * `access` and `refresh` are `<prefix><claim>:access:<digest>` / `…:refresh:…` (pending); an owner that failed leaves
 * `…:failed:access:…` / `…:failed:refresh:…` and never restores the single-use refresh token (l.78-85).
 */
export const OPENCLAW_REFRESH_FENCE_PREFIX = "openclaw-oauth-refresh-fence:v1:";
const FAILED_FENCE_MARK = ":failed:";

/** OpenClaw's failure reasons that mean the credential itself was refused (the set `authRefused` uses). */
const AUTH_FAILURE_REASONS = new Set(["auth", "auth_permanent"]);

const AGENT_RUNTIME_MODULE = "openclaw/plugin-sdk/agent-runtime";
const PROVIDER_AUTH_MODULE = "openclaw/plugin-sdk/provider-auth";

type AgentRuntimeModule = typeof import("openclaw/plugin-sdk/agent-runtime");
type ProviderAuthModule = typeof import("openclaw/plugin-sdk/provider-auth");

/** One profile as the store holds it now: its stored expiry (ISO) and whether it can be used. Never a token. */
export type OAuthProfileState = { profileId: string; expiresAt: string | null; usable: boolean };

/** What the keep-alive and the bridge need from OpenClaw. Real: `createOpenClawOAuthHealth`. Tests: fakes. */
export interface OAuthHealthDriver {
  /** The ChatGPT OAuth profiles in the shared store, read-only. */
  profiles(): Promise<OAuthProfileState[]>;
  /**
   * OpenClaw's own forced refresh of one profile; the access token it returns is dropped at once. Never throws. Takes no
   * abort signal on purpose (review HI-06): a refresh cut mid-exchange leaves OpenClaw's failed fence.
   */
  refresh(profileId: string): Promise<CellOAuthHealth>;
  /**
   * The verdict the stored credential gives without any network (`missing`, a failed or pending fence), or null when
   * only a real refresh can tell. The keep-alive asks this first, so it probes the token host only for profiles it
   * would actually refresh. Optional (absent: every listed profile is a refresh candidate). Never throws.
   */
  precheck?(profileId: string): Promise<CellOAuthHealth | null>;
  /** Clears that profile's auth cooldown / disable window; false when there was nothing to clear. Never throws. */
  clearAuthCooldown(profileId: string): Promise<boolean>;
  /** Profile ids of `provider` with an `auth` / `auth_permanent` failure at or after `sinceMs`. Never throws. */
  authFailuresSince(provider: string, sinceMs: number): Promise<string[]>;
}

/** Pure: an id the cell may refresh as a ChatGPT pool profile (`openai:` prefix, at most 120 characters). */
export function isChatgptProfileId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.length > CHATGPT_PROFILE_PREFIX.length &&
    id.length <= PROFILE_ID_MAX &&
    id.startsWith(CHATGPT_PROFILE_PREFIX)
  );
}

function fenceField(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(OPENCLAW_REFRESH_FENCE_PREFIX);
}

/** Pure: the stored credential's `access` or `refresh` is an OpenClaw refresh-fence marker (pending or failed). */
export function isRefreshFence(cred: unknown): boolean {
  if (!cred || typeof cred !== "object") return false;
  const c = cred as Record<string, unknown>;
  return fenceField(c.access) || fenceField(c.refresh);
}

/** Pure: a fence whose owner failed (terminal: the single-use refresh token is gone). */
export function isFailedFence(cred: unknown): boolean {
  if (!cred || typeof cred !== "object") return false;
  const c = cred as Record<string, unknown>;
  return [c.access, c.refresh].some((v) => fenceField(v) && v.includes(FAILED_FENCE_MARK));
}

/**
 * Pure (review HI-04): whether a stored OAuth credential is a sign-in. A FAILED fence is not (only a new sign-in brings
 * it back); a PENDING fence is a refresh in flight (OCW's forced one or OpenClaw's own lazy one before expiry) and still
 * a sign-in, so a cell sync that lands inside that window never reports the account signed out.
 */
export function isUsableCredential(cred: unknown): boolean {
  if (!cred || typeof cred !== "object") return false;
  if (isRefreshFence(cred)) return !isFailedFence(cred);
  const c = cred as Record<string, unknown>;
  return Boolean(c.refresh || c.access);
}

/**
 * Pure: OpenClaw's stored access-token expiry (`expires`, epoch ms) as ISO, or null when absent, invalid (OpenClaw's
 * own bounds, `resolveTokenExpiryState`) or a fence (whose `expires: 1` is a marker, not a date).
 */
export function storedExpiresAt(cred: unknown): string | null {
  if (!cred || typeof cred !== "object" || isRefreshFence(cred)) return null;
  const expires = (cred as { expires?: unknown }).expires;
  if (typeof expires !== "number" || !Number.isFinite(expires) || expires <= 0 || expires > 864e13)
    return null;
  return new Date(expires).toISOString();
}

// ---------------------------------------------------------------- refresh errors

export type RefreshErrorClass = { state: "needs_sign_in" | "transient"; code: CellOAuthRefreshCode };

/**
 * OpenClaw's structured refresh-failure reasons (`OAuthRefreshFailureError.reason`, oauth-refresh-failure l.95-107,
 * 233-246; the token endpoint's `TOKEN_FAILURE_REASON_BY_CODE`, openai-chatgpt-oauth-token l.21-27), all terminal.
 */
const TERMINAL_REASONS: Record<string, CellOAuthRefreshCode> = {
  refresh_token_reused: "refresh_token_reused",
  expired: "refresh_token_expired",
  refresh_token_expired: "refresh_token_expired",
  token_invalidated: "refresh_token_invalidated",
  refresh_token_invalidated: "refresh_token_invalidated",
  invalid_grant: "invalid_grant",
  invalid_refresh_token: "invalid_grant",
  sign_in_again: "unauthorized",
  revoked: "unauthorized",
};

/** The same codes as they appear in the message (`code=<code>` of the diagnostic, oauth-flow l.46-52). */
const TERMINAL_TEXT: Array<[CellOAuthRefreshCode, readonly string[]]> = [
  ["refresh_token_reused", ["refresh_token_reused"]],
  ["refresh_token_invalidated", ["refresh_token_invalidated", "token_invalidated"]],
  ["refresh_token_expired", ["refresh_token_expired"]],
  ["invalid_grant", ["invalid_grant", "invalid_refresh_token", "invalid refresh token"]],
];

const TIMEOUT_NAMES = new Set(["AbortError", "TimeoutError"]);
const TIMEOUT_TEXT = /\btimed out\b|\bETIMEDOUT\b|\baborted\b|\bUND_ERR_[A-Z_]*TIMEOUT\b/i;
const NETWORK_TEXT =
  /\bECONNRESET\b|\bECONNREFUSED\b|\bECONNABORTED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bENETUNREACH\b|\bEHOSTUNREACH\b|\bEPIPE\b|\bUND_ERR_[A-Z_]+\b|socket hang up|fetch failed|network error/i;

type ErrorFacts = {
  texts: string[];
  reasons: string[];
  statuses: number[];
  codes: string[];
  names: string[];
};

function collectFacts(value: unknown, facts: ErrorFacts, seen: Set<unknown>, depth: number): void {
  if (!value || typeof value !== "object" || seen.has(value) || depth > 8) return;
  seen.add(value);
  const e = value as Record<string, unknown>;
  if (typeof e.message === "string") facts.texts.push(e.message);
  if (typeof e.name === "string") facts.names.push(e.name);
  if (typeof e.reason === "string") facts.reasons.push(e.reason);
  if (typeof e.status === "number") facts.statuses.push(e.status);
  if (typeof e.code === "string") facts.codes.push(e.code);
  const presentation = e.oauthRefreshFailure;
  if (presentation && typeof presentation === "object") {
    const p = presentation as Record<string, unknown>;
    if (typeof p.reason === "string") facts.reasons.push(p.reason);
    if (typeof p.status === "number") facts.statuses.push(p.status);
  }
  if (Array.isArray(e.errors)) for (const inner of e.errors) collectFacts(inner, facts, seen, depth + 1);
  collectFacts(e.cause, facts, seen, depth + 1);
}

/**
 * Pure: the closed code of a forced-refresh failure. Terminal (`needs_sign_in`): a reused / invalidated / expired
 * refresh token, an invalid grant, a revoked sign-in or an HTTP 401/403 from the token endpoint. Everything else is
 * `transient`: timeouts and aborts, network errors, 5xx, and anything unrecognised. Only the state and the code come
 * out; the message (which may quote provider text) never does.
 */
export function classifyRefreshError(error: unknown): RefreshErrorClass {
  const facts: ErrorFacts = { texts: [], reasons: [], statuses: [], codes: [], names: [] };
  collectFacts(error, facts, new Set(), 0);
  for (const reason of facts.reasons) {
    const code = TERMINAL_REASONS[reason];
    if (code) return { state: "needs_sign_in", code };
  }
  const text = facts.texts.join("\n");
  const lower = text.toLowerCase();
  for (const [code, signals] of TERMINAL_TEXT) {
    if (signals.some((s) => lower.includes(s))) return { state: "needs_sign_in", code };
  }
  if (facts.statuses.some((s) => s === 401 || s === 403) || /\bHTTP 40[13]\b/.test(text)) {
    return { state: "needs_sign_in", code: "unauthorized" };
  }
  if (facts.statuses.some((s) => s >= 500 && s <= 599) || /\bHTTP 5\d\d\b/.test(text)) {
    return { state: "transient", code: "server_error" };
  }
  if (
    facts.names.some((n) => TIMEOUT_NAMES.has(n)) ||
    facts.codes.some((c) => TIMEOUT_TEXT.test(c)) ||
    TIMEOUT_TEXT.test(text)
  ) {
    return { state: "transient", code: "timeout" };
  }
  if (facts.codes.some((c) => NETWORK_TEXT.test(c)) || NETWORK_TEXT.test(text)) {
    return { state: "transient", code: "network" };
  }
  return { state: "transient", code: "unknown" };
}

// ---------------------------------------------------------------- the driver over OpenClaw

type StoreLike = {
  profiles?: Record<string, Record<string, unknown> | undefined>;
  usageStats?: Record<string, Record<string, unknown> | undefined>;
};

/**
 * The driver over the pinned OpenClaw 2026.9.7 plugin SDK, on the shared `main` store the sign-ins use:
 * `agent-runtime`'s `ensureAuthProfileStore` + `resolveApiKeyForProfile({ …, forceRefresh: true })` (OpenClaw's own
 * refresh queue, lock and fences: `dist/oauth-D4axwyla.mjs:1112`, the "use as is" shortcut skipped at l.835) and
 * `provider-auth`'s `updateAuthProfileStoreWithLock` for the usage stats. There is no SDK helper that clears an auth
 * cooldown before it ends (only `clearExpiredCooldowns`), hence the locked update after a successful refresh.
 */
export function createOpenClawOAuthHealth(opts: {
  runtime: PluginRuntimeLike;
  log?: EventStreamLogger;
  /** Test seam: module loader (defaults to dynamic import of the OpenClaw SDK subpaths). */
  load?: (specifier: string) => Promise<unknown>;
}): OAuthHealthDriver {
  const { runtime } = opts;
  const log = opts.log ?? {};
  // Literal specifiers: OpenClaw's plugin loader only aliases `openclaw/plugin-sdk/*` it can see statically.
  const load =
    opts.load ??
    ((specifier: string) =>
      specifier === AGENT_RUNTIME_MODULE
        ? import("openclaw/plugin-sdk/agent-runtime")
        : import("openclaw/plugin-sdk/provider-auth"));
  const agentRuntime = () => load(AGENT_RUNTIME_MODULE) as Promise<AgentRuntimeModule>;
  const providerAuth = () => load(PROVIDER_AUTH_MODULE) as Promise<ProviderAuthModule>;

  /** The shared store, read-only (as openclaw-auth.ts reads it). */
  function readStore(): StoreLike {
    if (!runtime.modelAuth) throw new Error("OpenClaw runtime has no modelAuth (needs >= 2026.9.7)");
    return (runtime.modelAuth.ensureAuthProfileStore(undefined, {
      readOnly: true,
      allowKeychainPrompt: false,
    }) ?? {}) as StoreLike;
  }

  function answer(
    profileId: string,
    state: CellOAuthHealth["state"],
    code: CellOAuthRefreshCode | null,
    expiresAt: string | null = null,
  ): CellOAuthHealth {
    return { profileId, state, expiresAt, code };
  }

  /** The profile's stored expiry from a fresh read of the store; null when it cannot be read. */
  function expiryAfter(rt: AgentRuntimeModule | null, profileId: string): string | null {
    return storedExpiresAt(storedAfter(rt, profileId));
  }

  /** The profile's stored credential from a fresh read of the store; undefined when it cannot be read. */
  function storedAfter(
    rt: AgentRuntimeModule | null,
    profileId: string,
  ): Record<string, unknown> | undefined {
    if (!rt) return undefined;
    try {
      const store = rt.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false }) as StoreLike;
      return store?.profiles?.[profileId];
    } catch {
      return undefined;
    }
  }

  /**
   * A transient failure, unless OpenClaw already gave the credential up: 2026.9.7 leaves its failed fence behind when a
   * refresh throws (seen in the pinned image with no network), and only a new sign-in brings that profile back.
   */
  function transientAfter(
    rt: AgentRuntimeModule | null,
    profileId: string,
    code: CellOAuthRefreshCode,
  ): CellOAuthHealth {
    const after = storedAfter(rt, profileId);
    if (after && isRefreshFence(after) && isFailedFence(after))
      return answer(profileId, "needs_sign_in", "fenced");
    return answer(profileId, "transient", code, storedExpiresAt(after));
  }

  /**
   * What the stored credential alone says, with no network: a profile OpenClaw does not hold is `needs_sign_in` /
   * `missing`; a failed fence is `needs_sign_in` / `fenced` (only a new sign-in helps); a pending fence is a refresh in
   * flight (or an owner that died), reported `transient` / `fenced`. Null: a real refresh is needed to know.
   */
  function storeVerdict(
    profileId: string,
    cred: Record<string, unknown> | undefined,
  ): CellOAuthHealth | null {
    if (cred?.type !== "oauth" || cred.provider !== CHATGPT_STORE_PROVIDER) {
      return answer(profileId, "needs_sign_in", "missing");
    }
    if (isRefreshFence(cred)) {
      return answer(profileId, isFailedFence(cred) ? "needs_sign_in" : "transient", "fenced");
    }
    return null;
  }

  return {
    async profiles() {
      const store = readStore();
      const out: OAuthProfileState[] = [];
      for (const [profileId, cred] of Object.entries(store.profiles ?? {})) {
        if (cred?.type !== "oauth" || cred.provider !== CHATGPT_STORE_PROVIDER) continue;
        out.push({
          profileId,
          expiresAt: storedExpiresAt(cred),
          usable: isUsableCredential(cred),
        });
      }
      return out;
    },

    async precheck(profileId) {
      if (!isChatgptProfileId(profileId)) return answer(profileId, "needs_sign_in", "missing");
      try {
        const rt = await agentRuntime();
        const store = rt.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        return storeVerdict(profileId, (store as StoreLike)?.profiles?.[profileId]);
      } catch {
        // Unreadable here: the refresh path decides (and classifies) it.
        return null;
      }
    },

    async refresh(profileId) {
      if (!isChatgptProfileId(profileId)) return answer(profileId, "needs_sign_in", "missing");
      let rt: AgentRuntimeModule | null = null;
      try {
        rt = await agentRuntime();
        const store = rt.ensureAuthProfileStore(undefined, { allowKeychainPrompt: false });
        const verdict = storeVerdict(profileId, (store as StoreLike)?.profiles?.[profileId]);
        if (verdict) return verdict;
        // OpenClaw's own refresh. The access token it answers is never kept: only whether it resolved.
        const renewed =
          (await rt.resolveApiKeyForProfile({
            cfg: runtime.config.current(),
            store,
            profileId,
            forceRefresh: true,
          })) != null;
        if (!renewed) return answer(profileId, "needs_sign_in", "missing");
        return answer(profileId, "ok", null, expiryAfter(rt, profileId));
      } catch (error) {
        const c: RefreshErrorClass = classifyRefreshError(error);
        const result =
          c.state === "transient"
            ? transientAfter(rt, profileId, c.code)
            : answer(profileId, c.state, c.code);
        log.info?.(`account pool: refreshing ${profileId} failed (${result.state}, ${result.code})`);
        return result;
      }
    },

    async clearAuthCooldown(profileId) {
      let changed = false;
      try {
        const auth = await providerAuth();
        const result = await auth.updateAuthProfileStoreWithLock({
          updater: (store) => {
            const stats = store.usageStats?.[profileId];
            if (!stats || typeof stats !== "object") return false;
            const next: Record<string, unknown> = { ...stats };
            if (next.cooldownReason === "auth") {
              delete next.cooldownUntil;
              delete next.cooldownReason;
              changed = true;
            }
            if (next.disabledReason === "auth_permanent") {
              delete next.disabledUntil;
              delete next.disabledReason;
              changed = true;
            }
            if (!changed) return false;
            store.usageStats = { ...store.usageStats, [profileId]: next };
            return true;
          },
        });
        if (result === null) {
          log.warn?.(
            `account pool: auth cooldown of ${profileId} not cleared (OpenClaw's auth store is busy)`,
          );
          return false;
        }
        return changed;
      } catch {
        log.warn?.(`account pool: auth cooldown of ${profileId} not cleared`);
        return false;
      }
    },

    async authFailuresSince(provider, sinceMs) {
      let store: StoreLike;
      try {
        store = readStore();
      } catch {
        return [];
      }
      const out: string[] = [];
      for (const [profileId, stats] of Object.entries(store.usageStats ?? {})) {
        if (!stats || typeof stats !== "object") continue;
        const cred = store.profiles?.[profileId];
        const owner = typeof cred?.provider === "string" ? cred.provider : profileId.split(":")[0];
        if (owner !== provider) continue;
        const at = stats.lastFailureAt;
        if (typeof at !== "number" || !Number.isFinite(at) || at < sinceMs) continue;
        if (
          AUTH_FAILURE_REASONS.has(String(stats.cooldownReason)) ||
          AUTH_FAILURE_REASONS.has(String(stats.disabledReason))
        ) {
          out.push(profileId);
        }
      }
      return out;
    },
  };
}
