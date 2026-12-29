import { APP_LIMITS, INSTALLED_WORKSPACE_ORIGIN } from "@ocw/contracts";
import { apps, appVersions } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Env } from "../../config/env";
import type { App } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import type { Apps } from "./context";
import { frameKey, mintFrameToken, readFrameToken } from "./frame-token";
import { framePage } from "./page";
import { assertGrain } from "./store";

export const APP_FRAME_PATH = "/api/v1/apps/frame";

function webOrigins(env: Env): string[] {
  const origins = new Set<string>();
  for (const raw of [env.OCW_PUBLIC_WEB_URL, ...env.OCW_TRUSTED_ORIGINS]) {
    const origin = URL.parse(raw)?.origin;
    if (origin && origin !== "null") origins.add(origin);
  }
  return [...origins];
}

export function frameAddress(
  ctx: Apps,
  who: { organizationId: string; userId: string; sessionId: string; installed: boolean },
  page: { appId: string; versionId: string },
) {
  const { env } = ctx.core;
  const { sessionId, ...claims } = who;
  const token = mintFrameToken(frameKey(env.OCW_ENCRYPTION_KEY), {
    ...claims,
    ...page,
    session: sha256Hex(sessionId),
    exp: Math.floor(Date.now() / 1000) + APP_LIMITS.frameTokenSeconds,
  });
  return new URL(`${APP_FRAME_PATH}?t=${token}`, new URL(env.OCW_PUBLIC_API_URL).origin).href;
}

const CLOSED = "default-src 'none'; sandbox; frame-ancestors 'none'";

/** The page itself (ADR-0169). Its only credential is the token; its answer is closed unless everything holds. */
export function registerFrameRoute(app: App, ctx: Apps) {
  const key = frameKey(ctx.core.env.OCW_ENCRYPTION_KEY);
  const web = webOrigins(ctx.core.env);
  const policies = new WeakMap<FastifyReply, string>();
  const closed = () => new HttpError(404, "app_frame_closed", "Open this mini app from Tandem.");
  app.get(
    "/apps/frame",
    {
      config: { authz: "public" },
      helmet: { xFrameOptions: false, crossOriginResourcePolicy: { policy: "same-origin" } },
      schema: { tags: ["apps"], querystring: z.object({ t: z.string().optional() }) },
      onRequest: async (req: FastifyRequest) => {
        if (req.headers["sec-fetch-dest"] !== "iframe") throw closed();
      },
      onSend: async (_req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
        reply.header("content-security-policy", policies.get(reply) ?? CLOSED);
        reply.header("x-content-type-options", "nosniff");
        reply.header("x-dns-prefetch-control", "off");
        reply.header("referrer-policy", "no-referrer");
        reply.header("cache-control", "no-store");
        return payload;
      },
    },
    async (req, reply) => {
      const claims = readFrameToken(key, req.query.t ?? "", new Date());
      if (!claims) throw closed();
      const { organizationId, userId, session, appId, versionId, installed } = claims;
      const page = await ctx.core.db.withTenant({ organizationId, userId }, async (tx) => {
        const alive = await tx.execute(sql`select app.share_frame_session(${session}) as live`);
        if (alive.rows[0]?.live !== true) return null;
        await assertGrain(tx, ctx, { organizationId, userId, madeBy: "person" });
        const [row] = await tx
          .select({ html: appVersions.source, name: apps.name })
          .from(apps)
          .innerJoin(appVersions, and(eq(appVersions.appId, apps.id), eq(appVersions.id, versionId)))
          .where(and(eq(apps.id, appId), isNull(apps.archivedAt), sql`app.app_role(${apps.id}) is not null`));
        return row ?? null;
      });
      if (!page) throw closed();
      const { document, policy } = framePage(page, installed ? [INSTALLED_WORKSPACE_ORIGIN] : web);
      policies.set(reply, policy);
      return reply.type("text/html; charset=utf-8").send(document);
    },
  );
}
