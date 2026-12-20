import {
  FILE_LIMITS,
  FILE_SENTENCES,
  FilePreviewRequest,
  type FileRef,
  INSTALLED_WORKSPACE_ORIGIN,
  PreviewTokenResponse,
  viewerKindOf,
} from "@ocw/contracts";
import { orgMembers } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import type { Env } from "../../config/env";
import { type App, authOf, tenant } from "../../core";
import { safeEqual, sha256Hex } from "../../lib/crypto";
import { HttpError } from "../../lib/errors";
import type { FileRefResolver, FileViewer } from "../../lib/file-refs";
import { PREVIEW_PATH } from "../../lib/preview-host";
import { privatePerson } from "../identity";
import type { FilesRouteCtx } from "./index";
import { mintPreviewToken, previewKey, readPreviewToken } from "./preview-token";
import { currentProjection, projectionBinding, sharedBytes } from "./shared-bytes";

/**
 * The isolated HTML preview (07.25-27; D-13, D-14, D-15, D-34, D-35, D-37; UI-SPEC § 6.2, R14): a short-lived capability
 * token minted as the signed-in viewer (`POST /files/preview-token { ref }` → `{ url, expiresAt }`) and a session-free,
 * frame-only fetch (`GET /files/preview?t=`, exactly `PREVIEW_PATH`, confined to the preview host by
 * lib/preview-host.ts when `OCW_FILE_PREVIEW_ORIGIN` is set) that re-decides the file as the token's user through
 * `ctx.fileRefs` and serves its bytes under a CSP whose `sandbox` gives the document an opaque origin with no network.
 *
 * The fetch never reads a cookie, `req.auth` or any session: the token is its only credential, and it travels only in
 * the query string, which the request logs strip (app.ts serializer and `logMethod`); `Referrer-Policy: no-referrer`
 * keeps it out of any Referer. Every refusal is a fixed sentence (never a file name, a path or the token). Only mints
 * are audited (`file.preview_opened`, ids only); fetches are not.
 *
 * Residual risks (RESEARCH Q4, recorded in ADR-0061): a hostile page can still leak its own content and what the viewer
 * types into it through WebRTC/ICE or DNS prefetch (CSP has no reliable `webrtc` directive) and learn the viewer's IP;
 * it cannot read anything of the app or the session. A browser bug in opaque-origin handling is the residual a
 * separate site closes: `OCW_FILE_PREVIEW_ORIGIN` (plan 06) is the recommendation for internet-facing installs.
 */

/**
 * The response CSP of every preview answer, exactly as D-13 lists it. `sandbox` carries `allow-scripts` alone: the
 * document gets an opaque origin (no cookie, storage or parent DOM) and may not navigate the top window, open popups,
 * submit forms or show modals, even when the URL is opened as a top-level page.
 */
function previewCsp(frameAncestors: readonly string[]): string {
  return (
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; " +
    `frame-ancestors ${frameAncestors.join(" ")}; base-uri 'none'`
  );
}

/** Who may frame the preview (D-34): the public web origin, then each trusted origin; invalid entries skipped. */
function frameAncestorsOf(env: Pick<Env, "OCW_PUBLIC_WEB_URL" | "OCW_TRUSTED_ORIGINS">): string[] {
  const out = new Set<string>([new URL(env.OCW_PUBLIC_WEB_URL).origin]);
  for (const raw of env.OCW_TRUSTED_ORIGINS) {
    try {
      const origin = new URL(raw).origin;
      if (origin !== "null") out.add(origin);
    } catch {
      // Not a URL: never an ancestor.
    }
  }
  return [...out];
}

/** The id the audit row names (D-37): the ref's own id, never a name or a path. */
function auditOf(ref: FileRef): {
  resourceType: string;
  resourceId: string;
  metadata: Record<string, string>;
} {
  switch (ref.root) {
    case "attachment":
      return {
        resourceType: "attachment",
        resourceId: ref.attachmentId,
        metadata: { root: ref.root, refId: ref.attachmentId },
      };
    case "saved":
      return {
        resourceType: "saved_file",
        resourceId: ref.savedFileId,
        metadata: { root: ref.root, refId: ref.savedFileId },
      };
    case "memory":
      return {
        resourceType: "memory_file",
        resourceId: ref.fileId,
        metadata: { root: ref.root, refId: ref.fileId },
      };
    case "sandbox":
      return {
        resourceType: "agent",
        resourceId: ref.agentId,
        metadata: { root: ref.root, agentId: ref.agentId },
      };
  }
}

