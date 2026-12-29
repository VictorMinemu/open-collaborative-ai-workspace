// URL policy for the desktop shell: which server URLs we accept, how the API URL is derived from
// the web URL, which navigations stay in-app and which links may be handed to the OS browser.
// Pure functions only (unit-tested without Electron).

export class UrlError extends Error {}

const PRIVATE_V4 = [/^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./, /^127\./, /^169\.254\./];

/** Loopback, RFC 1918 or `.local` hosts: plain http is acceptable there (dev, LAN demo). */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  return PRIVATE_V4.some((re) => re.test(h));
}

/**
 * Normalise a user-typed server URL to its origin (`http://localhost:3000`). Accepts a bare host
 * (`localhost:3000`), requires http(s), rejects credentials, and requires https for public hosts.
 */
export function normalizeServerUrl(input: string): string {
  const raw = input.trim();
  if (!raw) throw new UrlError("Enter the address of your Tandem server.");
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new UrlError("That does not look like a valid address.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UrlError("Only http:// and https:// addresses are supported.");
  }
  if (url.username || url.password) throw new UrlError("Addresses with credentials are not allowed.");
  if (!url.hostname) throw new UrlError("That does not look like a valid address.");
  if (url.protocol === "http:" && !isLocalHost(url.hostname)) {
    throw new UrlError("Use https:// for servers outside your local network.");
  }
  return url.origin;
}

/**
 * Default API origin for a web origin. The Stage A stack serves the web on :3000 and the API on
 * :4000 (no reverse proxy, deviation A-9); behind a proxy both share one origin.
 */
export function deriveApiUrl(webOrigin: string): string {
  const url = new URL(webOrigin);
  if (url.port === "3000") url.port = "4000";
  return url.origin;
}

function parse(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** In-app navigation is allowed only within the configured web origin. */
export function isAllowedNavigation(target: string, webOrigin: string): boolean {
  const url = parse(target);
  if (!url) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return url.origin === new URL(webOrigin).origin;
}

/**
 * 07.25 (D-34): the HTML preview route is an approved subframe destination outside the web origin.
 * the API serves it, and on a default install the API origin differs from the web origin.
 */
export const PREVIEW_FRAME_PATH = "/api/v1/files/preview";

/** The origins a preview frame may come from; each is `null` when not configured. */
export interface PreviewFrameOrigins {
  webOrigin: string | null;
  apiOrigin: string | null;
  previewOrigin: string | null;
}

function originOf(value: string | null): string | null {
  if (!value) return null;
  const url = parse(value);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return null;
  return url.origin;
}

/**
 * True only for the preview route on a configured origin: http(s), no credentials, an origin equal to the web, API or
 * preview origin (an unparsable one is ignored), and a path that is exactly `PREVIEW_FRAME_PATH` (D-34 says "starts
 * with"; the exact match keeps `/api/v1/files/preview-token` and anything below the route out). The token rides in the
 * query string, which is not checked here.
 */
export function isAllowedPreviewFrame(target: string, origins: PreviewFrameOrigins): boolean {
  const url = parse(target);
  if (!url) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  if (url.pathname !== PREVIEW_FRAME_PATH) return false;
  const allowed = [origins.webOrigin, origins.apiOrigin, origins.previewOrigin].map(originOf);
  return allowed.includes(url.origin);
}

/** Only the main window on Profile may target the configured API's exact
 * private download form. Receipts never appear in a URL or pass through IPC.
 * Authentication, POST-only delivery and source rights stay on the server. */
export function isAllowedExportFrame(
  target: string,
  current: string,
  webOrigin: string | null,
  apiOrigin: string | null,
): boolean {
  if (!webOrigin || !apiOrigin || current !== `${webOrigin}/settings/profile`) return false;
  const url = parse(target);
  if (!url || url.origin !== apiOrigin || target !== `${url.origin}${url.pathname}`) return false;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url.hostname))) return false;
  return /^\/api\/v1\/me\/exports\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/download$/u.test(
    url.pathname,
  );
}

/** Links we may hand to the OS (default browser): http(s) only, no credentials. */
export function isSafeExternalUrl(target: string): boolean {
  const url = parse(target);
  if (!url) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return !url.username && !url.password;
}

/** Remove `user:token@` from git remotes before they reach any web content. */
export function redactRemote(remote: string | null): string | null {
  if (!remote) return remote;
  return remote.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]+@/i, "$1");
}

/** Exact raw spelling, including the closed parent selector and one non-authorizing UUIDv4.
 * Normalizing the target first would accept dot segments, userinfo and empty query strings. */
export function isAllowedMiniAppFrame(target: string, viewer: string | null): boolean {
  if (!viewer || originOf(viewer) !== viewer) return false;
  const prefix = viewer + "/api/v1/mini-apps/viewer/abi-1#member.";
  return (
    target.startsWith(prefix) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(target.slice(prefix.length))
  );
}
