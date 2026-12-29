import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { type ModelProxyProvider, POOL_LIMITS } from "@ocw/contracts";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type Egress, type EgressPolicy, EgressRefusedError } from "../../lib/egress";
import { type ProxyCaller, ProxyRefusal, proxyRefusal, sendRefusal } from "./auth";
import { passBackHeaders } from "./headers";
import { type AccountVerdict, cappedRetryAfter, classifyStreamEvent, classifyUpstream } from "./limits";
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
 * - Limits and failover (D-09, plan 16; Pitfalls 5, 7): only the upstream status and headers (and, for a non-2xx answer,
 *   its error body up to `MAX_ERROR_BODY_BYTES`) are read before the reply is committed. A plan limit or a dead
 *   credential then (`classifyUpstream`) cools or retires the account through `failover.next` in its own short
 *   transaction and, while fewer than `POOL_LIMITS.switchesPerTurn` switches were made, re-sends the same request bytes
 *   on the session's next account: the CLI sees one answer. Otherwise the upstream answer passes through unchanged,
 *   with a `retry-after` capped at 60 seconds. A limit signalled inside a stream already partly sent
 *   (`classifyStreamEvent`) is never retried: the account cools and the session moves on once the stream ended.
 *   A transient answer cools nothing.
 * - A dead credential (`auth_failed`) is confirmed first (review WR-05): the device chooses most of the upstream
 *   request's headers, so before an account is retired organization-wide the server sends its own minimal probe
 *   (`probe`: `GET /v1/models` with the account's credential and server-built headers only). Only a probe that also
 *   answers 401 (or OpenAI's dead-sign-in codes) retires the account; otherwise the upstream answer passes through and
 *   nothing is retired.
 */

/** The largest non-2xx answer body read before it is passed through (an error envelope is a few hundred bytes). */
export const MAX_ERROR_BODY_BYTES = 65_536;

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

/**
 * The pool side of a failover (plan 16; `failOverProxyCaller`). `next` cools (a plan limit) or retires (a dead
 * credential) the caller's account in its own short transaction and, with `move`, switches the session (the 07.18
 * line and audit); it answers the caller on the session's next account with its credential opened, or null when the
 * request cannot move (no account left, the cap, a catalog credential). Never throws for a pool reason.
 */
export interface ForwardFailover {
  next(
    caller: ProxyCaller,
    verdict: AccountVerdict,
    move: boolean,
    /** The limit cut an answer already under way. */
    cut?: boolean,
  ): Promise<ProxyCaller | null>;
}

/**
 * The server's own confirmation of a dead credential (review WR-05): a fixed URL (the provider's fixed host +
 * `/v1/models`) and headers built only from the credential, never from the client's request.
 */
export interface AuthProbe {
  url: string;
  headers(credential: string): Headers;
}

/** The probe's egress policy: a small, bounded, non-streaming request. */
export const MODEL_PROXY_PROBE_POLICY: EgressPolicy = {
  requireHttps: true,
  timeoutMs: 15_000,
  maxBytes: MAX_ERROR_BODY_BYTES,
};

export interface ForwardInput {
  /** The egress guard of this API (`egressFor(core.env)`). */
  egress: Egress;
  provider: ModelProxyProvider;
  caller: ProxyCaller;
  /** The upstream URL: the provider's fixed host + a documented path (built by the route, never from the request). */
  url: string;
  method: "GET" | "POST";
  /** The upstream request headers for a credential (`anthropicUpstreamHeaders`, `openaiUpstreamHeaders`). */
  headers: (credential: string) => Headers;
  /** The client's exact body bytes (POST); never rewritten. */
  body?: Buffer;
  req: FastifyRequest;
  reply: FastifyReply;
  observer?: StreamObserver;
  /** A generation route's usage sink (`/v1/messages`, `/v1/responses` on a session credential); absent elsewhere. */
  usage?: ForwardUsage;
  /**
   * ADR-0178: reads the session again when it changed between its authentication and this call (a parallel request met
   * the account's limit and moved it): the caller on the account it runs on now, or why it is refused.
   */
  current?: () => Promise<ProxyCaller | ProxyRefusal>;
  /** The account pool's failover (a session credential); absent = the upstream answer always passes through. */
  failover?: ForwardFailover;
  /**
   * Review WR-05: confirms an `auth_failed` verdict before the account is retired; absent = never confirmed (a dead
   * credential report then passes through and retires nothing).
   */
  probe?: AuthProbe;
}

/**
 * Where a generation's usage goes (`recordProxyUsage`); called at most once per request, after the body ended, with the
 * pool account that answered (after a failover, the last one).
 */
export interface ForwardUsage {
  sessionId: string;
  /** Reserves the generation on that account; false = the session, its turn or its account is another one now. */
  begin?(accountId: string): Promise<boolean>;
  refused?(status: number | null): Promise<void>;
  record(usage: ProxyUsage | null, accountId: string): Promise<unknown>;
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
  accountId: string,
  req: FastifyRequest,
  /** Each usage-bearing SSE event (the limit signals of a stream already partly sent). */
  onEvent?: (type: string, json: Record<string, unknown>) => void,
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
    sink.record(usage, accountId).catch((err: unknown) => {
      req.log.warn(
        { sessionId: sink.sessionId, code: (err as { code?: unknown } | null)?.code ?? null },
        "model proxy usage not recorded",
      );
    });
  };
  if (type.startsWith("text/event-stream")) {
    const parser = createSseUsageParser(provider, onEvent);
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
  // Even a successful nonstandard response has a receipt with unavailable counts.
  return {
    onEnd() {
      finish(() => null);
    },
  };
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

/** What was read of a non-2xx answer before deciding: its first bytes, their JSON, and the rest still to stream. */
interface PeekedBody {
  head: Uint8Array[];
  size: number;
  json: unknown;
  /** The body past `MAX_ERROR_BODY_BYTES` (not classified, streamed after the head), or null (all read). */
  rest: ReadableStream<Uint8Array> | null;
}

/** Reads a non-2xx answer's body up to `max` bytes; a larger one keeps its remainder as a stream. Never throws. */
async function peekBody(body: ReadableStream<Uint8Array> | null, max: number): Promise<PeekedBody> {
  const head: Uint8Array[] = [];
  let size = 0;
  if (!body) return { head, size, json: null, rest: null };
  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      head.push(value);
      size += value.length;
      if (size > max) {
        const rest = new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await reader.read();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          cancel: (reason) => reader.cancel(reason),
        });
        return { head, size, json: null, rest };
      }
    }
  } catch {
    // The upstream failed mid-body (or the client went away): what was read passes through, unclassified.
    return { head, size, json: null, rest: null };
  }
  let json: unknown = null;
  try {
    json = JSON.parse(new TextDecoder().decode(Buffer.concat(head, size)));
  } catch {
    json = null;
  }
  return { head, size, json, rest: null };
}

