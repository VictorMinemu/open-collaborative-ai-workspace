import type { Core } from "../../core";
import { EgressRefusedError, egressFor, hostPortOf, readCapped } from "../../lib/egress";
import { API_VERSION } from "../../version";

export const OCW_WEB_USER_AGENT = `OCW-WebResearch/${API_VERSION} (+https://github.com/VictorMinemu/open-collaborative-ai-workspace)`;
type FetchOptions = {
  maxBytes: number;
  timeoutMs: number;
  accept: string;
  method?: "GET" | "POST";
  body?: string;
  searxng?: boolean;
  github?: boolean;
};
export type ProviderResponse =
  | { ok: true; text: string; status: number; remaining?: number; retryAfterMs?: number }
  | {
      ok: false;
      outcome: "blocked" | "timeout" | "error";
      status?: number;
      retryAfterMs?: number;
      truncated?: boolean;
    };

function resetAfter(headers: Headers): number | undefined {
  const retry = headers.get("retry-after");
  if (retry) {
    const delay = /^\d+$/u.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    if (Number.isFinite(delay) && delay > 0) return delay;
  }
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (!Number.isFinite(reset) || reset <= 0) return undefined;
  const ms = reset > 1_000_000_000 ? reset * 1000 - Date.now() : reset * 1000;
  return ms > 0 ? ms : undefined;
}

/** No caller-supplied headers, redirects, ambient credentials or arbitrary private allowances. */
export async function providerFetch(
  { env }: Pick<Core, "env">,
  url: string,
  opts: FetchOptions,
): Promise<ProviderResponse> {
  try {
    const headers: Record<string, string> = { "user-agent": OCW_WEB_USER_AGENT, accept: opts.accept };
    if (opts.github) headers["x-github-api-version"] = "2022-11-28";
    if (opts.method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
    const configured = env.OCW_AI_SEARXNG_URL?.replace(/\/+$/u, "");
    const privateAllow =
      opts.searxng && configured && url.startsWith(`${configured}/search?`) ? [hostPortOf(configured)] : [];
    const res = await egressFor(env).fetch(
      url,
      { method: opts.method ?? "GET", body: opts.body, headers, credentials: "omit", redirect: "manual" },
      { privateAllow, timeoutMs: opts.timeoutMs, maxBytes: opts.maxBytes },
    );
    const status = res.status;
    const retryAfterMs = resetAfter(res.headers);
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (!res.ok || status === 202) {
      await res.body?.cancel().catch(() => {});
      return {
        ok: false,
        status,
        outcome: [202, 401, 403, 429, 451].includes(status) ? "blocked" : "error",
        retryAfterMs,
      };
    }
    const { text, truncated } = await readCapped(res, opts.maxBytes);
    if (truncated) return { ok: false, status, outcome: "error", truncated: true };
    if (
      /(?:<title[^>]*>\s*(?:just a moment|captcha|access denied)|(?:id|class)=["'](?:anomaly-modal|g-recaptcha|h-captcha|cf-challenge)|\/cdn-cgi\/challenge-platform)/iu.test(
        text,
      )
    )
      return { ok: false, status, outcome: "blocked", retryAfterMs };
    return {
      ok: true,
      status,
      text,
      retryAfterMs,
      remaining: remaining !== null && /^\d+$/u.test(remaining) ? Number(remaining) : undefined,
    };
  } catch (err) {
    if (err instanceof EgressRefusedError) {
      if (err.code === "timeout") return { ok: false, outcome: "timeout" };
      if (err.code === "too_large") return { ok: false, outcome: "error", truncated: true };
    }
    return { ok: false, outcome: "error" };
  }
}
