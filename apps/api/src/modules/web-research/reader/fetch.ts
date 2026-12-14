import { WEB_LIMITS, WebUrl } from "@ocw/contracts";
import type { Env } from "../../../config/env";
import type { Core } from "../../../core";
import { EgressRefusedError, egressFor, readCappedBytes } from "../../../lib/egress";
import { OCW_WEB_USER_AGENT } from "../http";
import { upgradeToHttps } from "../url";

export const READER_ACCEPT = "text/markdown, text/html;q=0.9, application/pdf;q=0.8, */*;q=0.1";
type FetchRefusal =
  | "private_address"
  | "invalid_target"
  | "disallowed_by_robots"
  | "too_many_redirects"
  | "insecure_http"
  | "timeout"
  | "blocked"
  | "too_large"
  | "failed";
export type PageResponse =
  | { ok: true; bytes: Uint8Array; finalUrl: string; contentType: string }
  | { ok: false; code: FetchRefusal; status?: number; blockedUrl?: string };
type FetchOptions = {
  allowed?: (target: string) => Promise<boolean>;
  timeoutMs?: number;
  maxBytes?: number;
  accept?: string;
};

// Test-only cleartext still requires the separate exact hostname → loopback mapping at egress.
export function transportUrl(env: Env, raw: string): string | null {
  if (!WebUrl.safeParse(raw).success) return null;
  const u = new URL(raw);
  if (
    env.NODE_ENV !== "production" &&
    env.OCW_WEB_TEST_HTTP_HOSTS.has(u.hostname) &&
    env.OCW_EGRESS_TEST_HOSTS.has(u.hostname)
  ) {
    u.hash = "";
    return u.href;
  }
  return upgradeToHttps(raw);
}

export function looksBlocked(html: string): boolean {
  return /(?:<title[^>]*>\s*(?:just a moment|captcha|access denied|attention required)|(?:id|class)=["'](?:challenge-form|anomaly-form|cf-turnstile|cf-challenge|h-captcha)|\/cdn-cgi\/challenge-platform)/iu.test(
    html,
  );
}

/** Egress pins DNS per hop. Never forward headers or credentials across locations. */
export async function fetchPage(
  { env }: Pick<Core, "env">,
  raw: string,
  opts: FetchOptions = {},
): Promise<PageResponse> {
  if (env.OCW_WEB_RESEARCH === "off") return { ok: false, code: "failed" };
  let current = raw;
  for (let i = 0; i <= WEB_LIMITS.maxRedirects; i++) {
    const target = transportUrl(env, current);
    if (!target) return { ok: false, code: "invalid_target" };
    const upgraded = /^http:/iu.test(current) && target.startsWith("https:");
    try {
      if (opts.allowed && !(await opts.allowed(target))) return { ok: false, code: "disallowed_by_robots" };
      const res = await egressFor(env).fetch(
        target,
        {
          method: "GET",
          redirect: "manual",
          credentials: "omit",
          headers: { accept: opts.accept ?? READER_ACCEPT, "user-agent": OCW_WEB_USER_AGENT },
        },
        {
          maxBytes: Math.min(opts.maxBytes ?? WEB_LIMITS.pdfMaxBytes, WEB_LIMITS.pdfMaxBytes),
          timeoutMs: Math.min(opts.timeoutMs ?? WEB_LIMITS.hopTimeoutMs, WEB_LIMITS.hopTimeoutMs),
        },
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get("location");
          const next = location && URL.parse(location, target);
          if (!next) return { ok: false, code: "invalid_target" };
          current = next.href;
          continue;
        }
        if ([401, 403, 429, 451].includes(res.status))
          return { ok: false, code: "blocked", blockedUrl: target, status: res.status };
        return { ok: false, code: "failed", status: res.status };
      }
      const contentType = res.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      const cap = contentType === "application/pdf" ? WEB_LIMITS.pdfMaxBytes : WEB_LIMITS.bodyMaxBytes;
      const { bytes, truncated } = await readCappedBytes(res, Math.min(opts.maxBytes ?? cap, cap));
      if (truncated) return { ok: false, code: "too_large" };
      if (
        (contentType === "text/html" || contentType === "application/xhtml+xml") &&
        looksBlocked(new TextDecoder().decode(bytes.subarray(0, 64_000)))
      )
        return { ok: false, code: "blocked", blockedUrl: target };
      return { ok: true, bytes, finalUrl: target, contentType };
    } catch (err) {
      if (err instanceof EgressRefusedError) {
        switch (err.code) {
          case "private_address":
          case "platform_host":
            return { ok: false, code: "private_address" };
          case "timeout":
          case "too_large":
            return { ok: false, code: err.code };
          case "https_required":
            return { ok: false, code: "insecure_http" };
          case "scheme":
          case "bad_url":
          case "userinfo":
            return { ok: false, code: "invalid_target" };
          case "network_error":
            if (upgraded) return { ok: false, code: "insecure_http" };
        }
      }
      return { ok: false, code: "failed" };
    }
  }
  return { ok: false, code: "too_many_redirects" };
}
