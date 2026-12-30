import type { Duplex } from "node:stream";
import type { MessagingCloseReason } from "@ocw/contracts";
import { readBootstrap, wire } from "@ocw/contracts/messaging-wire";
import { startSession, type WorkerSession } from "./lifecycle";
import type { Candidate } from "./socket";
import { createTransport } from "./transport";

function unavailable() {
  return new Error("Controller unavailable");
}
export async function runWorker(
  io: Duplex,
  source: Candidate | null | (() => Promise<Candidate | null>),
  signal?: AbortSignal,
): Promise<MessagingCloseReason> {
  const boot = await readBootstrap(io);
  const controller = wire(io, boot, "worker");
  boot.secret = "";
  // The release loader has no reason to run on an unauthenticated stream.
  const provider =
    typeof source === "function"
      ? await Promise.resolve()
          .then(source)
          .catch(() => null)
      : source;
  let session: WorkerSession | undefined;
  let reason: MessagingCloseReason = "lost";
  async function stop() {
    const limit = setTimeout(() => controller.close(), 3000).unref();
    await session?.stop(false);
    clearTimeout(limit);
    controller.close();
  }
  const abort = () => void stop();
  signal?.addEventListener("abort", abort, { once: true });
  controller.handle(async (frame) => {
    if (!session) throw unavailable();
    switch (frame.kind) {
      case "renew":
        controller.renew(frame.until);
        return { kind: "ack" };
      case "prepare":
        return { kind: "prepared", ticket: await session.prepare(frame.outboxId) };
      case "send":
        return { kind: "result", outcome: await session.send(frame.ticket, frame.permit) };
      case "scope":
        return session.setScope(frame.scope) ? { kind: "ack" } : null;
      case "fetch_history":
        return session.fetchHistory(frame);
      case "personal_send":
        return { kind: "result", outcome: await session.personalSend(frame.ticket, frame.permit) };
      case "stop": {
        reason = "stopped";
        const revoked = await session.stop(frame.revoke);
        setImmediate(() => controller.close());
        return { kind: "stopped", revoked };
      }
      default:
        return null;
    }
  });
  try {
    const started = await controller.request({ kind: "ready", available: !!provider });
    if (!provider) return "unavailable";
    if (started.kind !== "start" || signal?.aborted) throw unavailable();
    // Phase 34: a personal start builds the member's filter (nothing is read until the API sends a scope).
    // A phone asks for a pairing code; the session takes it and this frame no longer holds it.
    const personal =
      started.mode === "personal"
        ? {
            scope: started.scope ?? { mode: "none" as const, chats: [], since: Date.now() },
            ...(started.names ? { names: started.names } : {}),
            ...(started.frames ? { frames: started.frames } : {}),
            ...(started.holdLive ? { holdLive: started.holdLive } : {}),
            ...(started.phoneRetry ? { phoneRetry: started.phoneRetry } : {}),
            ...(started.phone ? { phone: started.phone } : {}),
          }
        : undefined;
    delete started.phone;
    const network = createTransport(boot.proxy, !!personal);
    try {
      session = await startSession({
        provider,
        network,
        revision: started.revision,
        pairing: started.pairing,
        ...(personal ? { personal } : {}),
        scope: boot,
        live: controller.live,
        store: {
          async read(keys) {
            const reply = await controller.request({ kind: "read", keys });
            if (reply.kind !== "values") throw unavailable();
            return reply.values;
          },
          async write(batch) {
            const reply = await controller.request({ kind: "write", batch });
            if (reply.kind !== "committed") throw unavailable();
            return reply.revision;
          },
        },
        async emit(frame) {
          if ((await controller.request(frame)).kind !== "ack") throw unavailable();
        },
        close(code) {
          reason = code;
          void controller
            .request({ kind: "close", reason: code }, 2000)
            .catch(() => {})
            .finally(controller.close);
        },
      });
      await controller.closed;
      return reason;
    } finally {
      await network.close().catch(() => {});
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    controller.close();
    await session?.stop(false);
  }
}
