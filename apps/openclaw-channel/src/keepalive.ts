import {
  type AccountPoolKeepAliveEvent,
  type AgentChannelPoolHealthReport,
  CellOAuthHealth,
} from "./agent-channel-protocol.js";
import type { EventStreamLogger } from "./event-stream.js";
import { isChatgptProfileId, type OAuthHealthDriver } from "./oauth-health.js";

/**
 * 07.13.1.1.1 (D-06): the cell's side of the pool keep-alive. The API's `account_pool.keepalive.v1` lists the ChatGPT
 * pool profiles that are close to expiry or idle; each is refreshed through OpenClaw's own forced refresh (its refresh
 * queue, lock and fences, so there is no rotation race with OpenClaw's on-use refreshes), one at a time, and the result
 * goes back in one `POST /pool-health { claude: [], chatgpt }`.
 *
 * Bounded: only the `openai:` ids the API listed, at most 20 (`POOL_LIMITS.accountsPerProvider`), 60 s per profile, one
 * run at a time (a command arriving during a run is queued once, a further one is dropped: the next 6 h tick repeats
 * it). Every refresh of this module goes through one queue, so the same profile is never refreshed twice at once.
 *
 * Ids, states, codes and stored expiries only: the driver's answer is cut down to the contract's four fields, and no
 * error text is ever logged or reported (the access token a refresh produced never leaves the driver).
 */

/** Mirror of `POOL_LIMITS.accountsPerProvider` (packages/contracts account-pool.ts). */
export const KEEPALIVE_PROFILE_CAP = 20;
export const KEEPALIVE_TIMEOUT_MS = 60_000;
/** D-05: OpenClaw's forced refresh runs at most once per refused profile in this window. */
export const FORCED_REFRESH_WINDOW_MS = 10 * 60_000;

type Report = (body: AgentChannelPoolHealthReport) => Promise<void>;

export type CellKeepAlive = {
  /** Runs one keep-alive command; never throws. Resolves when its run ended (or at once when ignored / dropped). */
  handle(event: AccountPoolKeepAliveEvent): Promise<void>;
  /**
   * D-05: after the provider refused ChatGPT pool profiles, forces one refresh per profile (at most once per profile per
   * 10 minutes), clears a renewed profile's auth cooldown so the retried turn is not held out, and reports every non-ok
   * result at once (terminal and transient). Answers which profiles were renewed and which failed. Never throws.
   */
  refreshAfterRefusal(profileIds: readonly string[]): Promise<RefusalRefresh>;
  /**
   * D-05, D-08: the provider refused these ChatGPT profiles again right after a renewal: reports them
   * `needs_sign_in` / `auth_failed` (with OpenClaw's stored expiry). No refresh. Never throws.
   */
  reportAuthFailed(profileIds: readonly string[]): Promise<void>;
};

export type RefusalRefresh = { refreshed: string[]; failed: CellOAuthHealth[] };

/** The ChatGPT sign-in's token host: OpenClaw's forced refresh calls it. */
export const CHATGPT_TOKEN_ORIGIN = "https://auth.openai.com/";
export const REACHABILITY_TIMEOUT_MS = 5_000;

/**
 * Whether the token host answers at all (any HTTP status counts; only a network error or a timeout does not). OpenClaw
 * 2026.9.7 leaves a credential dead until a new sign-in after ANY failed refresh, a DNS error included, so a keep-alive
 * never asks for a refresh it cannot finish. No credential is sent: a bare HEAD of the origin.
 */
