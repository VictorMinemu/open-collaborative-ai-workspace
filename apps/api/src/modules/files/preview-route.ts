import {
  FILE_LIMITS,
  FILE_SENTENCES,
  type FileRef,
  PreviewTokenRequest,
  PreviewTokenResponse,
  viewerKindOf,
} from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import type { Env } from "../../config/env";
import { type App, authOf, tenant } from "../../core";
import { HttpError } from "../../lib/errors";
import type { FileRefResolver, FileViewer } from "../../lib/file-refs";
import { PREVIEW_PATH } from "../../lib/preview-host";
import type { FilesRouteCtx } from "./index";
import { mintPreviewToken, previewKey, readPreviewToken } from "./preview-token";

/**
 * The isolated HTML preview (07.25-27; D-13, D-14, D-15, D-34, D-35, D-37; UI-SPEC § 6.2, R14): a short-lived capability
 * token minted as the signed-in viewer (`POST /files/preview-token { ref }` → `{ url, expiresAt }`) and a session-free,
 * frame-only fetch (`GET /files/preview?t=`, exactly `PREVIEW_PATH`, confined to the preview host by
 * lib/preview-host.ts when `OCW_FILE_PREVIEW_ORIGIN` is set) that re-decides the file as the token's user through
 * `ctx.fileRefs` and serves its bytes under a CSP whose `sandbox` gives the document an opaque origin with no network.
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

const PreviewQuery = z.object({ t: z.string().optional() });

export function registerPreviewRoutes(app: App, ctx: FilesRouteCtx): void {
  const { core } = ctx;
  const env = core.env;
  const tags = ["files"];
  const key = previewKey(env.OCW_ENCRYPTION_KEY);
  const csp = previewCsp(frameAncestorsOf(env));
  const urlOrigin = env.OCW_FILE_PREVIEW_ORIGIN ?? new URL(env.OCW_PUBLIC_API_URL).origin;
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
      schema: { tags, body: PreviewTokenRequest, response: { 200: PreviewTokenResponse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { organizationId, userId } = authOf(req);
      const { ref } = req.body;
      const description = await refs().describe({ organizationId, userId }, ref);
      if (!description) throw fileNotFound();
      markDecided(req);
      if (viewerKindOf(description.name) !== "html")
        throw new HttpError(422, "preview_not_html", "Only HTML files open in this preview.");
      if (description.size > FILE_LIMITS.previewMaxBytes || description.version === null)
        throw new HttpError(413, "preview_too_large", "This file is too large to preview.");
      const exp = Math.floor(Date.now() / 1000) + FILE_LIMITS.previewTokenTtlSeconds;
      const token = mintPreviewToken(key, { organizationId, userId, ref, version: description.version, exp });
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
      onRequest: async (req: FastifyRequest) => {
        if (req.headers["sec-fetch-dest"] !== "iframe")
          throw new HttpError(403, "preview_frame_only", "This preview only opens inside the app.");
      },
      onSend: async (_req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
        reply.header("content-security-policy", csp);
        reply.header("x-content-type-options", "nosniff");
        reply.header("referrer-policy", "no-referrer");
        reply.header("cache-control", "no-store");
        return payload;
      },
    },
    async (req, reply) => {
      const claims = readPreviewToken(key, req.query.t ?? "", new Date());
      if (claims === null || claims === "expired")
        throw new HttpError(404, "preview_token_invalid", "This preview link isn't valid.");
      const viewer: FileViewer = { organizationId: claims.organizationId, userId: claims.userId };
      const read = await refs().readBytes(viewer, claims.ref, { maxBytes: FILE_LIMITS.previewMaxBytes });
      if (read === null || read === "too_large") throw fileNotFound();
      return reply.type("text/html; charset=utf-8").send(read.bytes);
    },
  );
}
