import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { AppServerProcess } from "../codex/codex-runtime.js";

type Msg = {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

/** The smallest `codex app-server` stand-in: initialize, a thread, turns, and requests towards the adapter. */
export class ScriptedAppServer extends EventEmitter implements AppServerProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly received: Msg[] = [];
  readonly killed: string[] = [];
  private nextId = 5000;
  private readonly waiters = new Map<number, (m: Msg) => void>();

  /**
   * Like Codex, the threads whose rollout exists (written by their first turn), shared by the servers of one test;
   * `thread/resume` of any other thread fails. Null: every resume succeeds.
   */
  rollouts: Set<string> | null = null;
  /** The id `thread/start` gives its thread. */
  startedThreadId = "thread-1";
  /** What Codex reports right after a thread opens about the `ocw_connectors` shim it was launched with. */
  connectorStatus: "ready" | "starting" = "ready";

  constructor(readonly args: readonly string[]) {
    super();
    let buf = "";
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (c: string) => {
      buf += c;
      let i = buf.indexOf("\n");
      while (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line) this.handle(JSON.parse(line) as Msg);
        i = buf.indexOf("\n");
      }
    });
  }

  private send(m: Msg): void {
    this.stdout.write(`${JSON.stringify(m)}\n`);
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params: params as Record<string, unknown> });
  }

  /** Codex 0.172.0 and 0.179.0 start a thread's MCP servers after it opened, and say here how that went. */
  reportServer(name: string, status: "starting" | "ready" | "failed"): void {
    this.notify("mcpServer/startupStatus/updated", { threadId: "thread-1", name, status, error: null });
  }

  request(method: string, params: unknown): Promise<Msg> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiters.set(id, resolve);
      this.send({ id, method, params: params as Record<string, unknown> });
    });
  }

  completeTurn(): void {
    this.notify("turn/completed", {
      threadId: "thread-1",
      turn: { id: "turn-1", status: "completed", error: null, items: [] },
    });
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    this.killed.push(signal);
    this.stdout.end();
    setImmediate(() => this.emit("exit", 0));
  }

  private handle(m: Msg): unknown {
    this.received.push(m);
    if (m.id !== undefined && !m.method) {
      this.waiters.get(Number(m.id))?.(m);
      return;
    }
    switch (m.method) {
      case "initialize":
        return this.send({
          id: m.id,
          result: { userAgent: "fake", codexHome: "/x", platformFamily: "unix", platformOs: "macos" },
        });
      case "thread/start":
      case "thread/resume": {
        const resumed = m.method === "thread/resume" ? String(m.params?.threadId) : null;
        if (resumed !== null && this.rollouts && !this.rollouts.has(resumed))
          return this.send({
            id: m.id,
            error: { code: -32600, message: `no rollout found for thread id ${resumed}` },
          });
        this.send({
          id: m.id,
          result: {
            thread: { id: resumed ?? this.startedThreadId },
            model: "gpt-test",
            serviceTier: "default",
            reasoningEffort: "medium",
            approvalPolicy: m.params?.approvalPolicy,
            approvalsReviewer: "user",
            // Both shim suites start and resume in supervised mode with no network.
            sandbox: { type: "readOnly", networkAccess: false },
          },
        });
        if (this.args.includes("mcp_servers.ocw_connectors.enabled=true"))
          this.reportServer("ocw_connectors", this.connectorStatus);
        return;
      }
      case "turn/start":
        this.rollouts?.add(String(m.params?.threadId));
        this.send({
          id: m.id,
          result: { turn: { id: "turn-1", status: "inProgress", items: [], error: null } },
        });
        return this.notify("turn/started", { threadId: "thread-1", turn: { id: "turn-1" } });
      default:
        if (m.id !== undefined) this.send({ id: m.id, result: {} });
    }
  }
}
