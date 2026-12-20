// SPDX-License-Identifier: Apache-2.0
// Node-only. The installation secret never crosses this channel. The first
// frame carries a keyed commitment, so it cannot reveal even guessable paths.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  LOCAL_CONTROL_ACTION_MS,
  LOCAL_CONTROL_PENDING,
  LOCAL_CONTROL_PROOF_MS,
  LOCAL_CONTROL_RECENT_IDS,
  LOCAL_CONTROL_REPLY_BYTES,
  LOCAL_CONTROL_REQUEST_BYTES,
  LocalControlAnswer,
  LocalControlCommand,
  LocalControlInput,
  LocalControlOutput,
} from "./local-control";
import { redactSecrets } from "./sensitive-data";

const credential = z.strictObject({
  kind: z.enum(["desktop-control-v1", "service-control-v1"]),
  installationId: z.uuid(),
  generation: z.int().positive(),
  token: z.string().regex(/^[a-f0-9]{64}$/),
});
export type LocalControlCredential = z.infer<typeof credential>;
export interface LocalControlAuthority {
  /** Read on every leg, including after an asynchronous command. A locked store returns null. */
  control: () => LocalControlCredential | null;
  /** Pin subsequent calls to the authenticated daemon that answered status. */
  instanceId?: string;
}
export type AuthenticatedAnswer = LocalControlAnswer & { id: string; instanceId: string };
type Request = z.infer<typeof LocalControlInput>;
type Response = z.infer<typeof LocalControlOutput>;
type Challenge = Extract<Response, { type: "challenge" }>;
type Context = Request["context"];

const unavailable = () => new Error("runtime control unavailable");
const nonce = () => randomBytes(32).toString("hex");
const role = (key: LocalControlCredential) => (key.kind === "desktop-control-v1" ? "desktop" : "service");

function current(source: LocalControlAuthority) {
  try {
    return credential.parse(source.control());
  } catch {
    throw unavailable();
  }
}

// The wire representation is deliberately unique. Validate UTF-8, every key
// and its order before signing the encoded bytes. Duplicate keys, a BOM,
// whitespace variants and parser-specific numeric spellings are refused.
function decode<T>(data: Buffer, schema: z.ZodType<T>, maximum: number): T {
  if (!data.length || data.length > maximum) throw unavailable();
  const line = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  const value = schema.parse(JSON.parse(line));
  if (JSON.stringify(value) !== line) throw unavailable();
  return value;
}
function mac(
  key: LocalControlCredential,
  purpose: "frame" | "arguments" | "answer" | "generation",
  data: unknown,
) {
  const bytes = Buffer.from(key.token, "hex");
  try {
    return createHmac("sha256", bytes)
      .update("ocw.local-control.v1\0")
      .update(purpose)
      .update("\0")
      .update(JSON.stringify(data))
      .digest("hex");
  } finally {
    bytes.fill(0);
  }
}
function matches(expected: string, actual: string) {
  return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(actual, "hex"));
}
function sign<T extends object>(key: LocalControlCredential, frame: T) {
  return { ...frame, tag: mac(key, "frame", frame) };
}
function verify(key: LocalControlCredential, frame: Request | Response) {
  const { tag, ...unsigned } = frame;
  const { context } = frame;
  if (
    !matches(mac(key, "frame", unsigned), tag) ||
    context.role !== role(key) ||
    context.installationId !== key.installationId ||
    context.generation !== key.generation
  )
    throw unavailable();
}
function timely(context: Context, proof: boolean) {
  const now = Date.now();
  if (
    context.deadline <= now ||
    context.deadline > now + LOCAL_CONTROL_ACTION_MS ||
    context.expires > context.deadline ||
    (proof && (context.expires <= now || context.expires > now + LOCAL_CONTROL_PROOF_MS))
  )
    throw unavailable();
}
function validCommand(command: LocalControlCommand) {
  if (command.cmd === "runsFromFolder" && !isAbsolute(command.folder)) throw unavailable();
}

export interface ControlExchange {
  first: string;
  proofDeadline: number;
  read: (frame: Buffer) => { next: string } | { answer: AuthenticatedAnswer };
}
export function controlExchange(
  source: LocalControlAuthority,
  input: LocalControlCommand,
  timeoutMs: number,
): ControlExchange {
  try {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw unavailable();
    const command = LocalControlCommand.parse(input);
    validCommand(command);
    const key = current(source);
    const id = randomUUID();
    const now = Date.now();
    const context: Context = {
      version: 1,
      installationId: key.installationId,
      generation: key.generation,
      role: role(key),
      clientNonce: nonce(),
      expectedInstance: source.instanceId === undefined ? null : z.uuid().parse(source.instanceId),
      expires: now + Math.min(timeoutMs, LOCAL_CONTROL_PROOF_MS),
      deadline: now + Math.min(timeoutMs, LOCAL_CONTROL_ACTION_MS),
      requestDigest: mac(key, "arguments", command),
    };
    const first = JSON.stringify(sign(key, { type: "begin", direction: "client", id, context }));
    let accepted: Challenge["challenge"] | undefined;
    let finished = false;
    return {
      first,
      proofDeadline: context.expires,
      read(bytes) {
        try {
          if (finished) throw unavailable();
          const response = decode(bytes, LocalControlOutput, LOCAL_CONTROL_REPLY_BYTES);
          const live = current(source);
          verify(live, response);
          if (
            response.id !== id ||
            JSON.stringify(response.context) !== JSON.stringify(context) ||
            !matches(mac(live, "arguments", command), context.requestDigest)
          )
            throw unavailable();
          const { challenge } = response;
          if (context.expectedInstance !== null && challenge.instanceId !== context.expectedInstance)
            throw unavailable();
          if (response.type === "challenge") {
            timely(context, true);
            if (accepted) throw unavailable();
            accepted = challenge;
            return {
              next: JSON.stringify(
                sign(live, { type: "authorize", direction: "client", id, context, challenge, body: command }),
              ),
            };
          }
          finished = true;
          timely(context, false);
          if (
            !accepted ||
            JSON.stringify(challenge) !== JSON.stringify(accepted) ||
            !matches(mac(live, "answer", response.body), response.replyDigest)
          )
            throw unavailable();
          return { answer: { id, instanceId: challenge.instanceId, ...response.body } };
        } catch {
          finished = true;
          throw unavailable();
        }
      },
    };
  } catch {
    throw unavailable();
  }
}

