// The device half of the Work Zone connector bridge (07.42 D-01 to D-03, ADR-0117): it holds the tools the API granted
// for one prompt and turns each call into one `connector.call` frame. It decides nothing: the API maps the name to a
// server and an account, and decides, runs and audits every call. A sibling of `ocw-mcp/relay.ts` with its own lease.
//
// - Only the snapshot of the current grant can issue calls, and only while its prompt runs. A replacement never rebinds
//   an earlier snapshot to the next author or turn.
// - Arguments that hold a host path or a credential are refused whole, never altered (AGENTS.md principles 7 and 8).
// - Nothing here logs a name, an argument or an answer.

import { randomUUID } from "node:crypto";
import {
  CONNECTOR_BRIDGE_LIMITS,
  ConnectorBridgeGrant,
  ConnectorCallFrame,
  type ConnectorCallResponse,
  type ConnectorResultFrame,
  type ConnectorRevokeFrame,
} from "@ocw/contracts";
import type { ConnectorBridgeHandle, ConnectorBridgeSnapshot } from "../runtime.js";
import { unchangedBySanitizer } from "../sanitize.js";

interface Options {
  /** False = the link is down: nothing was sent. */
  send(frame: ConnectorCallFrame): boolean;
  /** The session's absolute roots on this device, for the path check. */
  rootsFor?(sessionId: string): readonly string[];
}
interface Binding {
  grant: ConnectorBridgeGrant;
  /** Null = a start grant: it shows the tools, it runs no call. */
  promptId: string | null;
  started: boolean;
  snapshot: ConnectorBridgeSnapshot;
}
interface Session {
  handle: ConnectorBridgeHandle;
  binding: Binding | null;
  cuts: number;
  listeners: Set<() => void>;
}
interface Pending {
  binding: Binding;
  /** No answer = the call ended here: `unknown` for a tool that changes something, else `unavailable`. */
  finish(response?: ConnectorCallResponse): void;
}

/** Every key of a JSON value: the sanitizer reads values only, and here the model chooses the keys too. */
function keysOf(value: unknown): string[] {
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap(keysOf);
  return Object.entries(value).flatMap(([key, item]) => [key, ...keysOf(item)]);
}

