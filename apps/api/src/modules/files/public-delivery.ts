import { createHash, createHmac, hkdfSync } from "node:crypto";
import { Readable } from "node:stream";
import { FILE_LIMITS, PUBLIC_FILE_LIMITS, PublicFileExchange } from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { decodeKey } from "../../config/env";
import type { App, Core } from "../../core";
import { publicUnavailable } from "../../lib/public-file-host";
import { contentDisposition, type ObjectStorage } from "../artifact";
import {
  checkPublicStream,
  closePublicStream,
  listForVisitor,
  openPublicStream,
  type PublicStream,
  publicCandidate,
} from "./public-guard";
import { showPublicShell } from "./public-shell";
import { fileNotFound } from "./saved";
import { SHARED_CHUNK } from "./shared-bytes";

/** Publish only a verified, bounded version. The selected objects come from
 * inspected owner text. Authenticate the complete digest before the first byte,
 * and ask for a new decision before each subsequent write to the socket. */
async function serve(
  core: Core,
  storage: ObjectStorage,
  target: PublicStream,
  req: FastifyRequest,
  reply: FastifyReply,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let closing: Promise<void> | undefined;
  const finish = () => {
    controller.abort();
    // A worker crash or failed cleanup still has a bounded, charged lease.
    closing ??= closePublicStream(core, target).catch(() => undefined);
    return closing;
  };
  const abort = () => {
    void finish();
  };
  reply.raw.once("close", abort);
  reply.raw.once("finish", abort);
  req.raw.once("aborted", abort);
  try {
    const file = await checkPublicStream(core, target);
    if (file.bytes > FILE_LIMITS.textEditMaxBytes || !storage.readRange) throw fileNotFound();
    const live = async () => {
      signal.throwIfAborted();
      const now = await checkPublicStream(core, target);
      if (now.digest !== file.digest || now.key !== file.key || now.bytes !== file.bytes)
        throw fileNotFound();
      signal.throwIfAborted();
    };
    const parts: Buffer[] = [];
    const hash = createHash("sha256");
    for (let i = 0; i < file.bytes; i += SHARED_CHUNK) {
      await live();
      const length = Math.min(SHARED_CHUNK, file.bytes - i);
      const bytes = Buffer.from(await storage.readRange(file.key, i, length, signal));
      if (bytes.length !== length) throw fileNotFound();
      hash.update(bytes);
      parts.push(bytes);
    }
    if (hash.digest("hex") !== file.digest) throw fileNotFound();
    await live();
    reply
      .type("application/octet-stream")
      .header("Content-Disposition", contentDisposition(file.name, "attachment"))
      .header("Content-Length", file.bytes)
      .header("Accept-Ranges", "none");
    if (parts.length <= 1) return reply.send(parts[0] ?? Buffer.alloc(0));
    async function* write() {
      for (const data of parts) {
        try {
          await live();
        } catch {
          reply.raw.destroy();
          return;
        }
        yield data;
      }
    }
    return reply.send(Readable.from(write(), { objectMode: false, highWaterMark: SHARED_CHUNK }));
  } catch {
    await finish();
    return publicUnavailable(reply);
  }
}
export function registerPublicDelivery(app: App, core: Core, storage: ObjectStorage | null) {
  if (!core.env.OCW_PUBLIC_FILE_ORIGIN) return;
  const master = decodeKey(core.env.OCW_ENCRYPTION_KEY);
  if (!master) throw new Error("Invalid server key");
  const key = Buffer.from(hkdfSync("sha256", master, "", "ocw.public-file.rate.v1", 32));
  const linkIds = new WeakMap<FastifyRequest, string>();
  const addresses = app.createRateLimit({
    max: PUBLIC_FILE_LIMITS.perAddress,
    timeWindow: 60_000,
    keyGenerator: (req: FastifyRequest) =>
      `public-file-ip:${createHmac("sha256", key).update(req.ip).digest("hex")}`,
  });
  const links = app.createRateLimit({
    max: PUBLIC_FILE_LIMITS.perLink,
    timeWindow: 60_000,
    keyGenerator: (req: FastifyRequest) => `public-file-link:${linkIds.get(req)}`,
  });
  const options = { config: { authz: "public" as const, cors: false as const }, schema: { hide: true } };
  app.get("/shared-file", { ...options, exposeHeadRoute: false }, async (_, reply) => showPublicShell(reply));
  app.post(
    "/shared-file/exchange",
    {
      ...options,
      bodyLimit: 512,
      onRequest: async (req, reply) => {
        const verdict = await addresses(req);
        if (!verdict.isAllowed && verdict.isExceeded) return publicUnavailable(reply);
      },
    },
    async (req, reply) => {
      try {
        if (!storage?.readRange) return publicUnavailable(reply);
        const input = PublicFileExchange.safeParse(req.body);
        if (!input.success) return publicUnavailable(reply);
        const candidate = await publicCandidate(core, input.data.token);
        linkIds.set(req, candidate.linkId);
        const verdict = await links(req);
        if (!verdict.isAllowed && verdict.isExceeded) return publicUnavailable(reply);
        if (input.data.action === "list") return reply.send(await listForVisitor(core, candidate));
        const lease = await openPublicStream(core, candidate, input.data.itemId);
        return serve(core, storage, lease, req, reply);
      } catch {
        return publicUnavailable(reply);
      }
    },
  );
}
