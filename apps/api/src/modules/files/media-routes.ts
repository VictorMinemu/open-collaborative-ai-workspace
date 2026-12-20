import { extensionOf, FileLocator, MediaUrlAnswer } from "@ocw/contracts";
import { markDecided } from "../../authz";
import { type App, authOf } from "../../core";
import { contentDisposition } from "../artifact";
import { privatePerson } from "../identity";
import type { FilesRouteCtx } from "./index";
import { mediaRange } from "./media-range";
import { fileNotFound } from "./saved";
import { currentProjection } from "./shared-bytes";
import { serveShared } from "./shared-download";
import { parseReference, viewerQuery } from "./viewer-source";

const types: Readonly<Record<string, string>> = {
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
};
const ttlSeconds = 300;
function typeFor(name: string) {
  const ext = extensionOf(name);
  if (!Object.hasOwn(types, ext)) throw fileNotFound();
  return types[ext]!;
}

export { mediaRange } from "./media-range";
export function registerMediaRoutes(app: App, ctx: FilesRouteCtx) {
  const authenticated = { config: { authz: "user" as const }, onRequest: ctx.core.identity.requireUser };
  app.get(
    "/files/media",
    {
      ...authenticated,
      schema: { tags: ["files"], querystring: viewerQuery, response: { 200: MediaUrlAnswer } },
    },
    async (req, reply) => {
      markDecided(req);
      reply.header("cache-control", "no-store");
      const ref = parseReference(req.query.ref, FileLocator);
      const viewer = authOf(req);
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      if (ref.root === "shared") {
        await privatePerson(ctx.core, req);
        const item = await currentProjection(ctx, viewer, ref);
        return {
          url: `/api/v1/files/media/stream?ref=${encodeURIComponent(JSON.stringify(ref))}`,
          expiresAt,
          contentType: typeFor(item.file.name),
        };
      }
      if (ref.root === "sandbox") {
        const desc = await ctx.fileRefs?.describe(viewer, ref, { version: false });
        if (!desc) throw fileNotFound();
        return {
          url: "/api/v1/files/media/stream?ref=" + encodeURIComponent(JSON.stringify(ref)),
          expiresAt,
          contentType: typeFor(desc.name),
        };
      }
      const object = await ctx.fileRefs?.copySource(viewer, ref);
      if (!object || !ctx.storage) throw fileNotFound();
      const contentType = typeFor(object.filename);
      const url = await ctx.storage.presignGet(object.objectKey, {
        ttlSeconds,
        contentType,
        disposition: contentDisposition(object.filename, "inline"),
      });
      return { url, expiresAt, contentType };
    },
  );
  app.get(
    "/files/media/stream",
    { ...authenticated, schema: { tags: ["files"], querystring: viewerQuery } },
    async (req, reply) => {
      markDecided(req);
      reply
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header("accept-ranges", "bytes");
      const ref = parseReference(req.query.ref, FileLocator);
      if (ref.root === "shared") return serveShared(ctx, req, reply, ref, typeFor);
      if (ref.root !== "sandbox") throw fileNotFound();
      const viewer = authOf(req);
      const desc = await ctx.fileRefs?.describe(viewer, ref, { version: false });
      if (!desc) throw fileNotFound();
      const mime = typeFor(desc.name);
      const range = mediaRange(req.headers.range, desc.size);
      const invalid = (size: number) =>
        reply
          .code(416)
          .header("content-range", "bytes */" + size)
          .send();
      if (!range) return invalid(desc.size);
      const part = await ctx.sandbox.personFiles?.chunk(viewer, ref, range.offset, range.length);
      if (!part) throw fileNotFound();
      if (part.size !== desc.size || !part.bytes.length || part.bytes.length > range.length)
        return invalid(part.size);
      const end = range.offset + part.bytes.length - 1;
      return reply
        .code(206)
        .type(mime)
        .header("content-range", "bytes " + range.offset + "-" + end + "/" + part.size)
        .header("content-length", part.bytes.length)
        .send(part.bytes);
    },
  );
}