export class ConnectorBridgeRelay {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly options: Options) {}

  private state(id: string): Session {
    const current = this.sessions.get(id);
    if (current) return current;
    const s: Session = {
      binding: null,
      cuts: 0,
      listeners: new Set(),
      handle: {
        snapshot: () => s.binding?.snapshot ?? null,
        cuts: () => s.cuts,
        onChange: (listener) => {
          s.listeners.add(listener);
          return () => s.listeners.delete(listener);
        },
      },
    };
    this.sessions.set(id, s);
    return s;
  }

  forSession(id: string): ConnectorBridgeHandle {
    return this.state(id).handle;
  }

  /**
   * The grant of a prompt (`promptId` null = of the session's start). Absent or unreadable retires the bridge. A steer
   * joins the running turn and never brings a grant of its own. The device does not know who wrote it, so it keeps the
   * turn's grant only when the steer names that very generation (ADR-0117 §1: the same author's steer); any other steer
   * retires it. Call this before the runtime can read the steer.
   *
   * A prompt or a steer that comes without the grant it needs is also a cut, even when nothing is bound: its author may
   * be another one, so a capability of the author before it must not outlive it.
   */
  onPrompt(
    id: string,
    promptId: string | null,
    value: ConnectorBridgeGrant | undefined,
    { steer = false }: { steer?: boolean } = {},
  ): void {
    if (steer) {
      const live = this.sessions.get(id)?.binding;
      if (!live || value?.generation !== live.grant.generation) this.bind(this.state(id), null, "cut");
      return;
    }
    const parsed = ConnectorBridgeGrant.safeParse(value);
    if (!parsed.success) {
      this.bind(this.state(id), null, "cut");
      return;
    }
    const s = this.state(id);
    const grant = parsed.data;
    const binding: Binding = {
      grant,
      promptId,
      started: false,
      snapshot: Object.freeze({
        generation: grant.generation,
        promptId,
        digest: grant.digest,
        tools: Object.freeze([...grant.tools]),
        invoke: (name: string, args: unknown, signal?: AbortSignal) =>
          this.invoke(s, id, binding, name, args, signal),
      }),
    };
    this.bind(s, binding);
  }

  onTurnStarted(id: string, promptId: string): void {
    const binding = this.sessions.get(id)?.binding;
    if (binding?.promptId === promptId) binding.started = true;
  }

  onTurnEnded(id: string, promptId: string): void {
    const s = this.sessions.get(id);
    if (s?.binding?.promptId === promptId) this.bind(s, null, "ended");
  }

  private bind(s: Session, next: Binding | null, why?: "ended" | "cut"): void {
    const old = s.binding;
    if (old === next && why !== "cut") return;
    if (why === "cut" || (old?.promptId && why !== "ended" && old.grant.digest !== next?.grant.digest))
      s.cuts++;
    s.binding = next;
    if (old && old !== next)
      for (const call of [...this.pending.values()]) if (call.binding === old) call.finish();
    for (const listener of s.listeners) {
      try {
        listener();
      } catch {
        // A failed adapter refresh confers no authority.
      }
    }
  }

  retire(id: string): void {
    const s = this.sessions.get(id);
    if (s) this.bind(s, null);
  }

  disconnect(): void {
    for (const id of this.sessions.keys()) this.retire(id);
  }

  endSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.bind(s, null);
    s.listeners.clear();
  }

  stop(): void {
    for (const id of [...this.sessions.keys()]) this.endSession(id);
  }

  onServerFrame(frame: ConnectorResultFrame | ConnectorRevokeFrame): void {
    const binding = this.sessions.get(frame.sessionId)?.binding;
    if (!binding || binding.grant.generation !== frame.generation) return;
    if (frame.type === "connector.revoke") {
      this.retire(frame.sessionId);
      return;
    }
    const call = this.pending.get(frame.requestId);
    if (call?.binding === binding && frame.promptId === binding.promptId) call.finish(frame.response);
  }

  private async invoke(
    s: Session,
    sessionId: string,
    binding: Binding,
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<ConnectorCallResponse> {
    const { promptId, grant } = binding;
    if (s.binding !== binding || !promptId || !binding.started || signal?.aborted)
      return { status: "unavailable" };
    const tool = grant.tools.find((t) => t.name === name);
    const parsed = ConnectorCallFrame.shape.arguments.safeParse(args);
    if (!tool || !parsed.success) return { status: "invalid" };
    const roots = this.options.rootsFor?.(sessionId) ?? [];
    // Values first: they bound the depth `keysOf` walks.
    if (!unchangedBySanitizer(parsed.data, roots) || !unchangedBySanitizer(keysOf(parsed.data), roots))
      return { status: "invalid" };
    let waiting = 0;
    for (const call of this.pending.values()) if (call.binding === binding) waiting++;
    if (waiting >= CONNECTOR_BRIDGE_LIMITS.inflight) return { status: "unavailable" };

    const requestId = randomUUID();
    return new Promise<ConnectorCallResponse>((resolve) => {
      const cancel = () => finish();
      const timer = setTimeout(cancel, CONNECTOR_BRIDGE_LIMITS.deviceTimeoutMs);
      const finish = (response?: ConnectorCallResponse) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolve(response ?? { status: tool.readOnly ? "unavailable" : "unknown" });
      };
      this.pending.set(requestId, { binding, finish });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        const sent = this.options.send({
          type: "connector.call",
          sessionId,
          promptId,
          generation: grant.generation,
          requestId,
          name: tool.name,
          arguments: parsed.data,
        });
        if (!sent) finish({ status: "unavailable" });
      } catch {
        finish();
      }
    });
  }
}
