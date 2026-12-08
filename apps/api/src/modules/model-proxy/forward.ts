import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type { ModelProxyProvider } from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type Egress, type EgressPolicy, EgressRefusedError } from "../../lib/egress";
import { type ProxyCaller, proxyRefusal, sendRefusal } from "./auth";
import { passBackHeaders } from "./headers";

/**
 * The model proxy's upstream call (07.18.1, D-01, D-06; RESEARCH §4, Code Example 2).
 *
 * - Through the egress guard only, under the stream policy: no total deadline and no body cap (a generation can run for
 *   many minutes), headers within 10 minutes, at most 330 s between body chunks (above the CLIs' own 300 s idle
 *   watchdogs), https required, every address rule unchanged. The URL is built by the route from a fixed host.
 * - The client's disconnect aborts the upstream request (the provider stops generating).
 * - The answer streams back unbuffered through Fastify's own reply (`reply.send(stream)`, never a hijack), so onSend
 *   hooks and the authorization check run: the upstream status, the provider's allow-listed headers, and a
 *   cache-control that forbids storing and transforming, plus `x-accel-buffering: no`, so no proxy in front
 *   compresses or buffers SSE.
 * - No database transaction is open here: the caller authenticated and committed first.
 * - Nothing here logs a body, a header map, an SSE line or a credential; only ids, a status and an egress code.
 */

/** The stream policy every model-proxy upstream call uses. */
export const MODEL_PROXY_STREAM_POLICY: EgressPolicy = {
  requireHttps: true,
  stream: { headersTimeoutMs: 600_000, idleTimeoutMs: 330_000 },
};

/**
 * A hook on the upstream answer, for plan 13 (usage records and limit signals). Today no route passes one. Its methods
 * see bytes and the upstream status only; they must never log or store them (D-10), and must not throw.
 */
export interface StreamObserver {
  /** The upstream answered (before any byte reached the client). */
  onResponse?(status: number, headers: Headers): void;
  /** One body chunk as it passes to the client, unchanged. */
  onChunk?(chunk: Uint8Array): void;
  /** The body ended: `completed` (all bytes passed), `failed` (upstream error or client abort). */
  onEnd?(outcome: "completed" | "failed"): void;
}

export interface ForwardInput {
  /** The egress guard of this API (`egressFor(core.env)`). */
  egress: Egress;
  provider: ModelProxyProvider;
  caller: ProxyCaller;
  /** The upstream URL: the provider's fixed host + a documented path (built by the route, never from the request). */
  url: string;
  method: "GET" | "POST";
  /** The upstream request headers (`anthropicUpstreamHeaders`). */
  headers: Headers;
  /** The client's exact body bytes (POST); never rewritten. */
  body?: Buffer;
  req: FastifyRequest;
  reply: FastifyReply;
  observer?: StreamObserver;
}

/**
 * Makes the upstream request and streams its answer back. Resolves with the reply once it was handed to Fastify
 * (the stream continues after that). An egress refusal before the upstream answered → 502 in the provider's envelope.
 */
export async function forwardUpstream(input: ForwardInput): Promise<FastifyReply> {
  const { req, reply, provider, caller, observer } = input;
  const abort = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableFinished) abort.abort();
  };
  reply.raw.on("close", onClose);
  let upstream: Response;
  try {
    upstream = await input.egress.fetch(
      input.url,
      {
        method: input.method,
        headers: input.headers,
        ...(input.body ? { body: input.body } : {}),
        signal: abort.signal,
      },
      MODEL_PROXY_STREAM_POLICY,
    );
  } catch (err) {
    reply.raw.off("close", onClose);
    const code =
      err instanceof EgressRefusedError ? err.code : abort.signal.aborted ? "client_closed" : "error";
    req.log.warn(
      { code, sessionId: caller.session?.sessionId ?? null, accountId: caller.account.id },
      "model proxy upstream request failed",
    );
    return sendRefusal(
      reply,
      proxyRefusal(provider, 502, "api_error", "The model provider could not be reached. Try again."),
    );
  }
  observer?.onResponse?.(upstream.status, upstream.headers);
  reply.status(upstream.status);
  for (const [name, value] of Object.entries(passBackHeaders(upstream.headers, provider))) {
    reply.header(name, value);
  }
  reply.header("cache-control", "no-store, no-transform");
  reply.header("x-accel-buffering", "no");
  if (!upstream.body) {
    reply.raw.off("close", onClose);
    observer?.onEnd?.("completed");
    return reply.send();
  }
  let ended = false;
  let body = upstream.body;
  if (observer?.onChunk || observer?.onEnd) {
    body = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          observer.onChunk?.(chunk);
          controller.enqueue(chunk);
        },
        flush() {
          ended = true;
          observer.onEnd?.("completed");
        },
      }),
    );
  }
  const stream = Readable.fromWeb(body as unknown as NodeWebReadableStream<Uint8Array>);
  stream.once("error", () => {
    // The upstream failed mid-body or the client went away: Fastify destroys the response; nothing is logged here.
    abort.abort();
  });
  stream.once("close", () => {
    reply.raw.off("close", onClose);
    if (!ended) {
      ended = true;
      observer?.onEnd?.("failed");
    }
  });
  return reply.send(stream);
}
