// 07.25 (D-34, D-48): the optional HTML preview origin (`OCW_FILE_PREVIEW_ORIGIN` on the server), read from one
// `GET <apiUrl>/health`. It only widens the preview frame allowlist (security.ts `allowSubframe`), so it fails closed:
// a value that is not a clean http(s) origin, a failed fetch or a timeout gives `null`, and then only the web and API
// origins may serve the preview frame. No Electron imports (unit-tested with an injected fetch). Nothing is logged.

import { z } from "zod";

/**
 * The one field read from `/health`. A local schema on purpose: the desktop package does not depend on
 * `@ocw/contracts`, and a server older than 07.25 simply has no field (→ `null`).
 */
const HealthPreview = z.object({ filePreviewOrigin: z.string().nullable().optional() });

/** `value` as an origin only when it is an http(s) URL without credentials, path, query or fragment. */
function cleanOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

export async function previewOrigin(
  apiUrl: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<string | null> {
  try {
    const res = await fetchFn(`${apiUrl}/health`, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // A redirect is never followed or read (`redirect: "manual"`: an opaque redirect, or a 3xx from a plain fetch).
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) return null;
    // Otherwise whatever the status: the API sends the field on 200 and on 503 (a failing check changes nothing here).
    const parsed = HealthPreview.safeParse(await res.json());
    const value = parsed.success ? parsed.data.filePreviewOrigin : null;
    return value ? cleanOrigin(value) : null;
  } catch {
    return null;
  }
}
