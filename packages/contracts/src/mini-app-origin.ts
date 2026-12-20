import { z } from "zod";

export const MINI_APP_VIEWER_PATH = "/api/v1/mini-apps/viewer/abi-1";
export const MINI_APP_PUBLIC_PATH = "/p";
export const MINI_APP_ACTION_PATH = "/p/action";

/** Parse the spelling as well as the URL. URL alone erases dot paths, empty queries and legacy IPv4 forms. */
export const MiniAppOrigin = z.string().transform((value, ctx) => {
  const authority = /^https?:\/\/([^/?#@%*\\\s]+)\/?$/i.exec(value)?.[1];
  if (authority && !authority.endsWith(":")) {
    try {
      const url = new URL(value);
      const hostname = url.hostname;
      const rawHost = authority.replace(/:\d+$/, "");
      if (
        !hostname.endsWith(".") &&
        !hostname.includes("..") &&
        (/^\[[0-9a-f:]+\]$/.test(hostname) ||
          hostname.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) &&
        (!/^\d+(?:\.\d+){3}$/.test(hostname) || hostname === rawHost) &&
        url.port !== "0"
      )
        return url.origin;
    } catch {
      /* invalid host or port */
    }
  }
  ctx.addIssue({ code: "custom", message: "must be a dedicated origin" });
  return z.NEVER;
});

export const OptionalAppOrigin = z
  .union([z.literal(""), MiniAppOrigin])
  .optional()
  .transform((value) => value || null);

export function miniAppLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "[::1]" || host === "localhost" || host.endsWith(".localhost");
}

/** Cookies are scoped by hostname, irrespective of ports. Never use an ancestor of a member host. */
export function isolatedAppOrigin(
  input: unknown,
  others: readonly (string | null | undefined)[],
  local: boolean,
): string | null {
  const result = MiniAppOrigin.safeParse(input);
  if (!result.success) return null;
  const url = new URL(result.data);
  const host = url.hostname;
  if (url.protocol !== "https:" && !(local && miniAppLoopback(host))) return null;
  for (const other of others) {
    if (!other) continue;
    let name: string;
    try {
      name = new URL(other).hostname.replace(/\.+$/, "");
    } catch {
      return null;
    }
    if (!name || name === host) return null;
    if (local && miniAppLoopback(host) && name === "localhost") continue;
    if (host.endsWith("." + name) || name.endsWith("." + host)) return null;
  }
  return result.data;
}
