import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import type { ModelProxyProvider } from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type Egress, type EgressPolicy, EgressRefusedError } from "../../lib/egress";
import { type ProxyCaller, proxyRefusal, sendRefusal } from "./auth";
import { passBackHeaders } from "./headers";
import { createSseUsageParser, MAX_JSON_USAGE_BYTES, type ProxyUsage, usageFromJsonBody } from "./sse-usage";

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
 * - A generation route (`usage`) tees a 2xx answer into the usage parser (D-10, plan 13): every chunk passes to the
 *   client unchanged and unawaited; the usage is handed to `usage.record` once, after the body ended, was cut or failed.
 */

/** The stream policy every model-proxy upstream call uses. */
export const MODEL_PROXY_STREAM_POLICY: EgressPolicy = {
  requireHttps: true,
  stream: { headersTimeoutMs: 600_000, idleTimeoutMs: 330_000 },
};

/**
 * A hook on the upstream answer (limit signals, plan 16; usage is the `usage` input's tee). Its methods see bytes and
 * the upstream status only; they must never log or store them (D-10), and must not throw.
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
  /** A generation route's usage sink (`/v1/messages`, `/v1/responses` on a session credential); absent elsewhere. */
  usage?: ForwardUsage;
}

/** Where a generation's usage goes (`recordProxyUsage`); called at most once per request, after the body ended. */
export interface ForwardUsage {
  sessionId: string;
  record(usage: ProxyUsage | null): Promise<unknown>;
}

/**
 * The usage tee of one 2xx answer: an SSE answer feeds the incremental parser, a JSON answer is collected up to
 * `MAX_JSON_USAGE_BYTES` (a larger one is not counted, and stops being collected), anything else is not counted. The
 * end, a cut and a failure each hand the usage over exactly once (`recorded`); a failed write logs the session id and
 * an error code only. Never throws into the response stream.
 */
function usageObserver(
  provider: ModelProxyProvider,
  headers: Headers,
  sink: ForwardUsage,
  req: FastifyRequest,
): StreamObserver | null {
  const type = (headers.get("content-type") ?? "").toLowerCase();
  let recorded = false;
  const finish = (read: () => ProxyUsage | null) => {
    if (recorded) return;
    recorded = true;
    let usage: ProxyUsage | null = null;
    try {
      usage = read();
    } catch {
      usage = null;
    }
    sink.record(usage).catch((err: unknown) => {
      req.log.warn(
        { sessionId: sink.sessionId, code: (err as { code?: unknown } | null)?.code ?? null },
        "model proxy usage not recorded",
      );
    });
  };
  if (type.startsWith("text/event-stream")) {
    const parser = createSseUsageParser(provider);
    let broken = false;
    return {
      onChunk(chunk) {
        if (broken) return;
        try {
          parser.push(chunk);
        } catch {
          broken = true;
        }
      },
      onEnd() {
        finish(() => (broken ? null : parser.end()));
      },
    };
  }
  if (type.startsWith("application/json")) {
    let parts: Uint8Array[] = [];
    let size = 0;
    let over = false;
    return {
      onChunk(chunk) {
        if (over) return;
        size += chunk.length;
        if (size > MAX_JSON_USAGE_BYTES) {
          over = true;
          parts = [];
          return;
        }
        parts.push(chunk);
      },
      onEnd(outcome) {
        finish(() =>
          over || outcome !== "completed" ? null : usageFromJsonBody(provider, Buffer.concat(parts, size)),
        );
        parts = [];
      },
    };
  }
  return null;
}

/** Both hooks, the route's first; each method runs only when one of them has it. */
function bothObservers(a: StreamObserver | undefined, b: StreamObserver | null): StreamObserver | undefined {
  if (!b) return a;
  if (!a) return b;
  return {
    onResponse(status, headers) {
      a.onResponse?.(status, headers);
      b.onResponse?.(status, headers);
    },
    onChunk(chunk) {
      a.onChunk?.(chunk);
      b.onChunk?.(chunk);
    },
    onEnd(outcome) {
      a.onEnd?.(outcome);
      b.onEnd?.(outcome);
    },
  };
}

/**
 * Makes the upstream request and streams its answer back. Resolves with the reply once it was handed to Fastify
 * (the stream continues after that). An egress refusal before the upstream answered → 502 in the provider's envelope.
 */
export async function forwardUpstream(input: ForwardInput): Promise<FastifyReply> {
  const { req, reply, provider, caller } = input;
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
  const ok = upstream.status >= 200 && upstream.status < 300;
  const observer = bothObservers(
    input.observer,
    ok && input.usage ? usageObserver(provider, upstream.headers, input.usage, req) : null,
  );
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
  if (observer && (observer.onChunk || observer.onEnd)) {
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