/** The peeked head again, then whatever followed it. */
function replay(peeked: PeekedBody): ReadableStream<Uint8Array> {
  const head = [...peeked.head];
  const rest = peeked.rest?.getReader() ?? null;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = head.shift();
      if (chunk) return controller.enqueue(chunk);
      if (!rest) return controller.close();
      const next = await rest.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => rest?.cancel(reason),
  });
}

const isAccountVerdict = (v: { kind: string }): v is AccountVerdict =>
  v.kind === "limited" || v.kind === "auth_failed";

/**
 * Review WR-05: whether the server's own probe confirms that `caller`'s credential is dead: a 401, or the provider's
 * dead-credential verdict (`classifyUpstream`, e.g. OpenAI's not-eligible 403). Any other answer, a network failure or
 * no probe at all is not a confirmation. Reads at most `MAX_ERROR_BODY_BYTES` of the answer; logs nothing of it.
 */
async function confirmDeadCredential(
  input: Pick<ForwardInput, "egress" | "provider" | "probe">,
  caller: ProxyCaller,
  signal?: AbortSignal,
): Promise<boolean> {
  const probe = input.probe;
  if (!probe) return false;
  try {
    const res = await input.egress.fetch(
      probe.url,
      { method: "GET", headers: probe.headers(caller.credential), ...(signal ? { signal } : {}) },
      MODEL_PROXY_PROBE_POLICY,
    );
    const peeked = await peekBody(res.body, MAX_ERROR_BODY_BYTES);
    await peeked.rest?.cancel().catch(() => {});
    if (res.status === 401) return true;
    return classifyUpstream(input.provider, res.status, res.headers, peeked.json).kind === "auth_failed";
  } catch {
    return false;
  }
}

