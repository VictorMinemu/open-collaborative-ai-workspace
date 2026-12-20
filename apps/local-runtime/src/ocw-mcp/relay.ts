import { randomUUID } from "node:crypto";
import {
  fitsMcpBytes,
  isMcpWrite,
  mcpScope,
  OCW_MCP_LIMITS,
  OcwMcpCall,
  type OcwMcpName,
  type OcwMcpResponse,
  parseMcpResponse,
  type WorkspaceMcpCallFrame,
  WorkspaceMcpGrant,
  type WorkspaceMcpResultFrame,
  type WorkspaceMcpRevokeFrame,
} from "@ocw/contracts";
import type { WorkspaceMcpHandle, WorkspaceMcpSnapshot } from "../runtime.js";
import { unchangedBySanitizer } from "../sanitize.js";

interface Options {
  send(frame: WorkspaceMcpCallFrame): boolean;
  rootsFor?(id: string): readonly string[];
}
interface Binding {
  grant: WorkspaceMcpGrant;
  promptId: string | null;
  started: boolean;
  snapshot: WorkspaceMcpSnapshot;
}
interface Session {
  handle: WorkspaceMcpHandle;
  binding: Binding | null;
  listeners: Set<() => void>;
}
interface Pending {
  sessionId: string;
  binding: Binding;
  name: OcwMcpName;
  finish(response?: OcwMcpResponse): void;
}

/** Only a snapshot of the current grant can issue calls. A replacement never
 * rebinds earlier adapter callbacks to the next author or turn. */
export class WorkspaceMcpRelay {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly options: Options) {}
  private state(id: string): Session {
    const current = this.sessions.get(id);
    if (current) return current;
    const s: Session = {
      listeners: new Set(),
      binding: null,
      handle: {
        snapshot: () => s.binding?.snapshot ?? null,
        onChange: (listener) => {
          s.listeners.add(listener);
          return () => s.listeners.delete(listener);
        },
      },
    };
    this.sessions.set(id, s);
    return s;
  }
  forSession(id: string): WorkspaceMcpHandle {
    return this.state(id).handle;
  }
  onPrompt(id: string, promptId: string | null, value: WorkspaceMcpGrant | undefined): void {
    const parsed = WorkspaceMcpGrant.safeParse(value);
    if (!parsed.success) {
      this.retire(id);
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
        scopes: Object.freeze([...grant.scopes]),
        invoke: (input: unknown, signal?: AbortSignal) => this.invoke(s, id, binding, input, signal),
      }),
    };
    this.bind(s, binding);
  }
  onTurnStarted(id: string, promptId: string): void {
    const b = this.sessions.get(id)?.binding;
    if (b?.promptId === promptId) b.started = true;
  }
  onTurnEnded(id: string, promptId: string): void {
    if (this.sessions.get(id)?.binding?.promptId === promptId) this.retire(id);
  }
  private bind(s: Session, next: Binding | null) {
    const old = s.binding;
    if (old === next) return;
    s.binding = next;
    if (old) for (const entry of this.pending.values()) if (entry.binding === old) entry.finish();
    for (const listener of s.listeners) {
      try {
        listener();
      } catch {
        /* A failed adapter refresh confers no authority. */
      }
    }
  }
  retire(id: string) {
    const s = this.sessions.get(id);
    if (s) this.bind(s, null);
  }
  disconnect() {
    for (const id of this.sessions.keys()) this.retire(id);
  }
  async endSession(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.bind(s, null);
    s.listeners.clear();
  }
  async stop() {
    await Promise.all([...this.sessions.keys()].map((id) => this.endSession(id)));
  }
  onServerFrame(frame: WorkspaceMcpResultFrame | WorkspaceMcpRevokeFrame): void {
    const s = this.sessions.get(frame.sessionId);
    const b = s?.binding;
    if (!b || b.grant.generation !== frame.generation) return;
    if (frame.type === "workspace.mcp.revoke") {
      this.retire(frame.sessionId);
      return;
    }
    const pending = this.pending.get(frame.requestId);
    if (
      !pending ||
      pending.sessionId !== frame.sessionId ||
      pending.binding !== b ||
      frame.promptId !== b.promptId
    )
      return;
    const response = parseMcpResponse(pending.name, frame.response);
    pending.finish(
      unchangedBySanitizer(response, this.options.rootsFor?.(frame.sessionId) ?? []) ? response : undefined,
    );
  }
  private async invoke(
    s: Session,
    sessionId: string,
    binding: Binding,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<OcwMcpResponse> {
    const { promptId, grant } = binding;
    if (s.binding !== binding || !promptId || !binding.started || signal?.aborted)
      return { status: "unavailable" };
    if (!fitsMcpBytes(input, OCW_MCP_LIMITS.input)) return { status: "invalid" };
    const parsed = OcwMcpCall.safeParse(input);
    if (!parsed.success || !unchangedBySanitizer(parsed.data, this.options.rootsFor?.(sessionId) ?? []))
      return { status: "invalid" };
    const call = parsed.data;
    if (!grant.scopes.includes(mcpScope(call))) return { status: "denied" };
    let count = 0;
    for (const p of this.pending.values())
      if (p.binding === binding && ++count >= OCW_MCP_LIMITS.inflight) return { status: "unavailable" };
    const requestId = randomUUID();
    return new Promise<OcwMcpResponse>((resolve) => {
      const cancel = () => finish();
      const timer = setTimeout(cancel, OCW_MCP_LIMITS.deadlineMs);
      const finish = (response?: OcwMcpResponse) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolve(response ?? { status: isMcpWrite(call) ? "unknown" : "unavailable" });
      };
      this.pending.set(requestId, { sessionId, binding, finish, name: call.name });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        if (
          !this.options.send({
            type: "workspace.mcp.call",
            sessionId,
            promptId,
            generation: grant.generation,
            requestId,
            call,
          })
        )
          finish({ status: "unavailable" });
      } catch {
        finish();
      }
    });
  }
}