const refusal = { ok: false, error: "runtime request failed" } as const;
function reply(key: LocalControlCredential, opened: Challenge, answer: LocalControlAnswer) {
  const { id, context, challenge } = opened;
  const frame = (body: LocalControlAnswer) =>
    sign(key, {
      type: "reply" as const,
      direction: "server" as const,
      id,
      context,
      challenge,
      replyDigest: mac(key, "answer", body),
      body,
    });
  try {
    // Take a single immutable JSON snapshot even for objects with a toJSON method.
    const wire = JSON.stringify(answer);
    if (
      Buffer.byteLength(wire) <= LOCAL_CONTROL_REPLY_BYTES &&
      !wire.includes(key.token) &&
      redactSecrets(wire) === wire
    ) {
      const response = frame(LocalControlAnswer.parse(JSON.parse(wire)));
      if (Buffer.byteLength(JSON.stringify(response)) <= LOCAL_CONTROL_REPLY_BYTES) return response;
    }
  } catch {
    /* A handler's private diagnostics cannot be a wire error. */
  }
  return frame(refusal);
}

type Handler = (command: LocalControlCommand, signal: AbortSignal) => Promise<unknown>;

/** One call per native connection. A disconnect retires its issuing
 * challenge immediately. Recent IDs remain reserved through their entire
 * acceptance window, including after a successful call or timeout. */
export function controlListener(source: LocalControlAuthority, handle: Handler) {
  const instanceId = source.instanceId === undefined ? randomUUID() : z.uuid().parse(source.instanceId);
  // Pin the trust domain for this listener's lifetime. Only a fresh key at
  // a higher generation may replace its current authority.
  const initial = current(source);
  const { kind, installationId } = initial;
  let generation = initial.generation;
  let commitment = mac(initial, "generation", installationId);
  function activeKey() {
    const key = current(source);
    if (key.kind !== kind || key.installationId !== installationId || key.generation < generation)
      throw unavailable();
    const next = mac(key, "generation", installationId);
    const unchanged = matches(next, commitment);
    if (unchanged !== (generation === key.generation)) throw unavailable();
    generation = key.generation;
    commitment = next;
    return key;
  }
  const recent = new Map<string, number>();
  const pending = new Map<AbortSignal, Challenge>();
  const used = new WeakSet<AbortSignal>();
  async function receive(bytes: Buffer, connection: AbortSignal) {
    const opened = pending.get(connection);
    pending.delete(connection);
    if (connection.aborted || (used.has(connection) && !opened)) throw unavailable();
    used.add(connection);
    const request = decode(bytes, LocalControlInput, LOCAL_CONTROL_REQUEST_BYTES);
    const key = activeKey();
    verify(key, request);
    const { id, context } = request;
    timely(context, true);
    if (context.expectedInstance !== null && context.expectedInstance !== instanceId) throw unavailable();
    if (request.type === "begin") {
      if (opened) throw unavailable();
      const now = Date.now();
      for (const [id, expires] of recent) if (expires <= now) recent.delete(id);
      for (const [peer, value] of pending) if (value.context.expires <= now) pending.delete(peer);
      if (recent.has(id) || recent.size >= LOCAL_CONTROL_RECENT_IDS || pending.size >= LOCAL_CONTROL_PENDING)
        throw unavailable();
      const challenge = { instanceId, serverNonce: nonce() };
      const issued = sign(key, {
        type: "challenge" as const,
        direction: "server" as const,
        id,
        context,
        challenge,
      });
      recent.set(id, context.expires);
      pending.set(connection, issued);
      connection.addEventListener("abort", () => pending.delete(connection), { once: true });
      return issued;
    }
    if (
      !opened ||
      id !== opened.id ||
      JSON.stringify(context) !== JSON.stringify(opened.context) ||
      JSON.stringify(request.challenge) !== JSON.stringify(opened.challenge) ||
      !matches(mac(key, "arguments", request.body), context.requestDigest)
    )
      throw unavailable();
    validCommand(request.body);
    const remaining = context.deadline - Date.now();
    if (remaining <= 0 || connection.aborted) throw unavailable();
    const action = new AbortController();
    const cancel = () => action.abort();
    connection.addEventListener("abort", cancel, { once: true });
    const deadline = setTimeout(cancel, remaining);
    let answer: LocalControlAnswer = refusal;
    try {
      const result = await handle(request.body, action.signal);
      answer = { ok: true, result: result ?? null };
    } catch {
      /* A failed operation gets a fixed, correlated, signed refusal. */
    } finally {
      connection.removeEventListener("abort", cancel);
      clearTimeout(deadline);
    }
    const live = activeKey();
    verify(live, request);
    timely(context, false);
    if (action.signal.aborted || connection.aborted) throw unavailable();
    return reply(live, opened, answer);
  }
  return {
    instanceId,
    async handle(bytes: Buffer, signal: AbortSignal) {
      try {
        return await receive(bytes, signal);
      } catch {
        return { ok: false, error: "invalid request" } as const;
      }
    },
  };
}
