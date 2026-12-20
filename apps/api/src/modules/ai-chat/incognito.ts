import { once } from "node:events";
import {
  PRIVATE_AUTHORITY_MS,
  PrivateFrame,
  PrivateLease,
  PrivateOffer,
  PrivateOpen,
  PrivateStatus,
  PrivateStop,
  PrivateTurn,
} from "@ocw/contracts";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import type { App, Core } from "../../core";
import { badRequest } from "../../lib/errors";
import {
  claimPrivateTurn,
  finishPrivate,
  PRIVATE_ABORT,
  type PrivateClaim,
  privateChoice,
  privateControl,
  running,
} from "./incognito-lease";
import { streamPrivateText } from "./run-loop";

const safeHeaders = {
  "cache-control": "private, no-store, max-age=0",
  "x-accel-buffering": "no",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
const hint = z.strictObject({ organizationId: z.uuid(), generationId: z.uuid() });
type Active = { org: string; check: () => void; shutdown: () => void };
const interrupted = () => new DOMException("Private connection closed", "AbortError");

async function writeAnswer(core: Core, reply: FastifyReply, c: PrivateClaim, active: Map<string, Active>) {
  const raw = reply.raw;
  const abort = new AbortController();
  const { signal } = abort;
  const generationId = c.first.id;
  let terminal: "stopped" | "ended" | undefined;
  let disconnected = false,
    complete = false;
  const stop = (reason: "stopped" | "ended") => {
    terminal ??= reason;
    abort.abort(interrupted());
  };
  const lost = () => {
    if (complete) return;
    disconnected = true;
    stop("ended");
  };
  const remote = (text: string) => {
    signal.throwIfAborted();
    if (raw.destroyed) throw interrupted();
    return raw.write(text);
  };
  // Always recheck and write synchronously under the row fence. Drain only after COMMIT.
  // A delayed authority read may complete after timeout but can no longer release anything.
  const guard = async (line?: string) => {
    signal.throwIfAborted();
    const timeout = setTimeout(() => stop("ended"), 2000);
    try {
      return await core.db.withTenant(c.actor, async (tx) => {
        const state = await running(core, tx, c);
        if (state !== "active") stop(state);
        signal.throwIfAborted();
        return line ? remote(line) : true;
      });
    } catch {
      // One failed check is terminal even if the next authority read would succeed.
      stop("ended");
      throw interrupted();
    } finally {
      clearTimeout(timeout);
    }
  };
  const frame = async (value: PrivateFrame) => {
    const sent = await guard(`${JSON.stringify(PrivateFrame.parse(value))}\n`);
    if (!sent) await once(raw, "drain", { signal });
  };
  const heartbeat = () => {
    if (!signal.aborted) void guard().catch(() => stop("ended"));
  };
  const pulse = setInterval(heartbeat, PRIVATE_AUTHORITY_MS - 2500);
  const deadline = setTimeout(
    () => stop("ended"),
    Math.max(0, c.deadline - Math.max(Date.now(), c.admittedAt)),
  );
  const hardClose = () => stop("ended");
  active.set(generationId, { org: c.actor.organizationId, check: heartbeat, shutdown: hardClose });
  raw.once("close", lost);
  raw.once("error", lost);
  reply.hijack();
  try {
    for (const [name, value] of Object.entries(reply.getHeaders()))
      if (value !== undefined) raw.setHeader(name, value);
    raw.writeHead(200, {
      ...safeHeaders,
      "content-type": "application/x-ndjson; charset=utf-8",
    });
    await frame(PrivateFrame.parse({ type: "started", generationId }));
    await streamPrivateText(
      c.inference.resolved,
      c.prompt,
      {
        core,
        organizationId: c.actor.organizationId,
        userId: c.actor.userId,
        producer: "private",
        executionKey: c.leaseId,
        first: c.first,
        async authorize(tx) {
          const state = await running(core, tx, c);
          if (state !== "active") stop(state);
          signal.throwIfAborted();
        },
      },
      signal,
      (text) => frame({ type: "delta", text }),
    );
    await frame({ type: "done" });
    complete = true;
  } catch (error) {
    // No SDK object, parsed validation issue or exception text leaves this branch.
    if (!signal.aborted) {
      try {
        await guard();
      } catch {
        stop("ended");
      }
    }
    if (!terminal) abort.abort(interrupted());
    if (!disconnected && !raw.destroyed && raw.headersSent) {
      const event: PrivateFrame =
        terminal === "stopped"
          ? { type: "stopped" }
          : {
              type: "error",
              code: terminal === "ended" ? "ended" : error instanceof RangeError ? "limit" : "unavailable",
            };
      raw.write(`${JSON.stringify(event)}\n`);
    }
  } finally {
    clearTimeout(deadline);
    clearInterval(pulse);
    active.delete(generationId);
    abort.abort(interrupted());
    try {
      // Only an acknowledged Stop may leave an interrupted conversation open.
      // A failed stream cannot rely on the browser sending a separate End.
      await finishPrivate(core, c, disconnected || (!complete && terminal !== "stopped"));
    } catch {
      if (!raw.destroyed) raw.destroy();
    }
    raw.removeListener("close", lost);
    raw.removeListener("error", lost);
    if (!raw.destroyed) raw.end();
  }
}

export async function registerIncognito(app: App, core: Core, sendLimit: ReturnType<App["rateLimit"]>) {
  const active = new Map<string, Active>();
  const base = "/me/incognito";
  const options = {
    config: { authz: "user" as const },
    onRequest: core.identity.requireUser,
    bodyLimit: 410_000,
  };
  const schema = { tags: ["ai-chat"], querystring: z.strictObject({}) };
  app.get(
    base,
    { ...options, schema: { ...schema, response: { 200: PrivateOffer } } },
    async (req, reply) => {
      reply.headers(safeHeaders);
      return PrivateOffer.parse(await privateChoice(core, req));
    },
  );
  app.post(
    `${base}/open`,
    {
      ...options,
      preHandler: app.rateLimit({
        max: 30,
        timeWindow: "1 minute",
        keyGenerator: (req) => `private-open:${req.auth?.userId ?? req.ip}`,
      }),
      schema: { ...schema, body: PrivateOpen, response: { 201: PrivateLease } },
    },
    async (req, reply) => {
      reply.headers(safeHeaders);
      return reply.status(201).send(PrivateLease.parse(await privateChoice(core, req, req.body.reviewId)));
    },
  );
  for (const op of ["status", "end"] as const) {
    app.post(
      `${base}/${op}`,
      { ...options, schema: { ...schema, body: PrivateStatus, response: { 200: PrivateLease } } },
      async (req, reply) => {
        reply.headers(safeHeaders);
        return privateControl(core, req, req.body.leaseId, op);
      },
    );
  }
  app.post(
    `${base}/stop`,
    { ...options, schema: { ...schema, body: PrivateStop, response: { 200: PrivateLease } } },
    async (req, reply) => {
      reply.headers(safeHeaders);
      return privateControl(core, req, req.body.leaseId, "stop", req.body.generationId);
    },
  );
  app.post(
    `${base}/turn`,
    { ...options, preHandler: sendLimit, schema: { ...schema, body: PrivateTurn } },
    async (req, reply) => {
      reply.headers(safeHeaders);
      if (req.raw.aborted || reply.raw.destroyed) throw badRequest("Connection closed");
      const claim = await claimPrivateTurn(core, req, req.body);
      if (reply.raw.destroyed) {
        await finishPrivate(core, claim, true);
        return;
      }
      return writeAnswer(core, reply, claim, active);
    },
  );
  const unsubscribe = await core.bus.subscribe(PRIVATE_ABORT, (raw) => {
    try {
      const h = hint.parse(JSON.parse(raw));
      const running = active.get(h.generationId);
      if (running?.org === h.organizationId) running.check();
    } catch {
      /* Untrusted hints carry no authority. */
    }
  });
  return async () => {
    for (const a of active.values()) a.shutdown();
    await unsubscribe();
  };
}
