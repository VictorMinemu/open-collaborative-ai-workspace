import { privateExportBase, runtimeHttpUrl, toRuntimeConfig } from "./runtime-config";

/** The origin of an absolute http(s) URL; anything else (empty, relative, another scheme, malformed) is skipped. */
function httpOrigin(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  return value ? (runtimeHttpUrl(value)?.origin ?? null) : null;
}

/** `frame-src 'self' <API origin> [<preview origin>]`, deduplicated; an origin can never carry another directive. */
export function frameSrcPolicy({
  apiUrl,
  previewOrigin,
  viewerOrigin,
}: {
  apiUrl: string | null | undefined;
  previewOrigin: string | null | undefined;
  viewerOrigin?: string | null;
}): string {
  const sources = ["'self'"];
  for (const origin of [httpOrigin(apiUrl), httpOrigin(previewOrigin), httpOrigin(viewerOrigin)]) {
    if (origin && !sources.includes(origin)) sources.push(origin);
  }
  return `frame-src ${sources.join(" ")}`;
}

export function hostCsp(nonce: string, viewerOrigin: string | null): string {
  const apiUrl = process.env.OCW_PUBLIC_API_URL ?? "http://localhost:4000";
  const api = httpOrigin(apiUrl);
  // A member can open Profile via client navigation from any workspace page.
  const exportBase = privateExportBase(toRuntimeConfig(apiUrl).apiUrl);
  const storage = httpOrigin(process.env.OCW_S3_PUBLIC_URL);
  const development = process.env.NODE_ENV === "development";
  const resources = [...new Set([api, storage].filter(Boolean))].join(" ");
  const socket = api?.replace(/^http/, "ws") ?? "";
  return [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    exportBase ? `form-action 'self' ${exportBase}` : "form-action 'self'",
    "script-src 'self' 'nonce-" + nonce + "' 'wasm-unsafe-eval'" + (development ? " 'unsafe-eval'" : ""),
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "worker-src 'self'",
    "connect-src 'self' " + resources + " " + socket,
    "img-src 'self' data: blob: " + resources,
    "media-src 'self' blob: " + resources,
    frameSrcPolicy({ apiUrl, previewOrigin: process.env.OCW_FILE_PREVIEW_ORIGIN, viewerOrigin }),
  ].join("; ");
}
