import { INSTALLED_WORKSPACE_ORIGIN, MINI_APP_VIEWER_PATH } from "@ocw/contracts";
import type { FastifyReply } from "fastify";
import type { Env } from "../../config/env";
import type { App } from "../../core";
import { viewerDocument } from "./viewer-assets";

export function isolateResponse(reply: FastifyReply) {
  for (const name of [
    "x-frame-options",
    "set-cookie",
    "access-control-allow-credentials",
    "access-control-allow-origin",
    "location",
  ])
    reply.removeHeader(name);
  reply.headers({
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-dns-prefetch-control": "off",
    "cross-origin-resource-policy": "cross-origin",
    "permissions-policy":
      "accelerometer=(), autoplay=(), camera=(), clipboard-read=(), clipboard-write=(), display-capture=(), fullscreen=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), publickey-credentials-get=(), usb=()",
  });
  if (reply.statusCode >= 300)
    reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
}

export function registerViewer(app: App, env: Env) {
  if (!env.miniAppViewerOrigin) return;
  const { body, policy } = viewerDocument(
    new URL(env.OCW_PUBLIC_WEB_URL).origin,
    env.miniAppPublicEnabled ? env.miniAppPublicOrigin : null,
    INSTALLED_WORKSPACE_ORIGIN,
  );
  app.get(
    MINI_APP_VIEWER_PATH,
    { config: { authz: "public" }, exposeHeadRoute: false, schema: { hide: true } },
    async (_req, reply) =>
      reply.type("text/html; charset=utf-8").header("content-security-policy", policy).send(body),
  );
}