export async function tokenHostReachable(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = REACHABILITY_TIMEOUT_MS,
): Promise<boolean> {
  try {
    await fetchImpl(CHATGPT_TOKEN_ORIGIN, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return true;
  } catch {
    return false;
  }
}

export function createCellKeepAlive(opts: {
  health: OAuthHealthDriver;
  report: Report;
  log?: EventStreamLogger;
  timeoutMs?: number;
  now?: () => number;
  /** Checked once before a keep-alive run's forced refreshes; absent = assume reachable (tests). */
  reachable?: () => Promise<boolean>;
}): CellKeepAlive {
  const timeoutMs = opts.timeoutMs ?? KEEPALIVE_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? {};

  // One queue for every refresh this module asks for.
  let tail: Promise<unknown> = Promise.resolve();
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  }

  /** Cuts the driver's answer down to the contract; anything outside it is a transient unknown. */
  function sanitize(profileId: string, answer: unknown): CellOAuthHealth {
    const a = (answer ?? {}) as Record<string, unknown>;
    const parsed = CellOAuthHealth.safeParse({
      profileId,
      state: a.state,
      expiresAt: a.expiresAt ?? null,
      code: a.code ?? null,
    });
    return parsed.success ? parsed.data : transient(profileId, "unknown");
  }

  function transient(profileId: string, code: "timeout" | "unknown"): CellOAuthHealth {
    return { profileId, state: "transient", expiresAt: null, code };
  }

  /** One forced refresh through the shared queue, cut at `timeoutMs`. Never throws. */
  function refreshOne(profileId: string): Promise<CellOAuthHealth> {
    return exclusive(async () => {
      const abort = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<CellOAuthHealth>((resolve) => {
        timer = setTimeout(() => {
          abort.abort();
          resolve(transient(profileId, "timeout"));
        }, timeoutMs);
      });
      try {
        const refreshed = Promise.resolve()
          .then(() => opts.health.refresh(profileId, abort.signal))
          .then(
            (answer) => sanitize(profileId, answer),
            () => transient(profileId, "unknown"),
          );
        return await Promise.race([refreshed, timedOut]);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  async function report(body: AgentChannelPoolHealthReport, what: string): Promise<void> {
    try {
      await opts.report(body);
    } catch {
      // Never the error text: the API's answer is not ours to echo, and the next keep-alive repeats the report.
      log.warn?.(`${what}: health not reported (repeated by the next keep-alive)`);
    }
  }

  function counts(list: readonly CellOAuthHealth[]): string {
    const n = (state: CellOAuthHealth["state"]) => list.filter((h) => h.state === state).length;
    return `${n("ok")} ok, ${n("needs_sign_in")} needs sign-in, ${n("transient")} transient`;
  }

  function chatgptIds(ids: readonly string[]): string[] {
    return [...new Set(ids.filter(isChatgptProfileId))].slice(0, KEEPALIVE_PROFILE_CAP);
  }

  async function run(event: AccountPoolKeepAliveEvent): Promise<void> {
    const label = `account pool keep-alive ${event.requestId}`;
    const startBefore = Date.parse(event.startBefore);
    if (!Number.isFinite(startBefore) || now() >= startBefore) {
      log.info?.(`${label}: ignored (seen after startBefore)`);
      return;
    }
    const ids = chatgptIds(event.profileIds);
    if (ids.length === 0) {
      log.info?.(`${label}: no ChatGPT pool profile listed`);
      return;
    }
    if (opts.reachable && !(await opts.reachable().catch(() => false))) {
      // A refresh that cannot reach the token host would kill the credential: skip, report transient, retry next run.
      log.warn?.(
        `${label}: the ChatGPT token host is unreachable; no refresh asked (${ids.length} transient)`,
      );
      await report({ claude: [], chatgpt: ids.map((id) => transient(id, "unknown")) }, label);
      return;
    }
    const chatgpt: CellOAuthHealth[] = [];
    for (const id of ids) chatgpt.push(await refreshOne(id));
    log.info?.(`${label}: ${counts(chatgpt)}`);
    await report({ claude: [], chatgpt }, label);
  }

  const lastForcedAt = new Map<string, number>();

  async function refreshAfterRefusal(profileIds: readonly string[]): Promise<RefusalRefresh> {
    const refreshed: string[] = [];
    const failed: CellOAuthHealth[] = [];
    const due = chatgptIds(profileIds).filter((id) => {
      const last = lastForcedAt.get(id);
      return last === undefined || now() - last >= FORCED_REFRESH_WINDOW_MS;
    });
    if (due.length === 0) return { refreshed, failed };
    // Claimed before the refresh, so a concurrent refusal of the same profile does not force a second one.
    for (const id of due) lastForcedAt.set(id, now());
    for (const id of due) {
      const health = await refreshOne(id);
      if (health.state !== "ok") {
        failed.push(health);
        continue;
      }
      refreshed.push(id);
      // OpenClaw keeps the profile out until its auth cooldown ends; the renewed credential deserves the retry now.
      await opts.health.clearAuthCooldown(id).catch(() => false);
    }
    const label = "account pool: forced refresh after a refusal";
    const terminal = failed.filter((h) => h.state === "needs_sign_in").length;
    log.info?.(
      `${label}: ${refreshed.length} renewed, ${terminal} needs sign-in, ${failed.length - terminal} transient`,
    );
    if (failed.length > 0) await report({ claude: [], chatgpt: failed }, label);
    return { refreshed, failed };
  }

  async function reportAuthFailed(profileIds: readonly string[]): Promise<void> {
    const ids = chatgptIds(profileIds);
    if (ids.length === 0) return;
    let stored = new Map<string, string | null>();
    try {
      stored = new Map((await opts.health.profiles()).map((p) => [p.profileId, p.expiresAt]));
    } catch {
      // The expiry is informative only; the refusal is reported without it.
    }
    const chatgpt = ids.map((profileId) =>
      sanitizeFailure({
        profileId,
        state: "needs_sign_in",
        expiresAt: stored.get(profileId) ?? null,
        code: "auth_failed",
      }),
    );
    const label = "account pool: refused again after a renewal";
    log.warn?.(`${label}: ${chatgpt.map((h) => h.profileId).join(", ")} reported needs sign-in`);
    await report({ claude: [], chatgpt }, label);
  }

  /** An `auth_failed` entry with an unparsable stored expiry keeps the refusal and drops the date. */
  function sanitizeFailure(entry: CellOAuthHealth): CellOAuthHealth {
    return CellOAuthHealth.safeParse(entry).success ? entry : { ...entry, expiresAt: null };
  }

  let running = false;
  let queued: { event: AccountPoolKeepAliveEvent; done: () => void } | null = null;

  async function drain(first: AccountPoolKeepAliveEvent): Promise<void> {
    running = true;
    try {
      await run(first).catch(() => undefined);
      while (queued) {
        const next = queued;
        queued = null;
        await run(next.event).catch(() => undefined);
        next.done();
      }
    } finally {
      running = false;
    }
  }

  return {
    refreshAfterRefusal: (ids) =>
      refreshAfterRefusal(ids).catch(() => ({ refreshed: [], failed: [] }) as RefusalRefresh),
    reportAuthFailed: (ids) => reportAuthFailed(ids).catch(() => undefined),
    handle(event) {
      if (!running) return drain(event);
      if (queued) {
        log.info?.(
          `account pool keep-alive ${event.requestId}: dropped (a run and a follow-up are already pending)`,
        );
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        queued = { event, done: resolve };
      });
    },
  };
}
