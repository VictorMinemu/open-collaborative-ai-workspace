import { type ModelProxyProvider, type PoolLimitReason, poolLimitReasonOfWindow } from "@ocw/contracts";

/**
 * What an upstream answer says about the pool account it ran on (07.18.1, D-09; RESEARCH §4 "Cooldown signals",
 * Pitfalls 5, 6, 7). Pure: no I/O, no logging; it reads a status, a few headers and a small JSON error body, never a
 * generation.
 *
 * - `limited`: the account's plan is spent. Anthropic: a 429 with `anthropic-ratelimit-unified-status: rejected` on a
 *   subscription window (`poolLimitReasonOfWindow` of the representative claim, the daemon's one mapping); its reset
 *   from `anthropic-ratelimit-unified-reset` (else the window's own `-5h-reset` / `-7d-reset`), epoch seconds. OpenAI:
 *   `subscription_sharing_usage_limit_exceeded` (no reset is reported: 5 minutes, `cooldownUntil(null)`).
 * - `auth_failed`: the credential is dead. Anthropic: a 401 `authentication_error` (the proxy always sends the OAuth
 *   beta, so this is never the missing-beta 401 of Pitfall 6). OpenAI: `subscription_sharing_invalid_user` (401) or
 *   `subscription_sharing_user_not_eligible` (403).
 * - `transient`: anything else that is not a success (a per-minute throttle, an overage or credit refusal, an overload,
 *   an outage, a bad request): passed through unchanged, never cools an account (Pitfall 7).
 * - `ok`: a 2xx.
 */
export type UpstreamVerdict =
  | { kind: "ok" }
  | { kind: "limited"; reason: PoolLimitReason; resetsAt: Date | null }
  | { kind: "auth_failed" }
  | { kind: "transient" };

/** The verdicts that cool or retire an account (and may move the session on). */
export type AccountVerdict = Extract<UpstreamVerdict, { kind: "limited" | "auth_failed" }>;

export type UpstreamHeaders = Headers | Readonly<Record<string, string | undefined>>;

const OK: UpstreamVerdict = { kind: "ok" };
const TRANSIENT: UpstreamVerdict = { kind: "transient" };
const AUTH_FAILED: UpstreamVerdict = { kind: "auth_failed" };

/** OpenAI's plan-usage limit code (ChatGPT sign-in route, D-07). */
const OPENAI_USAGE_LIMIT = "subscription_sharing_usage_limit_exceeded";
/** OpenAI's codes for a ChatGPT sign-in that can no longer serve plan usage. */
const OPENAI_AUTH_FAILED: ReadonlySet<string> = new Set([
  "subscription_sharing_invalid_user",
  "subscription_sharing_user_not_eligible",
]);

function header(headers: UpstreamHeaders, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const direct = headers[name];
  if (direct !== undefined) return direct;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && value !== undefined) return value;
  }
  return null;
}

function record(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Epoch seconds (or milliseconds above 1e12) as a date; anything else → null. */
function epoch(value: string | null): Date | null {
  if (value === null || !/^\d{1,16}(\.\d+)?$/.test(value.trim())) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n > 1e12 ? n : n * 1000);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** The reset of a rejected Anthropic window: the unified reset, else the claimed window's own. */
function anthropicReset(headers: UpstreamHeaders, claim: string | null): Date | null {
  const unified = epoch(header(headers, "anthropic-ratelimit-unified-reset"));
  if (unified) return unified;
  const fiveHour = epoch(header(headers, "anthropic-ratelimit-unified-5h-reset"));
  const sevenDay = epoch(header(headers, "anthropic-ratelimit-unified-7d-reset"));
  if (claim === "five_hour") return fiveHour ?? sevenDay;
  return sevenDay ?? fiveHour;
}

/** An OpenAI error envelope's `error.code` (or `error.type` when it has no code), or null. */
function openaiCode(error: Record<string, unknown> | null): string | null {
  if (!error) return null;
  if (typeof error.code === "string") return error.code;
  return typeof error.type === "string" ? error.type : null;
}

/**
 * The verdict of an upstream answer before any byte of it went downstream: its status, its headers and, for a non-2xx
 * answer, its parsed JSON error body (null when it was not JSON or too large).
 */
export function classifyUpstream(
  provider: ModelProxyProvider,
  status: number,
  headers: UpstreamHeaders,
  body: unknown = null,
): UpstreamVerdict {
  if (status >= 200 && status < 300) return OK;
  const json = record(body);
  if (provider === "anthropic") {
    if (status === 429) {
      if ((header(headers, "anthropic-ratelimit-unified-status") ?? "").trim().toLowerCase() !== "rejected") {
        return TRANSIENT;
      }
      const claim = header(headers, "anthropic-ratelimit-unified-representative-claim")?.trim() ?? null;
      const reason = poolLimitReasonOfWindow(claim);
      // null: an overage or included-allowance refusal, not the account's plan (07.18-19 R1.2).
      if (reason === null) return TRANSIENT;
      return { kind: "limited", reason, resetsAt: anthropicReset(headers, claim) };
    }
    if (status === 401 && record(json?.error)?.type === "authentication_error") return AUTH_FAILED;
    return TRANSIENT;
  }
  const code = openaiCode(record(json?.error));
  if (status === 429 && code === OPENAI_USAGE_LIMIT) {
    return { kind: "limited", reason: "usage_limit", resetsAt: null };
  }
  if ((status === 401 || status === 403) && code !== null && OPENAI_AUTH_FAILED.has(code)) return AUTH_FAILED;
  return TRANSIENT;
}

/**
 * The verdict of one parsed SSE event of an answer whose first bytes already went downstream (never retried, Pitfall
 * 5). OpenAI: a `response.failed` (or `error`) event with `subscription_sharing_usage_limit_exceeded` is a limit, one with
 * a dead-sign-in code is `auth_failed`. Anthropic's in-stream `error` event (an overload mid-stream) is transient: a
 * plan limit is refused before the stream starts. Anything else is `ok`.
 */
export function classifyStreamEvent(provider: ModelProxyProvider, event: unknown): UpstreamVerdict {
  const ev = record(event);
  if (!ev) return OK;
  const type = typeof ev.type === "string" ? ev.type : "";
  if (provider === "anthropic") return type === "error" ? TRANSIENT : OK;
  let error: Record<string, unknown> | null = null;
  if (type === "response.failed") error = record(record(ev.response)?.error);
  else if (type === "error") error = record(ev.error) ?? ev;
  else return OK;
  const code = openaiCode(error);
  if (code === OPENAI_USAGE_LIMIT) return { kind: "limited", reason: "usage_limit", resetsAt: null };
  if (code !== null && OPENAI_AUTH_FAILED.has(code)) return AUTH_FAILED;
  return TRANSIENT;
}

/** The longest `retry-after` the proxy passes back (Claude Code stops retrying above it, so its own retry moves on). */
export const MAX_RETRY_AFTER_SECONDS = 60;

/**
 * A passed-through `retry-after`, capped at `MAX_RETRY_AFTER_SECONDS`: seconds stay seconds, an HTTP date further than
 * the cap becomes the cap; anything unreadable is dropped (null).
 */
export function cappedRetryAfter(value: string | null, now: Date = new Date()): string | null {
  if (value === null) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return String(Math.min(Number(v), MAX_RETRY_AFTER_SECONDS));
  const at = Date.parse(v);
  if (Number.isNaN(at)) return null;
  const seconds = Math.max(0, Math.ceil((at - now.getTime()) / 1000));
  return String(Math.min(seconds, MAX_RETRY_AFTER_SECONDS));
}
