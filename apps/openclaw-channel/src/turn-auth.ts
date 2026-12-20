/**
 * 07.13.1.1.1 (D-04, D-05, D-08): after a bot's attempt failed or went silent, did the bot's provider refuse a credential?
 *
 * Read from OpenClaw's own auth state (`authFailuresSince`: profiles whose auth cooldown or disable started since the
 * attempt), never from reply text, so model output can never trigger a refresh or flip an account. A refused ChatGPT pool
 * profile (`openai:*`) gets plan 03's one forced refresh (`refreshAfterRefusal`, at most once per profile every 10 minutes);
 * Claude setup-tokens cannot be renewed, so an `anthropic` refusal is answered as refused. Never throws: anything that
 * fails or takes too long reads as `none` (the bridge keeps its usual retry path).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { CellAgent, CellSnapshot, PrivateEvent } from "./agent-channel-protocol.js";

export type TurnAuthVerdict =
  | { verdict: "none" }
  /** The provider refused these profiles and none was renewed (or renewal was not asked for). */
  | { verdict: "refused"; profiles: string[] }
  /** These refused ChatGPT profiles were renewed: the turn deserves one more attempt. */
  | { verdict: "refreshed"; profiles: string[] };

export type TurnAuth = {
  after(input: {
    agent: CellAgent;
    snapshot: CellSnapshot | undefined;
    /** Epoch ms when the attempt started (OpenClaw's `lastFailureAt` clock). */
    sinceMs: number;
    /** False after the turn's one auth retry: no further refresh. Default true. */
    refresh?: boolean;
  }): Promise<TurnAuthVerdict>;
  /**
   * A credential this turn renewed and the provider refused again: reported `needs_sign_in` / `auth_failed` (ChatGPT ids
   * only). Review HI-01: never a profile the turn did not renew.
   */
  reportAuthFailed(profileIds: readonly string[]): Promise<void>;
  /**
   * Review HI-01: profiles refused for the first time on the turn's one retry get their one forced refresh (D-05) in
   * the background; the turn does not wait and is not retried again. ChatGPT ids only. Never throws.
   */
  refreshLater?(profileIds: readonly string[]): void;
};

export const TURN_AUTH_TIMEOUT_MS = 2_000;
/** A forced refresh waits at most this long here; it carries on (and reports itself) in the background. */
export const TURN_AUTH_REFRESH_WAIT_MS = 30_000;

const CHATGPT_PREFIX = "openai:";

/**
 * Pure: the OpenClaw auth-store provider whose profiles serve this bot: a subscription bot's runtime provider (`openai`
 * for ChatGPT), `anthropic` for a Claude bot (pool tokens are `anthropic:*` profiles), otherwise null (no check).
 */
export function storeProviderFor(agent: CellAgent, snapshot: CellSnapshot | undefined): string | null {
  if (!snapshot) return null;
  const slash = agent.modelRef.indexOf("/");
  const providerId = slash > 0 ? agent.modelRef.slice(0, slash) : agent.model.providerId;
  const subscription = snapshot.subscriptions?.find((s) => s.id === providerId);
  if (subscription) return subscription.runtimeProvider;
  return providerId === "anthropic" ? "anthropic" : null;
}

const NONE: TurnAuthVerdict = { verdict: "none" };

