import {
  isMiniAppChange,
  miniAppLimits as limits,
  type MiniAppChange,
  type MiniAppConfirmation,
  type MiniAppMount,
  type MiniAppProjection,
  type MiniAppRead,
  MiniAppRequest,
  type MiniAppResult,
  type MiniAppRow,
  MiniAppRpc,
  MiniAppRpcReply,
  sameAppScope,
} from "@ocw/contracts";
import { isApiError } from "./api";
import { type AppDispatch, callable, compatible } from "./mini-app-channel";

export type ReviewChange = (
  change: MiniAppChange,
  projection: MiniAppProjection,
  signal: AbortSignal,
) => Promise<boolean>;
export interface HostTransport {
  send: (request: MiniAppRpc, signal: AbortSignal) => Promise<unknown>;
  confirm: ReviewChange;
  retry: ReviewChange;
  observed?: (alias: string, rows: MiniAppRow[]) => void;
  completed?: (change: MiniAppChange, result: MiniAppResult) => void;
}
interface Binding extends HostTransport {
  mount: MiniAppMount;
  signal: AbortSignal;
  authorised: () => boolean;
  failed: () => void;
  recover: () => Promise<number>;
  watch?: (alias: string, active: boolean) => void;
}

const error = () => new Error("Viewer closed");

/** Frame requests and host RPCs have distinct counters. A cancelled dialog consumes only its
 * frame sequence. Serialize admitted requests so the server can reject skips and duplicates. */
export function createMiniAppDispatch(binding: Binding) {
  const { mount, signal } = binding;
  const { scope, mountId, handle } = mount;
  let frameSeq = 0,
    serverSeq = 0,
    waiting = 0,
    retired = false;
  let correlation: string | undefined;
  let window: number[] = [];
  let queue = Promise.resolve();
  function check(port: AbortSignal) {
    if (
      signal.aborted ||
      port.aborted ||
      retired ||
      !binding.authorised() ||
      Date.now() >= Date.parse(mount.expiresAt)
    )
      throw error();
  }
  function fail(): never {
    if (!signal.aborted && !retired) {
      retired = true;
      binding.failed();
    }
    throw error();
  }
  async function run(message: MiniAppRequest, c: MiniAppProjection, port: AbortSignal) {
    check(port);
    const { call } = message;
    const lifetime = AbortSignal.any([port, signal]);
    let confirmation: MiniAppConfirmation | undefined;
    if (isMiniAppChange(call)) {
      const accepted = await binding.confirm(structuredClone(call), c, lifetime);
      check(port);
      if (!accepted) return { kind: "error", code: "cancelled" } as const;
      confirmation = { id: crypto.randomUUID(), issuedAt: new Date().toISOString() };
    }
    let seq = ++serverSeq;
    const request = () =>
      MiniAppRpc.parse({ mountId, scope, handle, seq, call, ...(confirmation ? { confirmation } : {}) });
    let raw: unknown;
    try {
      raw = await binding.send(request(), lifetime);
    } catch (cause) {
      check(port);
      if (!isMiniAppChange(call) || !isApiError(cause, 0)) throw error();
      // The server may already have committed. A second affirmative choice keeps the exact
      // operation, time and receipt key. Renewal tells us which RPC sequence was consumed.
      if (!(await binding.retry(structuredClone(call), c, lifetime))) throw error();
      check(port);
      const last = await binding.recover();
      check(port);
      if (last !== seq && last !== seq - 1) throw error();
      seq = serverSeq = last + 1;
      raw = await binding.send(request(), lifetime);
    }
    check(port);
    const reply = MiniAppRpcReply.parse(raw);
    if (
      reply.mountId !== mountId ||
      !sameAppScope(reply.scope, scope) ||
      reply.seq !== seq ||
      reply.op !== call.op ||
      reply.alias !== call.alias ||
      !compatible(c, call, reply.result)
    )
      throw error();
    const { result } = reply;
    if (result.kind === "error" && ["denied", "expired", "changed", "unavailable"].includes(result.code))
      throw error();
    if (result.kind === "page") binding.observed?.(call.alias, result.rows);
    if (result.kind === "subscription") binding.watch?.(call.alias, result.active);
    if (isMiniAppChange(call)) binding.completed?.(call, result);
    check(port);
    return result;
  }
  const dispatch: AppDispatch = async (raw, port) => {
    try {
      check(port);
      const message = MiniAppRequest.parse(raw);
      correlation ??= message.correlation;
      const { call } = message;
      const c = mount.snapshot.collections.find((item) => item.alias === call.alias);
      const now = Date.now();
      window = window.filter((t) => t > now - 60000);
      if (
        message.seq !== frameSeq + 1 ||
        message.correlation !== correlation ||
        !sameAppScope(scope, message.scope) ||
        !c ||
        !callable(c, call) ||
        waiting >= limits.calls ||
        window.length >= limits.startsPerMinute
      )
        throw error();
      window.push(now);
      frameSeq++;
      waiting++;
      const work = queue.then(() => run(message, c, port));
      queue = work.then(
        () => {},
        () => {
          if (!signal.aborted && !retired) {
            retired = true;
            binding.failed();
          }
        },
      );
      try {
        return await work;
      } finally {
        waiting--;
      }
    } catch {
      return fail();
    }
  };
  // Only trusted conflict UI asks for an updated value. This shares the same sequence and
  // admission window and cannot submit a write or expand the authorized projection.
  async function latest(alias: string, id: string) {
    check(signal);
    const c = mount.snapshot.collections.find((p) => p.alias === alias);
    if (!c || (!c.operations.includes("get") && !c.operations.includes("query"))) return;
    const call: MiniAppRead = c.operations.includes("get")
      ? { op: "ocw.db.get", alias, id }
      : { op: "ocw.db.query", alias, query: {} };
    const now = Date.now();
    window = window.filter((t) => t > now - 60000);
    if (!callable(c, call) || waiting >= limits.calls || window.length >= limits.startsPerMinute)
      return fail();
    window.push(now);
    waiting++;
    const work = queue.then(async () => {
      check(signal);
      const seq = ++serverSeq;
      const rpc = MiniAppRpc.parse({ mountId, scope, handle, seq, call });
      const reply = MiniAppRpcReply.parse(await binding.send(rpc, signal));
      check(signal);
      if (
        reply.mountId !== mountId ||
        !sameAppScope(reply.scope, scope) ||
        reply.seq !== seq ||
        reply.op !== call.op ||
        reply.alias !== alias ||
        !compatible(c, call, reply.result) ||
        reply.result.kind !== "page"
      )
        return fail();
      return reply.result.rows.find((row) => row.id === id);
    });
    queue = work.then(
      () => {},
      () => {
        if (!signal.aborted && !retired) {
          retired = true;
          binding.failed();
        }
      },
    );
    try {
      return await work;
    } finally {
      waiting--;
    }
  }
  return Object.assign(dispatch, { latest });
}
