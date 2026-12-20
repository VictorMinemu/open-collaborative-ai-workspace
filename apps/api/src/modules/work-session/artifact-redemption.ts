import { once } from "node:events";
import { finished } from "node:stream/promises";
import { ServerSessionAction, SessionArtifactRedeemQuery } from "@ocw/contracts";
import { type Tx, workSessions } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { markDecided } from "../../authz";
import { type Core, tenant } from "../../core";
import { notFound } from "../../lib/errors";
import {
  ARTIFACT_CHUNK_BYTES,
  contentDisposition,
  readSessionArtifactPart,
  readSessionArtifactPreview,
} from "../artifact";
import { reauthorizeArtifactLink } from "./artifact-links";

type Deps = Parameters<typeof reauthorizeArtifactLink>[1];
type Receipt = NonNullable<Awaited<ReturnType<typeof reauthorizeArtifactLink>>>;
type Operation = "redeem" | "validate";
type Outcome = "success" | "partial" | "aborted" | "denied" | "validated";
type Viewer = ReturnType<typeof tenant>;
const privateHeaders = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "sandbox; default-src 'none'",
};

// RFC 9110 single byte range. Multiple ranges and conditional fallback to
// the whole original are deliberately unsupported.
function byteRange(value: string, size: number) {
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(value);
  if (!match || !size || (!match[1] && !match[2])) return null;
  const first = Number(match[1]),
    last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  const offset = match[1] ? first : Math.max(size - last, 0);
  const end = match[1] && match[2] ? Math.min(size - 1, last) : size - 1;
  if (offset >= size || end < offset) return null;
  return { offset, length: end - offset + 1 };
}

async function record(
  tx: Tx,
  core: Core,
  viewer: Viewer,
  file: Receipt | null,
  operation: Operation,
  result: Outcome,
) {
  const [session] = file
    ? await tx
        .select({ deviceId: workSessions.deviceId })
        .from(workSessions)
        .where(eq(workSessions.id, file.sessionId))
    : [];
  await core.audit.record(tx, {
    action: `work_session.artifact_${operation === "validate" ? "validate" : (file?.action ?? "redeem")}`,
    resourceType: "session_artifact",
    resourceId: file?.item.artifactId ?? null,
    deviceId: session?.deviceId ?? null,
    sessionId: file?.sessionId ?? null,
    result: result === "denied" ? "denied" : result === "aborted" ? "error" : "success",
    metadata: { outcome: result, ...(file ? { version: file.item.version } : {}) },
  });
  if (operation === "redeem" && file?.action === "download" && result === "success" && viewer.userId) {
    const event = ServerSessionAction.parse({
      type: "file.downloaded",
      fileId: file.item.artifactId,
      sessionId: file.sessionId,
      userId: viewer.userId,
    });
    const stream = `user:${viewer.userId}`;
    await core.realtime.lockStreams(tx, [stream]);
    await core.realtime.appendEvent(tx, stream, event.type, event);
  }
}

