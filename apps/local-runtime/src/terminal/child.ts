// The daemon's side of the terminal host (ADR-0203): one child process for all terminals, started with the first one. Its
// environment is an allowlist, so nothing of the daemon's own reaches a shell.

import { type ChildProcess, spawn } from "node:child_process";
import { homedir } from "node:os";
import { AGENT_JSON, AGENT_OUTPUT } from "./agent.js";
import { terminalEnv } from "./env.js";
import type { HostCommand, TerminalReport } from "./host.js";
import { killTree } from "./tree.js";

const MESSAGE_MAX = 1024 * 1024;
const CLOSE_KILL_MS = 6_000;

export interface TerminalChildOptions {
  /** The runtime's own entry before `terminal-agent`; default `[process.argv[1]]`. */
  entry?: string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  onReport(terminalId: string, report: TerminalReport): void;
  onOutput(bytes: Uint8Array): void;
  /** It went without being asked to: every terminal it held is gone. */
  onCrash(): void;
}

function start(args: string[], opts: Pick<TerminalChildOptions, "entry" | "env">): ChildProcess {
  const parent = opts.env ?? process.env;
  const env = terminalEnv(parent);
  // The desktop runs the daemon as Electron-as-Node; the child re-execs the same binary. Shells never get it.
  if (process.env.ELECTRON_RUN_AS_NODE) env.ELECTRON_RUN_AS_NODE = process.env.ELECTRON_RUN_AS_NODE;
  const entry = opts.entry ?? (process.argv[1] ? [process.argv[1]] : []);
  return spawn(process.execPath, [...entry, "terminal-agent", ...args], {
    env,
    cwd: homedir(),
    stdio: ["pipe", "pipe", "ignore"],
    // Its own group: a Ctrl-C or a service manager's signal to the daemon's is answered by the daemon, in order.
    detached: process.platform !== "win32",
    windowsHide: true,
  });
}

/** Whether the terminal component loads here. Never opens a terminal. */
export function probeTerminals(
  opts: Pick<TerminalChildOptions, "entry" | "env">,
  timeoutMs = 20_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    let out = "";
    let child: ChildProcess;
    try {
      child = start(["--check"], opts);
    } catch {
      return resolve(false);
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdin?.on("error", () => {});
    child.stdin?.end();
    child.stdout?.on("data", (chunk) => {
      if (out.length < 1_000) out += String(chunk);
    });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      resolve(ok);
    };
    child.once("error", () => done(false));
    child.once("close", (code) => done(code === 0 && out.startsWith("terminal-agent ok ")));
  });
}

export class TerminalChild {
  private readonly proc: ChildProcess;
  private readonly shells = new Map<string, { pid: number; tty: string | null }>();
  private buf: Buffer = Buffer.alloc(0);
  private closing = false;
  readonly closed: Promise<void>;

  constructor(private readonly opts: TerminalChildOptions) {
    this.proc = start([], opts);
    this.proc.stdin?.on("error", () => {});
    this.proc.stdout?.on("data", (chunk: Buffer) => this.onData(chunk));
    this.closed = new Promise((resolve) => {
      let done = false;
      const gone = () => {
        if (done) return;
        done = true;
        // It ends its own terminals; what it left when it was killed is ended here.
        const left = [...this.shells.values()];
        this.shells.clear();
        void Promise.all(left.map((s) => killTree(s.pid, s.tty))).finally(() => {
          resolve();
          if (!this.closing) this.opts.onCrash();
        });
      };
      this.proc.once("close", gone);
      this.proc.once("error", gone);
    });
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  send(cmd: HostCommand): void {
    if (!this.closing && this.proc.stdin?.writable) this.proc.stdin.write(`${JSON.stringify(cmd)}\n`);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.proc.stdin?.end();
    const kill = setTimeout(() => this.proc.kill("SIGKILL"), CLOSE_KILL_MS);
    await this.closed;
    clearTimeout(kill);
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 5) {
      const length = this.buf.readUInt32BE(0);
      if (length > MESSAGE_MAX) {
        this.buf = Buffer.alloc(0);
        this.proc.kill("SIGKILL");
        return;
      }
      if (this.buf.length < 5 + length) return;
      const kind = this.buf[4];
      const payload = this.buf.subarray(5, 5 + length);
      this.buf = this.buf.subarray(5 + length);
      if (kind === AGENT_OUTPUT) this.opts.onOutput(payload);
      else if (kind === AGENT_JSON) this.onJson(payload);
    }
  }

  private onJson(payload: Buffer): void {
    const m = JSON.parse(payload.toString("utf8")) as {
      event: string;
      terminalId: string;
      report: TerminalReport;
      shell: { pid: number; tty: string | null } | null;
    };
    if (m.event === "report") this.opts.onReport(m.terminalId, m.report);
    else if (m.event === "process") {
      if (m.shell) this.shells.set(m.terminalId, m.shell);
      else this.shells.delete(m.terminalId);
    }
  }
}
