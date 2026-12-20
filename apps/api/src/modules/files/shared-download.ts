import { Readable } from "node:stream";
import { IdParams, type SharedFileRef, SharedFileVersion } from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type App, tenant } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { contentDisposition } from "../artifact";
import { privatePerson } from "../identity";
import type { FilesRouteCtx } from "./index";
import { mediaRange } from "./media-range";
import { fileNotFound } from "./saved";
import { currentProjection, SHARED_CHUNK, sharedPart } from "./shared-bytes";

/** Always proxy shared bytes. Response buffering is bounded even for a slow or disconnected recipient. */
export async function serveShared(
  ctx: FilesRouteCtx,
  req: FastifyRequest,
  reply: FastifyReply,
  ref: SharedFileRef,
  typeFor?: (name: string) => string,
) {
  reply
    .header("cache-control", "private, no-store")
    .header("x-content-type-options", "nosniff")
    .header("referrer-policy", "no-referrer")
    .header("content-security-policy", "sandbox; default-src 'none'");
  const viewer = await privatePerson(ctx.core, req);
  const item = await currentProjection(ctx, viewer, ref);
  markDecided(req);
  if (!item.file.canDownload) throw fileNotFound();
  const { bytes: size, name } = item.file;
  const type = typeFor ? typeFor(name) : "application/octet-stream";
  const partial = req.headers.range !== undefined;
  const requested = partial ? mediaRange(req.headers.range, size) : { offset: 0, length: size };
  if (!requested || req.headers["if-range"] !== undefined)
    return reply.code(416).header("content-range", `bytes */${size}`).send();
  const { offset, length } = requested;
  const signal = new AbortController();
  const abort = () => signal.abort();
  reply.raw.once("close", abort);
  req.raw.once("aborted", abort);
  const first = await sharedPart(ctx, viewer, item, offset, Math.min(length, SHARED_CHUNK), signal.signal);
  await ctx.core.db.withTenant(tenant(req), (tx) =>
    ctx.core.audit.record(
      tx,
      reviewEvent("file_share.read", {
        resourceId: ref.itemId,
        requesterId: viewer.userId,
        revision: ref.version,
      }),
    ),
  );
  await currentProjection(ctx, viewer, ref);
  reply
    .type(type)
    .header("accept-ranges", "bytes")
    .header("content-length", length)
    .header("content-disposition", contentDisposition(name, typeFor ? "inline" : "attachment"));
  if (partial) reply.code(206).header("content-range", `bytes ${offset}-${offset + length - 1}/${size}`);
  if (first.length === length) return reply.send(first);
  async function* stream() {
    if (!signal.signal.aborted) yield first;
    for (let at = offset + first.length; at < offset + length && !signal.signal.aborted; at += SHARED_CHUNK) {
      const chunk = await sharedPart(
        ctx,
        viewer,
        item,
        at,
        Math.min(SHARED_CHUNK, offset + length - at),
        signal.signal,
      );
      if (!signal.signal.aborted) yield chunk;
    }
  }
  return reply.send(Readable.from(stream(), { objectMode: false, highWaterMark: SHARED_CHUNK }));
}

export function registerSharedDownload(app: App, ctx: FilesRouteCtx) {
  app.get(
    "/files/shared/:id/download",
    {
      config: { authz: "user" },
      onRequest: ctx.core.identity.requireUser,
      schema: { tags: ["files"], params: IdParams, querystring: SharedFileVersion },
    },
    (req, reply) => serveShared(ctx, req, reply, { root: "shared", itemId: req.params.id, ...req.query }),
  );
}