export async function redeemSessionArtifact(
  deps: Deps,
  req: FastifyRequest,
  reply: FastifyReply,
  operation: Operation,
) {
  const { core } = deps;
  const viewer = tenant(req);
  const raw = reply.raw;
  reply.headers(privateHeaders);
  function startResponse() {
    // Raw streaming bypasses Fastify's final header merge. Copy only the
    // application's CORS decision, never the request's Origin.
    const vary = reply.getHeader("vary");
    if (vary !== undefined) raw.setHeader("vary", vary);
    const origin = reply.getHeader("access-control-allow-origin");
    if (
      typeof origin === "string" &&
      origin !== "*" &&
      reply.getHeader("access-control-allow-credentials") === "true"
    ) {
      raw.setHeader("access-control-allow-origin", origin);
      raw.setHeader("access-control-allow-credentials", "true");
      raw.setHeader("access-control-expose-headers", "Content-Disposition");
    }
    started = true;
    reply.hijack();
  }
  const controller = new AbortController();
  const cancel = () => {
    if (!raw.writableFinished) controller.abort();
  };
  raw.once("close", cancel);
  req.raw.once("aborted", cancel);
  let file: Receipt | null = null;
  let result: Outcome = "denied";
  let started = false;
  try {
    const query = SessionArtifactRedeemQuery.safeParse(req.query);
    if (req.validationError || !query.success || req.method !== "GET") throw notFound();
    const { token } = query.data;
    if (req.url !== `/api/v1/work-artifacts/${operation}?token=${token}`) throw notFound();
    const partial = req.headers.range !== undefined;
    if (operation === "validate") {
      // Commit the final authorization and its audit together before the device
      // can release its draft. This operation never opens bytes or issues links.
      if (partial || req.headers["if-range"] !== undefined) throw notFound();
      file = await core.db.withTenant(viewer, async (tx) => {
        const live = await reauthorizeArtifactLink(tx, deps, token, "download");
        if (!live) throw notFound();
        await record(tx, core, viewer, live, operation, "validated");
        controller.signal.throwIfAborted();
        if (live.expiresAt.getTime() <= Date.now()) throw notFound();
        return live;
      });
      markDecided(req);
      result = "validated";
      return reply.code(204).send();
    }
    const current = () =>
      core.db.withTenant(viewer, (tx) => reauthorizeArtifactLink(tx, deps, token, file?.action));
    file = await current();
    if (!file) throw notFound();
    const original = file;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Math.max(1, original.expiresAt.getTime() - Date.now())),
    ]);
    const check = async () => {
      signal.throwIfAborted();
      const live = await current();
      if (
        !live ||
        live.linkId !== original.linkId ||
        live.item.version !== original.item.version ||
        live.item.artifactId !== original.item.artifactId ||
        live.item.sizeBytes !== original.item.sizeBytes ||
        live.expiresAt.getTime() <= Date.now()
      )
        throw notFound();
      signal.throwIfAborted();
    };
    markDecided(req);
    const { item } = original;
    const size = item.sizeBytes;
    const target = {
      organizationId: viewer.organizationId,
      sessionId: original.sessionId,
      publisherId: original.publisherId,
      item,
    };
    if (original.action === "preview") {
      if (partial || req.headers["if-range"] !== undefined) return reply.code(416).send();
      await check();
      const preview = await readSessionArtifactPreview(core, target, signal);
      try {
        await check();
        startResponse();
        raw.writeHead(200, {
          ...privateHeaders,
          "content-type": "text/plain; charset=utf-8",
          "content-length": preview.length,
          "content-disposition": "inline",
          "accept-ranges": "none",
        });
        raw.end(preview);
        await finished(raw, { signal, cleanup: true });
        result = "success";
      } finally {
        preview.fill(0);
      }
      return;
    }
    if (original.action !== "download") throw notFound();
    const range = partial ? byteRange(req.headers.range!, size) : { offset: 0, length: size };
    if (!range || req.headers["if-range"] !== undefined) {
      return reply.code(416).header("content-range", `bytes */${size}`).send();
    }
    const end = range.offset + range.length;
    let at = range.offset;
    do {
      const length = Math.min(ARTIFACT_CHUNK_BYTES, end - at);
      await check();
      const chunk = await readSessionArtifactPart(core, target, at, length, signal);
      let handedOff = false;
      try {
        if (chunk.byteLength !== length) throw notFound();
        // An outstanding drain or a slow authenticated read can cross a
        // revocation. Never queue a chunk without a new transaction here.
        if (raw.writableNeedDrain) await once(raw, "drain", { signal });
        await check();
        if (!started) {
          startResponse();
          raw.writeHead(partial ? 206 : 200, {
            ...privateHeaders,
            "content-type": "application/octet-stream",
            "content-length": range.length,
            "content-disposition": contentDisposition(item.filename, "attachment"),
            "accept-ranges": "bytes",
            ...(partial ? { "content-range": `bytes ${range.offset}-${end - 1}/${size}` } : {}),
          });
        }
        const accepted = raw.write(chunk, () => {
          chunk.fill(0);
        });
        handedOff = true;
        if (!accepted) await once(raw, "drain", { signal });
        at += length;
      } finally {
        if (!handedOff) chunk.fill(0);
      }
    } while (at < end);
    raw.end();
    await finished(raw, { signal, cleanup: true });
    result = range.length === size ? "success" : "partial";
  } catch {
    if (started || controller.signal.aborted) {
      result = "aborted";
      if (!raw.destroyed) raw.destroy();
      return;
    }
    throw notFound(
      file?.action === "preview" ? "This preview is unavailable." : "Session artifact unavailable",
    );
  } finally {
    req.raw.off("aborted", cancel);
    raw.off("close", cancel);
    if (result !== "validated") {
      await core.db.withTenant(viewer, (tx) => record(tx, core, viewer, file, operation, result));
    }
  }
}
