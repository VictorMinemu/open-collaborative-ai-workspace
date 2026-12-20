import type { WorkspaceBridge } from "@ocw/contracts";

/** Shared by the server root layout and client code (no "use client" here on purpose). */
export interface RuntimeConfig {
  apiUrl: string;
  wsUrl: string;
  /** Supplied only by the installed client after checking its local document. */
  workspace?: WorkspaceBridge;
}

/** Keep a configured URL literal when it is used in a browser policy.
 * A URL parser alone permits hostnames containing CSP wildcards or delimiters. */
export function runtimeHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.username || url.password || !/^(?:[a-z0-9._-]+|\[[a-f0-9:]+\])$/.test(url.hostname)) return null;
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** The form and the host policy must agree when web and API use distinct origins. */
export function privateExportBase(api: string): string | null {
  const url = runtimeHttpUrl(api);
  if (!url || api !== url.origin) return null;
  const local =
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost");
  if (url.protocol !== "https:" && !local) return null;
  return `${url.origin}/api/v1/me/exports/`;
}

export function toRuntimeConfig(apiUrl: string): RuntimeConfig {
  const base = apiUrl.replace(/\/+$/, "");
  return { apiUrl: base, wsUrl: `${base.replace(/^http/, "ws")}/ws` };
}
