import {
  CONVERT_LIMITS,
  DOCUMENT_EXTENSIONS,
  DOCUMENT_REFUSAL_CODES,
  DocumentPreviewPending,
  type SandboxdConvertInput,
} from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, authOf } from "../../core";
import { HttpError } from "../../lib/errors";
import { SandboxdRefusedError } from "../sandbox";
import type { FilesRouteCtx } from "./index";
import { readRendition, type Source, writeRendition } from "./renditions";
import { previewSource, refusePreview, viewerQuery } from "./viewer-source";

type Input = Source & { bytes: Buffer; ext: string };

async function takeConversion(ctx: FilesRouteCtx, { viewer }: Source) {
  if (!ctx.sandbox.client || !ctx.storage) refusePreview("unavailable");
  const key = "ocw:files:convert:" + viewer.organizationId + ":" + viewer.userId;
  const usage = await ctx.core.bus.pub.eval(
    "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],3600) end; return n",
    { keys: [key], arguments: [] },
  );
  if (Number(usage) > 30) refusePreview("rate_limited");
}

async function convert(ctx: FilesRouteCtx, source: Input, request: SandboxdConvertInput) {
  const client = ctx.sandbox.client;
  if (!client) refusePreview("unavailable");
  try {
    const answer = await client.call("convert", request, { timeoutMs: CONVERT_LIMITS.timeoutMs + 10_000 });
    if (!answer.ok) refusePreview(answer.code === "unsupported" ? "failed" : answer.code);
    const bytes = Buffer.from(answer.bytes, "base64");
    if (bytes.length > CONVERT_LIMITS.output) refusePreview("too_large");
    if (
      request.format === "pdf"
        ? !bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))
        : bytes.subarray(0, 2).toString() !== "PK"
    )
      refusePreview("failed");
    await source.recheck?.();
    await writeRendition(ctx, source, request.format === "pdf" ? "document_pdf" : "workbook_xlsx", bytes);
    return bytes;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (err instanceof SandboxdRefusedError) {
      if (
        err.code === "update_pending" ||
        err.code === "too_large" ||
        err.code === "timeout" ||
        err.code === "busy"
      )
        refusePreview(err.code);
    }
    refusePreview("unavailable");
  }
}

export async function convertWorkbook(ctx: FilesRouteCtx, source: Input, ext: "xls" | "ods") {
  const cached = await readRendition(ctx, source, "workbook_xlsx");
  if (cached) return cached;
  await takeConversion(ctx, source);
  return convert(ctx, source, { format: "xlsx", ext, bytes: source.bytes.toString("base64") });
}

/** The Redis lease coalesces browser retries and different API replicas. Re-decide the source on each GET. */
export async function documentPreviewFor(ctx: FilesRouteCtx, source: Input) {
  const cached = await readRendition(ctx, source, "document_pdf");
  if (cached) return cached;
  const redis = ctx.core.bus.pub;
  const key = "ocw:files:pdf:" + source.viewer.organizationId + ":" + source.sha256;
  const state = await redis.get(key);
  if (state === "converting") return null;
  for (const code of DOCUMENT_REFUSAL_CODES) if (code === state) refusePreview(code);
  if (!ctx.sandbox.client || !ctx.storage) refusePreview("unavailable");
  const acquired = await redis.set(key, "converting", { NX: true, EX: 95 });
  if (!acquired) return null;
  try {
    // A previous writer can finish between our first lookup and acquiring the lease.
    const ready = await readRendition(ctx, source, "document_pdf");
    if (ready) {
      await redis.del(key);
      return ready;
    }
    await takeConversion(ctx, source);
  } catch (err) {
    await redis.del(key);
    throw err;
  }
  const ext = source.ext as (typeof DOCUMENT_EXTENSIONS)[number];
  void convert(ctx, source, { format: "pdf", ext, bytes: source.bytes.toString("base64") })
    .then(
      () => redis.del(key),
      (err) => redis.set(key, err instanceof HttpError ? err.code : "failed", { EX: 15 }),
    )
    .catch(() => ctx.core.log.warn("document conversion lease failed"));
  return null;
}

export function registerDocumentRoutes(app: App, ctx: FilesRouteCtx) {
  app.get(
    "/files/document",
    {
      config: { authz: "user" },
      onRequest: ctx.core.identity.requireUser,
      schema: { tags: ["files"], querystring: viewerQuery },
    },
    async (req, reply) => {
      markDecided(req);
      reply.header("cache-control", "no-store");
      const source = await previewSource(ctx, authOf(req), req.query.ref, DOCUMENT_EXTENSIONS);
      const bytes = await documentPreviewFor(ctx, source);
      await source.recheck?.();
      if (!bytes)
        return reply
          .code(202)
          .header("retry-after", "1")
          .send(DocumentPreviewPending.parse({ status: "converting" }));
      return reply
        .header("content-security-policy", "sandbox; default-src 'none'")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", "inline")
        .type("application/pdf")
        .send(bytes);
    },
  );
}
