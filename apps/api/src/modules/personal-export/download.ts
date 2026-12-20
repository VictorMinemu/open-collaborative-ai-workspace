import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import {
  IdParams,
  INSTALLED_WORKSPACE_ORIGIN,
  PERSONAL_EXPORT_LIMITS as limits,
  PersonalExportDownload,
} from "@ocw/contracts";
import type { TenantCtx } from "@ocw/db";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { badRequest, notFound } from "../../lib/errors";
import { type ExportContext, type ExportDeps, exportContext } from "./context";
import { readPart } from "./part-store";
import { authorizePart, claimDownload, type DownloadClaim, endDownload } from "./receipts";
import { exportUser } from "./routes";

async function deliver(
  ctx: ExportContext,
  actor: TenantCtx,
  claim: DownloadClaim,
  req: FastifyRequest,
  reply: FastifyReply,
) {
  const stop = new AbortController();
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(3600000)]);
  let ended: Promise<void> | undefined,
    complete = false;
  const finish = (outcome: "completed" | "failed" | "disconnected") => {
    stop.abort();
    ended ??= endDownload(ctx, actor, claim, outcome).catch(() => {
      ctx.core.log.warn(
        { organizationId: claim.organizationId, resourceId: claim.exportId },
        "Export transfer requires reconciliation",
      );
    });
    return ended;
  };
  const close = () => {
    void finish(complete && reply.raw.writableFinished ? "completed" : "disconnected");
  };
  req.raw.once("aborted", close);
  reply.raw.once("close", close);
  reply.raw.once("finish", close);
  const hash = createHash("sha256");
  const count = Math.ceil(claim.bytes / limits.partBytes);
  async function checked(partNo: number) {
    signal.throwIfAborted();
    const current = await authorizePart(ctx, actor, claim, partNo);
    const bytes = await readPart(ctx.storage, current, signal);
    const expected = Math.min(limits.partBytes, claim.bytes - (partNo - 1) * limits.partBytes);
    if (bytes.length !== expected) throw notFound();
    hash.update(bytes);
    if (partNo === count && hash.digest("hex") !== claim.digest) throw notFound();
    const live = await authorizePart(ctx, actor, claim, partNo, partNo === 1);
    if (current.partId !== live.partId || current.digest !== live.digest || current.bytes !== live.bytes)
      throw notFound();
    signal.throwIfAborted();
    return bytes;
  }
  // Verify the first part before setting any attachment headers. Any failure
  // after that aborts the socket, never a short successful download.
  let first: Buffer | undefined;
  try {
    first = await checked(1);
  } catch {
    await finish("failed");
    throw notFound();
  }
  async function* stream() {
    try {
      for (let partNo = 1; partNo <= count; partNo++) {
        const bytes = first ?? (await checked(partNo));
        first = undefined;
        for (let offset = 0; offset < bytes.length; offset += 65536) {
          signal.throwIfAborted();
          yield bytes.subarray(offset, offset + 65536);
        }
      }
      complete = true;
    } catch {
      await finish(signal.aborted ? "disconnected" : "failed");
      reply.raw.destroy();
    }
  }
  return reply
    .type("application/zip")
    .header("content-disposition", 'attachment; filename="personal-data.zip"')
    .header("content-length", claim.bytes)
    .header("accept-ranges", "none")
    .send(Readable.from(stream(), { objectMode: false, highWaterMark: 65536 }));
}

const formType = "application/x-www-form-urlencoded";
const invalid = () => badRequest("Use the download button to request a new copy.", "invalid_download");
function validForm(req: FastifyRequest) {
  const h = req.headers;
  if (
    req.url.includes("?") ||
    h.range !== undefined ||
    h["if-range"] !== undefined ||
    h["content-type"] !== formType
  )
    return false;
  // Electron's main-process session.fetch sends this exact metadata tuple.
  // The installed origin, authenticated viewer and operation have already been
  // checked. Browser form navigation still requires the checks below.
  if (h.origin === INSTALLED_WORKSPACE_ORIGIN)
    return (
      h["x-ocw-client"] === "desktop" &&
      h["x-ocw-workspace"] === "installed" &&
      h["sec-fetch-site"] === "none" &&
      h["sec-fetch-dest"] === "empty" &&
      h["sec-fetch-mode"] === "no-cors"
    );
  return (
    h["sec-fetch-mode"] === "navigate" &&
    h["sec-fetch-dest"] === "iframe" &&
    (h["sec-fetch-site"] === "same-origin" || h["sec-fetch-site"] === "same-site")
  );
}
export function registerDownload(app: App, core: Core, deps: ExportDeps) {
  // Only this one POST accepts a form. Do not put its input in validation
  // errors, JSON body logs, a URL, a redirect or a reusable request object.
  app.register(async (raw) => {
    const scope = raw as App;
    const pending = new WeakMap<FastifyRequest, string>();
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(formType, { parseAs: "string", bodyLimit: 96 }, (req, body, done) => {
      if (typeof body !== "string" || !body.startsWith("receipt=")) return done(invalid());
      const parsed = PersonalExportDownload.safeParse({ receipt: body.slice(8) });
      if (!parsed.success) return done(invalid());
      pending.set(req, parsed.data.receipt);
      done(null, null);
    });
    scope.post(
      "/me/exports/:id/download",
      {
        ...exportUser(core),
        bodyLimit: 96,
        schema: { tags: ["account"], params: IdParams },
      },
      async (req, reply) => {
        const receipt = pending.get(req);
        pending.delete(req);
        if (!receipt || !validForm(req)) throw invalid();
        const actor = tenant(req);
        const ctx = exportContext(core, deps);
        const claim = await claimDownload(ctx, actor, req.params.id, receipt);
        return deliver(ctx, actor, claim, req, reply);
      },
    );
  });
}