/** Resolves `fallback` when `work` rejects or does not settle within `ms`. */
async function bounded<T>(work: () => Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve()
        .then(work)
        .catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createTurnAuth(opts: {
  /** Plan 03's driver: the provider's profiles with an auth refusal since `sinceMs`. */
  failuresSince(provider: string, sinceMs: number): Promise<string[]>;
  /** Plan 03's keep-alive: one forced refresh per refused ChatGPT profile; reports its own failures. */
  refreshAfterRefusal(profileIds: readonly string[]): Promise<{ refreshed: string[] }>;
  /** Plan 03's keep-alive: `needs_sign_in` / `auth_failed` for these profiles. */
  reportAuthFailed(profileIds: readonly string[]): Promise<void>;
  timeoutMs?: number;
  refreshWaitMs?: number;
}): TurnAuth {
  const timeoutMs = opts.timeoutMs ?? TURN_AUTH_TIMEOUT_MS;
  const refreshWaitMs = opts.refreshWaitMs ?? TURN_AUTH_REFRESH_WAIT_MS;

  async function after(input: Parameters<TurnAuth["after"]>[0]): Promise<TurnAuthVerdict> {
    const provider = storeProviderFor(input.agent, input.snapshot);
    if (!provider) return NONE;
    const read = await bounded(() => opts.failuresSince(provider, input.sinceMs), timeoutMs, null);
    if (!Array.isArray(read)) return NONE;
    const refused = [...new Set(read.filter((id): id is string => typeof id === "string" && id.length > 0))];
    if (refused.length === 0) return NONE;
    const chatgpt = refused.filter((id) => id.startsWith(CHATGPT_PREFIX));
    if (input.refresh === false || chatgpt.length === 0) return { verdict: "refused", profiles: refused };
    const renewal = await bounded(() => opts.refreshAfterRefusal(chatgpt), refreshWaitMs, null);
    const renewed = (renewal?.refreshed ?? []).filter((id) => chatgpt.includes(id));
    return renewed.length > 0
      ? { verdict: "refreshed", profiles: renewed }
      : { verdict: "refused", profiles: refused };
  }

  return {
    after: (input) => after(input).catch(() => NONE),
    async reportAuthFailed(profileIds) {
      const ids = profileIds.filter((id) => id.startsWith(CHATGPT_PREFIX));
      if (ids.length === 0) return;
      await opts.reportAuthFailed(ids).catch(() => undefined);
    },
    refreshLater(profileIds) {
      const ids = profileIds.filter((id) => id.startsWith(CHATGPT_PREFIX));
      if (ids.length === 0) return;
      void Promise.resolve()
        .then(() => opts.refreshAfterRefusal(ids))
        .catch(() => undefined);
    },
  };
}

const privateTurn = new AsyncLocalStorage<Readonly<PrivateEvent>>();

/** Local transport scope. No argument supplied by a model can create it. */
export function withPrivateTurn<T>(event: PrivateEvent, operation: () => Promise<T>): Promise<T> {
  return privateTurn.run(Object.freeze({ ...event }), operation);
}
export const currentPrivateEvent = () => privateTurn.getStore();

/** SDK callbacks can outlive their async context. Only re-enter a turn
 * from an authenticated active registration, never from a shared channel. */
export function inToolTurn<T>(turn: { privateEvent?: PrivateEvent }, call: () => Promise<T>): Promise<T> {
  const ambient = privateTurn.getStore();
  if (ambient && turn.privateEvent?.eventId !== ambient.eventId) throw new Error("Unrelated private turn");
  return turn.privateEvent ? withPrivateTurn(turn.privateEvent, call) : call();
}
export const isPrivateTurn = () => privateTurn.getStore() !== undefined;
const privateOnly = new Set(["/background/admit", "/background/result", "/subagents/result"]);
const helperPaths = new Set([
  "/subagents/result",
  "/tool-calls",
  "/web/search",
  "/web/read",
  "/search",
  "/search/recall",
  "/search/memory",
  "/connectors/call",
  "/http-requests",
  "/memory/read",
  "/memory/list",
]);
export function privateRequestHeaders(path: string, body: unknown): Record<string, string> | null {
  const event = privateTurn.getStore();
  const deny = () => {
    throw new Error("Private request is not bound to this turn");
  };
  if (!event) {
    if (privateOnly.has(path)) return deny();
    return null;
  }
  if (event.type === "agent.helper.v1" && /^\/tool-calls\/[a-f\d-]{36}\/result$/iu.test(path)) {
    return {
      "x-ocw-private-lane": event.laneId,
      "x-ocw-private-connection": event.connectionId,
      "x-ocw-private-event": event.eventId,
    };
  }
  if (!body || typeof body !== "object" || !("agentId" in body) || body.agentId !== event.agentId)
    return deny();
  const done = path === `/turns/${event.eventId}/done`;
  if (!done && (!("eventId" in body) || body.eventId !== event.eventId)) return deny();
  if (path === "/background/admit" || path === "/background/result") {
    if (
      !("laneId" in body) ||
      body.laneId !== event.laneId ||
      !("connectionId" in body) ||
      body.connectionId !== event.connectionId
    )
      return deny();
    if (path === "/background/result" && event.type !== "agent.background.v1") return deny();
  } else if (!done && (event.type !== "agent.helper.v1" || !helperPaths.has(path))) return deny();
  return { "x-ocw-private-lane": event.laneId, "x-ocw-private-connection": event.connectionId };
}
