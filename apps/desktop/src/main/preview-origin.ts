import {
  APP_FRAME_PATH,
  APP_LIMITS,
  FILE_LIMITS,
  MINI_APP_VIEWER_PATH,
  MiniAppOrigin,
  miniAppLimits,
  type PreviewTokenResponse,
} from "@ocw/contracts";
import { z } from "zod";
import { PREVIEW_FRAME_PATH } from "../shared/urls";

// Older servers expose only the Files field.
const HealthPreview = z.object({
  status: z.string().optional(),
  filePreviewOrigin: z.string().nullable().optional(),
  appViewerOrigin: z.unknown().optional(),
});
type Origins = { files: string | null; viewer: string | null };
function empty(): Origins {
  return { files: null, viewer: null };
}

function cleanOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (
      !(url.protocol === "http:" || url.protocol === "https:") ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return null;
    return url.origin;
  } catch {
    return null;
  }
}
function local(name: string) {
  return name === "127.0.0.1" || name === "[::1]" || name === "localhost" || name.endsWith(".localhost");
}
function viewerOrigin(value: unknown, api: string, web: string | null, files: string | null) {
  if (typeof value !== "string" || !web || cleanOrigin(value) !== value) return null;
  const { hostname, protocol, port } = new URL(value);
  if (
    hostname.endsWith(".") ||
    hostname.includes("..") ||
    port === "0" ||
    !(
      /^\[[a-f0-9:]+\]$/.test(hostname) ||
      hostname.split(".").every((h) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(h))
    )
  )
    return null;
  const loopback = local(hostname) && local(new URL(web).hostname) && local(new URL(api).hostname);
  if (protocol !== "https:" && !loopback) return null;
  for (const origin of [web, api, files]) {
    if (!origin) continue;
    const peer = new URL(origin).hostname.replace(/\.+$/, "");
    if (peer === hostname) return null;
    if (loopback && peer === "localhost") continue;
    if (peer.endsWith(`.${hostname}`) || hostname.endsWith(`.${peer}`)) return null;
  }
  return value;
}

/** Bound the complete response, including a chunked or compressed body. */
export async function readHealth(response: Response): Promise<unknown> {
  if (!response.body || Number(response.headers.get("content-length")) > 32768) return null;
  const reader = response.body.getReader();
  const buffer = new Uint8Array(32768);
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.length > buffer.length - offset) {
      await reader.cancel();
      return null;
    }
    buffer.set(value, offset);
    offset += value.length;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset)));
}