/** Logs an `auth_failed` the probe did not confirm (ids only). */
function logUnconfirmed(req: FastifyRequest, caller: ProxyCaller): void {
  req.log.info(
    { sessionId: caller.session?.sessionId ?? null, accountId: caller.account.id },
    "model proxy upstream auth failure not confirmed by the probe; passed through",
  );
}

/**
 * Makes the upstream request and streams its answer back. Resolves with the reply once it was handed to Fastify
 * (the stream continues after that). An egress refusal before the upstream answered → 502 in the provider's envelope.
 * A plan limit or a dead credential before the first byte moves the request to the session's next account (at most
 * `POOL_LIMITS.switchesPerTurn` times); nothing is ever retried once a byte of an answer went downstream.
 */
export async function forwardUpstream(input: ForwardInput): Promise<FastifyReply> {
  const { req, reply, provider } = input;
  let caller = input.caller;
  // Review IN-01: a client that left while the request was authenticated (its `close` fired before the listener below
  // existed) gets nothing more, and the provider is never asked (no generation burns quota for nobody).
  // (`req.raw.destroyed` says nothing here: the request stream is destroyed once its body was read.)
  if (reply.raw.destroyed || req.raw.socket?.destroyed === true) {
    req.log.warn(
      { code: "client_closed", sessionId: caller.session?.sessionId ?? null, accountId: caller.account.id },
      "model proxy upstream request failed",
    );
    return sendRefusal(
      reply,
      proxyRefusal(provider, 502, "api_error", "The model provider could not be reached. Try again."),
    );
  }
  const abort = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableFinished) abort.abort();
  };
  reply.raw.on("close", onClose);
  let upstream: Response;
  let peeked: PeekedBody | null = null;
  for (let switches = 0, rereads = 0; ; ) {
    if (input.usage?.begin && !(await input.usage.begin(caller.account.id).catch(() => false))) {
      const now =
        input.current && rereads++ < POOL_LIMITS.switchesPerTurn
          ? await input.current()
          : proxyRefusal(provider, 401, "authentication_error", "This turn is no longer the running one.");
      if (!(now instanceof ProxyRefusal)) {
        caller = now;
        continue;
      }
      reply.raw.off("close", onClose);
      return sendRefusal(reply, now);
    }
    try {
      upstream = await input.egress.fetch(
        input.url,
        {
          method: input.method,
          headers: input.headers(caller.credential),
          ...(input.body ? { body: input.body } : {}),
          signal: abort.signal,
        },
        MODEL_PROXY_STREAM_POLICY,
      );
    } catch (err) {
      await input.usage?.refused?.(null).catch(() => undefined);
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
    peeked = null;
    if (upstream.status >= 200 && upstream.status < 300) break;
    await input.usage?.refused?.(upstream.status).catch(() => undefined);
    peeked = await peekBody(upstream.body, MAX_ERROR_BODY_BYTES);
    const verdict = classifyUpstream(provider, upstream.status, upstream.headers, peeked.json);
    // Pitfall 7: a transient answer (a throttle, an overload, a bad request) passes through and cools nothing.
    if (!isAccountVerdict(verdict) || !input.failover || !caller.session) break;
    // Pitfall 5: nothing of this answer went downstream yet; a client that left gets nothing more.
    if (reply.sent || abort.signal.aborted) break;
    // Review WR-05: a dead credential is retired only when the server's own probe agrees.
    if (verdict.kind === "auth_failed" && !(await confirmDeadCredential(input, caller, abort.signal))) {
      logUnconfirmed(req, caller);
      break;
    }
    if (reply.sent || abort.signal.aborted) break;
    const move = switches < POOL_LIMITS.switchesPerTurn;
    let next: ProxyCaller | null = null;
    try {
      next = await input.failover.next(caller, verdict, move);
    } catch (err) {
      req.log.warn(
        {
          sessionId: caller.session.sessionId,
          accountId: caller.account.id,
          code: (err as { code?: unknown } | null)?.code ?? null,
        },
        "model proxy failover failed",
      );
      next = null;
    }
    if (!next || abort.signal.aborted) break;
    await peeked.rest?.cancel().catch(() => {});
    switches++;
    caller = next;
  }
  const ok = upstream.status >= 200 && upstream.status < 300;
  /** A limit or dead credential signalled inside a stream already partly sent (never retried, Pitfall 5). */
  let late: AccountVerdict | null = null;
  let handled = false;
  const onEvent = (_type: string, json: Record<string, unknown>) => {
    if (late) return;
    const verdict = classifyStreamEvent(provider, json);
    if (isAccountVerdict(verdict)) late = verdict;
  };
  const answered = caller;
  const failover = input.failover;
  const lost = (err: unknown) => {
    req.log.warn(
      {
        sessionId: answered.session?.sessionId ?? null,
        accountId: answered.account.id,
        code: (err as { code?: unknown } | null)?.code ?? null,
      },
      "model proxy failover failed",
    );
  };
  /**
   * ADR-0178: a limit inside the stream is acted on before the chunk that names it goes downstream, so the turn it may
   * end is already noted when the device reports it. Once per answer; null = nothing to do.
   */
  const cut = (): Promise<unknown> | null => {
    const verdict = late;
    if (handled || verdict?.kind !== "limited" || !failover || !answered.session) return null;
    handled = true;
    return failover.next(answered, verdict, true, true).catch(lost);
  };
  const lateObserver: StreamObserver | null =
    ok && failover && answered.session
      ? {
          onEnd() {
            const verdict = late;
            if (!verdict || handled) return;
            // The CLI saw the failure; the account cools and the session's next request goes to the next account.
            // Review WR-05: a dead credential only once the server's own probe confirms it.
            const confirmed =
              verdict.kind === "auth_failed" ? confirmDeadCredential(input, answered) : Promise.resolve(true);
            confirmed
              .then((dead) => {
                if (!dead) {
                  logUnconfirmed(req, answered);
                  return;
                }
                return failover.next(answered, verdict, true, true);
              })
              .catch(lost);
          },
        }
      : null;
  const observer = bothObservers(
    bothObservers(
      input.observer,
      ok && input.usage
        ? usageObserver(provider, upstream.headers, input.usage, answered.account.id, req, onEvent)
        : null,
    ),
    lateObserver,
  );
  observer?.onResponse?.(upstream.status, upstream.headers);
  reply.status(upstream.status);
  for (const [name, value] of Object.entries(passBackHeaders(upstream.headers, provider))) {
    if (name === "retry-after") {
      // Claude Code stops waiting above 60 s, so its own retry lands on the session's next account.
      const capped = cappedRetryAfter(value);
      if (capped !== null) reply.header(name, capped);
      continue;
    }
    reply.header(name, value);
  }
  reply.header("cache-control", "no-store, no-transform");
  reply.header("x-accel-buffering", "no");
  const source = peeked ? (peeked.size > 0 || peeked.rest ? replay(peeked) : null) : upstream.body;
  if (!source) {
    reply.raw.off("close", onClose);
    observer?.onEnd?.("completed");
    return reply.send();
  }
  let ended = false;
  let body = source;
  if (observer && (observer.onChunk || observer.onEnd)) {
    body = body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        async transform(chunk, controller) {
          observer.onChunk?.(chunk);
          const acting = cut();
          if (acting) await acting;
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