const fileNotFound = () => new HttpError(404, "file_not_found", FILE_SENTENCES.file_not_found);
const tooLarge = () => new HttpError(413, "preview_too_large", "This file is too large to preview.");
const notHtml = () => new HttpError(422, "preview_not_html", "Only HTML files open in this preview.");

const PreviewQuery = z.object({ t: z.string().optional() });

export function registerPreviewRoutes(app: App, ctx: FilesRouteCtx): void {
  const { core } = ctx;
  const env = core.env;
  const tags = ["files"];
  const key = previewKey(env.OCW_ENCRYPTION_KEY);
  const csp = previewCsp(frameAncestorsOf(env));
  const installedCsp = previewCsp([INSTALLED_WORKSPACE_ORIGIN]);
  // Only the authenticated mint can select the installed parent. Its signed
  // version binds the exact login even for a file owned by that same member.
  const installedReplies = new WeakSet<FastifyReply>();
  const urlOrigin = env.OCW_FILE_PREVIEW_ORIGIN ?? new URL(env.OCW_PUBLIC_API_URL).origin;
  /** True when `viewer` is a member of its organization who is not deactivated (tenant transaction as that user). */
  const isActiveMember = (viewer: FileViewer) =>
    core.db.withTenant(viewer, async (tx) => {
      const [row] = await tx
        .select({ userId: orgMembers.userId })
        .from(orgMembers)
        .where(
          and(
            eq(orgMembers.organizationId, viewer.organizationId),
            eq(orgMembers.userId, viewer.userId),
            isNull(orgMembers.deactivatedAt),
          ),
        )
        .limit(1);
      return row !== undefined;
    });
  const refs = (): FileRefResolver => {
    if (!ctx.fileRefs) throw new HttpError(503, "service_unavailable", "Files aren't available right now");
    return ctx.fileRefs;
  };

  app.post(
    "/files/preview-token",
    {
      config: {
        authz: "user",
        rateLimit: {
          max: 120,
          timeWindow: "1 minute",
          hook: "preHandler",
          keyGenerator: (r: FastifyRequest) => `preview-mint:${r.auth?.userId ?? r.ip}`,
        },
      },
      onRequest: core.identity.requireUser,
      schema: { tags, body: FilePreviewRequest, response: { 200: PreviewTokenResponse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { organizationId, userId, sessionId } = authOf(req);
      const installed = req.headers.origin === INSTALLED_WORKSPACE_ORIGIN;
      const bind = (version: string) => (installed ? `desktop.${sha256Hex(sessionId)}.${version}` : version);
      const { ref } = req.body;
      if (ref.root === "shared") {
        const viewer = await privatePerson(core, req);
        const item = await currentProjection(ctx, viewer, ref);
        if (item.file.viewer !== "html") throw notHtml();
        if (item.file.bytes > FILE_LIMITS.previewMaxBytes) throw tooLarge();
        markDecided(req);
        const exp = Math.floor(Date.now() / 1000) + FILE_LIMITS.previewTokenTtlSeconds;
        const version = `${sha256Hex(viewer.sessionId)}.${projectionBinding(viewer, item)}`;
        const token = mintPreviewToken(key, { organizationId, userId, ref, version: bind(version), exp });
        await core.db.withTenant(tenant(req), (tx) =>
          core.audit.record(tx, {
            action: "file.preview_opened",
            resourceType: "file_share",
            resourceId: ref.itemId,
            metadata: { root: "shared", refId: ref.itemId },
          }),
        );
        return {
          url: new URL(`${PREVIEW_PATH}?t=${token}`, urlOrigin).href,
          expiresAt: new Date(exp * 1000).toISOString(),
        };
      }
      const description = await refs().describe({ organizationId, userId }, ref);
      if (!description) throw fileNotFound();
      markDecided(req);
      if (viewerKindOf(description.name) !== "html") throw notHtml();
      // A null version is a sandbox file over the sandbox download limit, far over the preview cap.
      if (description.size > FILE_LIMITS.previewMaxBytes || description.version === null) throw tooLarge();
      const exp = Math.floor(Date.now() / 1000) + FILE_LIMITS.previewTokenTtlSeconds;
      const token = mintPreviewToken(key, {
        organizationId,
        userId,
        ref,
        version: bind(description.version),
        exp,
      });
      await core.db.withTenant(tenant(req), (tx) =>
        core.audit.record(tx, { action: "file.preview_opened", ...auditOf(ref) }),
      );
      return {
        url: new URL(`${PREVIEW_PATH}?t=${token}`, urlOrigin).href,
        expiresAt: new Date(exp * 1000).toISOString(),
      };
    },
  );

  app.get(
    "/files/preview",
    {
      config: { authz: "public" },
      helmet: { xFrameOptions: false, crossOriginResourcePolicy: { policy: "same-origin" } },
      schema: { tags, querystring: PreviewQuery },
      // (1) D-35: only a browser frame may fetch it; a missing header fails closed. Runs before the query is parsed.
      onRequest: async (req: FastifyRequest) => {
        if (req.headers["sec-fetch-dest"] !== "iframe")
          throw new HttpError(403, "preview_frame_only", "This preview only opens inside the app.");
      },
      onSend: async (_req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
        reply.header("content-security-policy", installedReplies.has(reply) ? installedCsp : csp);
        reply.header("x-content-type-options", "nosniff");
        reply.header("referrer-policy", "no-referrer");
        reply.header("cache-control", "no-store");
        return payload;
      },
    },
    async (req, reply) => {
      // (2) The token: unforgeable, canonical, bound to one user's one file version, dead after 120 s.
      const claims = readPreviewToken(key, req.query.t ?? "", new Date());
      if (claims === null)
        throw new HttpError(404, "preview_token_invalid", "This preview link isn't valid.");
      if (claims === "expired")
        throw new HttpError(
          410,
          "preview_token_expired",
          "This preview link has expired. Open the file again.",
        );
      const viewer: FileViewer = { organizationId: claims.organizationId, userId: claims.userId };
      const installed = /^desktop\.([a-f0-9]{64})\.(.+)$/.exec(claims.version);
      const version = installed?.[2] ?? claims.version;
      if (installed) {
        installedReplies.add(reply);
        if (req.headers.cookie !== undefined || req.headers.authorization !== undefined)
          throw new HttpError(403, "preview_frame_only", "This preview requires a private frame.");
      }
      const sessionAlive = async (digest: string) =>
        core.db.withTenant(
          viewer,
          async (tx) =>
            (await tx.execute(sql`select app.share_frame_session(${digest}) as live`)).rows[0]?.live === true,
        );
      const stillCurrent = async () =>
        !installed ||
        ((await sessionAlive(installed[1]!)) &&
          (await isActiveMember(viewer)) &&
          Date.now() < claims.exp * 1000);
      if (installed && !(await sessionAlive(installed[1]!))) throw fileNotFound();
      // (3) The token's user must still be an active member of the token's organization, read as that user.
      if (!(await isActiveMember(viewer))) throw fileNotFound();
      // (4) Re-decided by the root's owner module as that user; missing and unreadable are the same 404.
      if (claims.ref.root === "shared") {
        const [session, binding, extra] = version.split(".");
        if (!session || !binding || extra !== undefined) throw fileNotFound();
        if (installed ? !safeEqual(installed[1]!, session) : !(await sessionAlive(session)))
          throw fileNotFound();
        const item = await currentProjection(ctx, viewer, claims.ref);
        if (item.file.viewer !== "html" || !safeEqual(binding, projectionBinding(viewer, item)))
          throw fileNotFound();
        const bytes = await sharedBytes(ctx, viewer, item, FILE_LIMITS.previewMaxBytes);
        if (installed) {
          const latest = await currentProjection(ctx, viewer, claims.ref);
          if (!safeEqual(binding, projectionBinding(viewer, latest)) || !(await stillCurrent()))
            throw fileNotFound();
        } else if (!(await sessionAlive(session)) || Date.now() >= claims.exp * 1000) throw fileNotFound();
        return reply.type("text/html; charset=utf-8").send(bytes);
      }
      const read = await refs().readBytes(viewer, claims.ref, { maxBytes: FILE_LIMITS.previewMaxBytes });
      if (read === null) throw fileNotFound();
      if (read === "too_large") throw tooLarge();
      // (5) Exactly the version the viewer opened; (6) still an HTML file.
      if (read.description.version !== version)
        throw new HttpError(
          410,
          "preview_file_changed",
          "This file changed. Open it again to see the new version.",
        );
      if (viewerKindOf(read.description.name) !== "html") throw notHtml();
      if (installed) {
        const latest = await refs().describe(viewer, claims.ref);
        if (
          !latest ||
          latest.version !== version ||
          viewerKindOf(latest.name) !== "html" ||
          !(await stillCurrent())
        )
          throw fileNotFound();
      }
      return reply.type("text/html; charset=utf-8").send(read.bytes);
    },
  );
}
