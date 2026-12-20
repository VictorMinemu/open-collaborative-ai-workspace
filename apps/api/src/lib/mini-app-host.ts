import { MINI_APP_ACTION_PATH, MINI_APP_PUBLIC_PATH, MINI_APP_VIEWER_PATH } from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import type { Env } from "../config/env";

const routes = new Set([MINI_APP_VIEWER_PATH, MINI_APP_PUBLIC_PATH, MINI_APP_ACTION_PATH]);
type Boundary = "member" | "viewer" | "public" | "deny";

function hostname(host: string): string {
  if (/[\s,@/\\#?]/.test(host)) return "";
  try {
    return new URL(`https://${host}`).hostname.replace(/\.+$/, "");
  } catch {
    return "";
  }
}

/** Raw authority, trusted effective authority, raw path and matched route must all agree. A dedicated
 * hostname is reserved on every port, including when public access has been disabled. */
export function miniAppHost(req: FastifyRequest, env: Env): Boundary {
  const h = req.headers;
  const target = req.raw.url ?? "";
  const matched = req.routeOptions.url ?? "";
  const raw = h.host ?? "";
  const forwarded = h["x-forwarded-host"];
  const names = [raw, req.host, ...(typeof forwarded === "string" ? forwarded.split(",") : [])].map((host) =>
    hostname(host.trim()),
  );
  const isolated = [env.miniAppViewerOrigin, env.miniAppPublicOrigin].find(
    (origin) => origin && names.includes(new URL(origin).hostname),
  );
  const pathname = target.split("?", 1)[0] ?? "";
  if (!isolated) {
    if (routes.has(matched) || routes.has(pathname)) return "deny";
    if ((env.miniAppViewerOrigin || env.miniAppPublicOrigin) && names.some((n) => !n)) return "deny";
    return "member";
  }
  const origin = new URL(isolated);
  if (
    raw.toLowerCase() !== origin.host ||
    req.host.toLowerCase() !== origin.host ||
    req.protocol + ":" !== origin.protocol ||
    (forwarded !== undefined && forwarded !== raw) ||
    (h["x-forwarded-proto"] !== undefined && h["x-forwarded-proto"] !== req.protocol) ||
    h.forwarded !== undefined ||
    h.cookie !== undefined ||
    h.authorization !== undefined ||
    h["proxy-authorization"] !== undefined ||
    h.upgrade !== undefined ||
    target !== matched
  )
    return "deny";
  if (
    req.method === "GET" &&
    (h["transfer-encoding"] || (h["content-length"] && h["content-length"] !== "0"))
  )
    return "deny";
  if (
    isolated === env.miniAppViewerOrigin &&
    req.method === "GET" &&
    matched === MINI_APP_VIEWER_PATH &&
    h["sec-fetch-dest"] === "iframe"
  )
    return "viewer";
  if (
    isolated === env.miniAppPublicOrigin &&
    env.miniAppPublicEnabled &&
    ((req.method === "GET" && matched === MINI_APP_PUBLIC_PATH && h["sec-fetch-dest"] === "document") ||
      (req.method === "POST" &&
        matched === MINI_APP_ACTION_PATH &&
        h.origin === isolated &&
        h["sec-fetch-site"] === "same-origin" &&
        h["sec-fetch-dest"] === "empty" &&
        h["content-type"] === "application/json"))
  )
    return "public";
  return "deny";
}
