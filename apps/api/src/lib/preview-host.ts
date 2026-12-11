/**
 * Phase 07.25-06 (D-15, D-35): the optional separate origin of the HTML preview (`OCW_FILE_PREVIEW_ORIGIN`).
 *
 * With the origin set, its host reaches exactly one API route, `GET /api/v1/files/preview` (served by the files
 * module, plan 27), and nothing else: not `/health`, not the token mint, not a session route. The app's own hosts stop
 * serving that route, so a hostile HTML page only ever runs on the preview origin. Without the origin (the default
 * single-domain install) everything passes and the preview route lives on the app's hosts.
 */

/** The one route the preview host may reach. The token travels in the query string, never in the path. */
export const PREVIEW_PATH = "/api/v1/files/preview";

/** `host[:port]` as the URL parser normalises it for `protocol` (lower case, default port dropped), or null. */
function normaliseHost(host: string | undefined, protocol: string): string | null {
  // Anything but a bare host[:port] (a path, credentials, spaces) is not the preview host.
  if (!host || /[/?#@\\\s]/.test(host)) return null;
  try {
    return new URL(`${protocol}//${host}`).host;
  } catch {
    return null;
  }
}

/**
 * True = let the request through. Pure: `host` is the request's host (`req.host`, which honours X-Forwarded-Host only
 * from trusted proxies), `url` the raw request target (`req.url`), `routeUrl` the pattern of the route the router
 * matched, if any (`req.routeOptions.url`).
 *
 * On the preview host only `GET` with the raw path exactly `PREVIEW_PATH` passes (any query). The raw path is never
 * decoded or normalised: an unexpected spelling (`%70review`, `./`, a trailing slash) is simply not the preview path.
 * On any other host the preview path is refused, both as spelled and as the router matched it (the router decodes
 * `%70` and resolves `./`, so the raw path alone cannot see every spelling that reaches the route there).
 */
export function isPreviewHostAllowed(
  host: string | undefined,
  method: string,
  url: string,
  previewOrigin: string | null,
  routeUrl?: string,
): boolean {
  if (!previewOrigin) return true;
  const origin = new URL(previewOrigin);
  const rawPath = url.split("?", 1)[0];
  if (normaliseHost(host, origin.protocol) === origin.host) {
    return method === "GET" && rawPath === PREVIEW_PATH;
  }
  return rawPath !== PREVIEW_PATH && routeUrl !== PREVIEW_PATH;
}
