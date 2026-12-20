import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BOT_FILE_LIMITS,
  FOLDER_LIMITS,
  FolderTransferRequest,
  FolderTransferStatus,
  IdParams,
} from "@ocw/contracts";
import type { FastifyRequest } from "fastify";
import type { App } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { checkDeviceHttp, type DeviceRef, deviceJwtOnly, deviceStreamGuard } from "../device";
import { guardTransferStream, sharedTransferSlots } from "../work-session";
import type { FolderServices } from "./grants";
import {
  claimTransfer,
  finishTransfer,
  folderObjectKey,
  prepareTransfer,
  transferDeadline,
} from "./transfers";

const busy = () => new HttpError(503, "busy", "Retry this transfer shortly");
const failed = () => new HttpError(409, "transfer_failed", "The transfer could not be verified");
function field(req: FastifyRequest, key: string) {
  const value = req.headers[key];
  return typeof value === "string" ? value : "";
}
const refOf = (req: FastifyRequest) => ({
  device: req.device as DeviceRef,
  linkId: field(req, "x-ocw-folder-link"),
  operationId: IdParams.parse(req.params).id,
});

export function registerFolderTransfers(app: App, s: FolderServices) {
  const slots = sharedTransferSlots(s.core),
    active = new Set<string>();
  const base = "/runtime/local-folders/transfers/:id";
  const auth = { config: { authz: "device" as const }, onRequest: deviceJwtOnly(s.core, s.permissions) };
  app.register(async (scope) => {
    if (scope.hasContentTypeParser("application/octet-stream"))
      scope.removeContentTypeParser("application/octet-stream");
    scope.addContentTypeParser("application/octet-stream", (_req, payload, done) => done(null, payload));
    scope.post(
      base + "/prepare",
      {
        ...auth,
        schema: {
          hide: true,
          params: IdParams,
          body: FolderTransferRequest,
          response: { 200: FolderTransferStatus },
        },
      },
      async (req, reply) => {
        reply.header("cache-control", "no-store");
        const status = await prepareTransfer(s, refOf(req), FolderTransferRequest.parse(req.body));
        if (!status) throw notFound();
        return status;
      },
    );
    for (const method of ["PUT", "GET"] as const) {
      scope.route({
        method,
        url: base,
        ...auth,
        exposeHeadRoute: false,
        bodyLimit: FOLDER_LIMITS.archive,
        schema: { hide: true, params: IdParams },
        handler: async (req, reply) => {
          const ref = refOf(req),
            { deviceId, organizationId } = ref.device,
            storage = s.storage;
          const upload = method === "PUT";
          reply.header("cache-control", "no-store");
          if (upload) reply.header("connection", "close");
          if (!storage || active.has(deviceId)) throw busy();
          if (
            upload &&
            (!(req.body instanceof Readable) ||
              field(req, "content-type") !== "application/octet-stream" ||
              !/^[1-9]\d{0,7}$/.test(field(req, "content-length")) ||
              field(req, "transfer-encoding") ||
              field(req, "content-encoding"))
          )
            throw failed();
          const release = slots.take(organizationId);
          if (!release) throw busy();
          active.add(deviceId);
          try {
            const t = await claimTransfer(s, ref, {
              claimId: field(req, "x-ocw-folder-claim"),
              digest: field(req, "x-ocw-folder-digest"),
              direction: upload ? "upload" : "download",
              ...(upload ? { length: Number(req.headers["content-length"]) } : {}),
            });
            if (!t) throw notFound();
            const key = folderObjectKey(organizationId, t.objectId);
            const abort = new AbortController(),
              { signal } = abort;
            const guard = guardTransferStream({
              deadlineMs: transferDeadline(t),
              idleMs: BOT_FILE_LIMITS.transferIdleMs,
              onExpire: () => {
                abort.abort();
                req.raw.destroy();
                reply.raw.destroy();
              },
            });
            const hash = createHash("sha256");
            let verified = false;
            try {
              if (upload) {
                const body = req.body as Readable;
                await pipeline(
                  body,
                  deviceStreamGuard(s.core, ref.device),
                  guard.meter,
                  async (stream) => {
                    const stored = await storage.putStream(key, stream, {
                      contentType: "application/octet-stream",
                      maxBytes: t.bytes,
                      signal,
                      onChunk: (chunk) => hash.update(chunk),
                    });
                    verified = stored.bytes === t.bytes && hash.digest("hex") === t.sha256;
                  },
                  { signal },
                );
              } else {
                const body = await storage.stream(key, signal);
                let count = 0;
                const inspect = new Transform({
                  transform(chunk: Buffer, _enc, done) {
                    count += chunk.length;
                    if (count > t.bytes) return done(failed());
                    hash.update(chunk);
                    done(null, chunk);
                  },
                  flush(done) {
                    verified = count === t.bytes && hash.digest("hex") === t.sha256;
                    done(verified ? null : failed());
                  },
                });
                try {
                  await checkDeviceHttp(s.core, ref.device);
                } catch (error) {
                  body.destroy();
                  throw error;
                }
                reply.hijack();
                reply.raw.writeHead(200, {
                  "cache-control": "no-store",
                  "content-length": t.bytes,
                  "content-type": "application/octet-stream",
                  "x-content-type-options": "nosniff",
                });
                await pipeline(body, guard.meter, inspect, deviceStreamGuard(s.core, ref.device), reply.raw, {
                  signal,
                });
              }
            } catch {
              verified = false;
            } finally {
              guard.clear();
            }
            // On ambiguous database failure leave the private object to the
            // retention job. A lost completion reply may follow a committed write.
            let completed: boolean;
            try {
              await checkDeviceHttp(s.core, ref.device);
              completed = !!(await finishTransfer(s, ref, t, verified && !signal.aborted));
            } catch (error) {
              if (upload) await storage.remove([key]).catch(() => undefined);
              throw error;
            }
            if (!completed) {
              if (upload) await storage.remove([key]).catch(() => undefined);
              if (!reply.sent) throw failed();
              return;
            }
            if (upload) return { ok: true };
          } finally {
            active.delete(deviceId);
            release();
          }
        },
      });
    }
  });
}