export async function previewOrigins(
  apiUrl: string,
  web: string | null,
  fetchFn: typeof fetch = fetch,
  timeoutMs = 5000,
  installed = false,
): Promise<Origins> {
  try {
    if (cleanOrigin(apiUrl) !== apiUrl) return empty();
    const response = await fetchFn(`${apiUrl}/health`, {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.type === "opaqueredirect" || response.redirected || ![200, 503].includes(response.status))
      return empty();
    if (response.url && response.url !== `${apiUrl}/health`) return empty();
    const parsed = HealthPreview.safeParse(await readHealth(response));
    if (!parsed.success) return empty();
    const { status, filePreviewOrigin, appViewerOrigin } = parsed.data;
    // Files keeps its 503 behavior. A mini app needs an independently successful health check.
    const files = filePreviewOrigin ? cleanOrigin(filePreviewOrigin) : null;
    const viewer =
      response.status === 200 && status === "ok" ? viewerOrigin(appViewerOrigin, apiUrl, web, files) : null;
    if (installed) {
      if (response.status !== 200 || status !== "ok") return empty();
      const candidate = filePreviewOrigin === null ? apiUrl : filePreviewOrigin;
      const canonical = MiniAppOrigin.safeParse(candidate);
      if (!canonical.success || canonical.data !== candidate) return { files: null, viewer };
      const parsed = new URL(canonical.data);
      if (parsed.protocol !== "https:" && !(local(parsed.hostname) && local(new URL(apiUrl).hostname)))
        return { files: null, viewer };
      return { files: canonical.data, viewer };
    }
    return { files, viewer };
  } catch {
    return empty();
  }
}

export async function previewOrigin(apiUrl: string, fetchFn: typeof fetch = fetch, timeoutMs = 5000) {
  return (await previewOrigins(apiUrl, null, fetchFn, timeoutMs)).files;
}

export function previewOriginReader() {
  let generation = 0,
    current = empty();
  function clear() {
    generation++;
    current = empty();
  }
  return {
    clear,
    get current() {
      return current;
    },
    async refresh(api: string | null, web: string | null, fetchFn: typeof fetch = fetch) {
      clear();
      if (!api) return;
      const sequence = generation;
      const next = await previewOrigins(api, web, fetchFn);
      if (sequence === generation) current = next;
    },
  };
}

export type InstalledViewers = Awaited<ReturnType<typeof createInstalledViewers>>;

/** A document may embed only the routes named when it was created. Every new
 * permission is checked against current health and the original member lease. */
export async function createInstalledViewers(api: string, web: string, fetchFn: typeof fetch = fetch) {
  const discover = () => previewOrigins(api, web, fetchFn, 5000, true);
  const origins = await discover();
  const preview = origins.files && origins.files + PREVIEW_FRAME_PATH;
  const viewer = origins.viewer && origins.viewer + MINI_APP_VIEWER_PATH;
  // ADR-0169: a made app's page comes from the workspace's own API, on every installation.
  const apps = api + APP_FRAME_PATH;
  const grants = new Map<string, () => boolean>();
  function prune() {
    for (const [url, current] of grants) if (!current()) grants.delete(url);
  }
  return {
    sources: () => [preview, viewer, apps].filter((source): source is string => !!source),
    clear() {
      grants.clear();
    },
    async approveViewer(correlation: string | undefined, active: () => boolean) {
      if (!viewer || !active() || (correlation !== undefined && !z.uuidv4().safeParse(correlation).success))
        return null;
      const next = await discover();
      if (!active() || next.viewer !== origins.viewer) return null;
      if (correlation !== undefined) {
        prune();
        const target = `${viewer}#desktop.${correlation}`;
        if (grants.size >= 16 || grants.has(target)) return null;
        const until = Date.now() + miniAppLimits.handshakeMs;
        grants.set(target, () => active() && Date.now() < until);
      }
      return origins.viewer;
    },
    async approvePreview(grant: PreviewTokenResponse, active: () => boolean) {
      const expires = Date.parse(grant.expiresAt);
      const live = () => active() && Date.now() < expires;
      const prefix = `${preview}?t=`;
      if (
        !preview ||
        !live() ||
        expires - Date.now() > FILE_LIMITS.previewTokenTtlSeconds * 1000 ||
        !grant.url.startsWith(prefix) ||
        grant.url.length > prefix.length + 4096 ||
        !/^fpv1\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]{43}$/.test(grant.url.slice(prefix.length))
      )
        return false;
      const next = await discover();
      prune();
      if (!live() || next.files !== origins.files || grants.size >= 16) return false;
      grants.set(grant.url, live);
      return true;
    },
    /** One opening of one made app: the address the API just minted for this member, once and only while it is fresh. */
    approveApp(url: string, active: () => boolean) {
      const prefix = `${apps}?t=`;
      const until = Date.now() + APP_LIMITS.frameTokenSeconds * 1000;
      const live = () => active() && Date.now() < until;
      prune();
      if (
        !live() ||
        grants.size >= 16 ||
        !url.startsWith(prefix) ||
        url.length > prefix.length + 4096 ||
        !/^mapp1\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]{43}$/.test(url.slice(prefix.length))
      )
        return false;
      grants.set(url, live);
      return true;
    },
    claim(url: string) {
      prune();
      const active = grants.get(url);
      if (!active) return null;
      grants.delete(url);
      return active;
    },
  };
}
