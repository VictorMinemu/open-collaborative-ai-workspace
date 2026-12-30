// The daemon's gate to its owner's terminals (ADR-0203). It decides again what the server already decided: the owner's
// own switch, and the workspace's word on this very link. It alone turns a project and a session into a folder; no path
// is sent, logged or put in an error.

import {
  DEVICE_TERMINAL_VERSION,
  type DeviceTerminalReport,
  type TerminalFrame,
  type TerminalReportFrame,
  WORK_TERMINAL_LIMITS,
  type WorkTerminalEndReason,
} from "@ocw/contracts";
import { probeTerminals, TerminalChild } from "./child.js";
import type { HostCommand, TerminalReport } from "./host.js";

export interface TerminalManagerOptions {
  optIn: () => boolean;
  send: (frame: TerminalReportFrame) => void;
  sendBinary: (bytes: Uint8Array) => void;
  /** The folder of a project, or of a session's own copy of it. Throws when there is none to stand in. */
  folder: (projectLocalId: string, sessionId: string | null) => Promise<string>;
  /** The switch or the component changed what this computer says about its terminals. */
  onAvailability: () => void;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
  entry?: string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  policyGraceMs?: number | undefined;
}

const WAITING_MAX = 64;

type Held = { state: "running" | "exited"; exitCode: number | null; busy: boolean };

export class TerminalManager {
  private child: TerminalChild | null = null;
  private readonly held = new Map<string, Held>();
  /** Openings whose folder is being looked up, with what arrived for them meanwhile; a close in between cancels one. */
  private readonly opening = new Map<string, HostCommand[]>();
  private available = false;
  private probed: Promise<void> | null = null;
  /** The workspace's word, for this link only. */
  private allowed = false;
  private grace: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly opts: TerminalManagerOptions) {}

  /** What `hello` and `capabilities` say. */
  report(withOpen: boolean): DeviceTerminalReport {
    const optIn = this.opts.optIn();
    return {
      version: DEVICE_TERMINAL_VERSION,
      optIn,
      available: optIn && this.available,
      ...(withOpen ? { open: [...this.held].map(([id, h]) => ({ id, ...h })) } : {}),
    };
  }

  /** Terminals with a program running in them: a restart of this daemon would end it. */
  get busy(): number {
    let n = 0;
    for (const h of this.held.values()) if (h.busy) n++;
    return n;
  }

  get open(): number {
    return this.held.size;
  }

  /** Looks once, when the owner's switch is on, whether the component loads here. */
  async probe(): Promise<void> {
    if (!this.opts.optIn() || this.stopped) return;
    this.probed ??= probeTerminals(this.opts).then((ok) => {
      this.available = ok;
      if (!ok) this.opts.log.warn("terminals are not available: the terminal component did not load");
      if (ok && !this.stopped) this.opts.onAvailability();
    });
    await this.probed;
  }

  async onOptInChanged(): Promise<void> {
    if (this.opts.optIn()) void this.probe();
    else await this.endAll("off_device");
  }

  /** The link is up: the workspace must say yes again on it, soon. */
  onConnect(): void {
    this.allowed = false;
    if (this.grace) clearTimeout(this.grace);
    this.grace = setTimeout(() => {
      if (!this.allowed) void this.endAll("off_policy");
    }, this.opts.policyGraceMs ?? WORK_TERMINAL_LIMITS.policyGraceMs);
    this.grace.unref();
  }

  onDisconnect(): void {
    this.allowed = false;
    if (this.grace) clearTimeout(this.grace);
    this.grace = null;
    this.child?.send({ op: "offline" });
  }

  onServerFrame({ do: op }: TerminalFrame): void {
    if (this.stopped) return;
    if (op.op === "policy") {
      this.allowed = op.allowed;
      if (!op.allowed) void this.endAll("off_policy");
      return;
    }
    // Ending needs nobody's yes.
    if (op.op === "close") {
      this.opening.delete(op.terminalId);
      this.held.delete(op.terminalId);
      this.child?.send(op);
      return;
    }
    if (!this.allowed || !this.opts.optIn()) {
      if (op.op === "open") this.end(op.terminalId, this.opts.optIn() ? "off_policy" : "off_device");
      return;
    }
    if (op.op === "open") void this.openTerminal(op);
    else if (this.held.has(op.terminalId)) this.child?.send(op);
    else {
      const waiting = this.opening.get(op.terminalId);
      if (waiting) {
        if (waiting.length < WAITING_MAX) waiting.push(op);
      } else if (op.op === "attach" || op.op === "restart") this.end(op.terminalId, "device_restarted");
    }
  }

  /** Every terminal ends, on this computer and in the workspace's list. */
  async endAll(reason: WorkTerminalEndReason): Promise<void> {
    const ids = [...this.held.keys(), ...this.opening.keys()];
    this.held.clear();
    this.opening.clear();
    const { child } = this;
    this.child = null;
    for (const id of ids) this.end(id, reason);
    await child?.close();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.grace) clearTimeout(this.grace);
    this.held.clear();
    this.opening.clear();
    const { child } = this;
    this.child = null;
    await child?.close();
  }

  private end(terminalId: string, reason: WorkTerminalEndReason): void {
    this.opts.send({ type: "terminal.report", terminalId, report: { state: "ended", reason } });
  }

  private async openTerminal(op: Extract<TerminalFrame["do"], { op: "open" }>): Promise<void> {
    const id = op.terminalId;
    if (this.held.has(id) || this.opening.has(id)) return;
    if (this.held.size + this.opening.size >= WORK_TERMINAL_LIMITS.perDevice) return this.end(id, "failed");
    this.opening.set(id, []);
    try {
      const cwd = await this.opts.folder(op.projectLocalId, op.sessionId);
      // Closed, switched off or refused while the folder was looked up.
      if (!this.opening.has(id)) return;
      if (!this.allowed || !this.opts.optIn() || this.stopped) return this.end(id, "off_policy");
      this.child ??= this.startChild();
      this.held.set(id, { state: "running", exitCode: null, busy: false });
      this.child.send({ op: "open", terminalId: id, cwd, cols: op.cols, rows: op.rows });
      for (const waited of this.opening.get(id) ?? []) this.child.send(waited);
    } catch (err) {
      this.held.delete(id);
      this.opts.log.warn("terminal not opened", { error: err instanceof Error ? err.name : "error" });
      this.end(id, "failed");
    } finally {
      this.opening.delete(id);
    }
  }

  private startChild(): TerminalChild {
    const child: TerminalChild = new TerminalChild({
      entry: this.opts.entry,
      env: this.opts.env,
      onOutput: (bytes) => {
        if (this.child === child && this.allowed) this.opts.sendBinary(bytes);
      },
      onReport: (id, report) => {
        if (this.child === child) this.onReport(id, report);
      },
      onCrash: () => {
        if (this.child !== child) return;
        this.opts.log.warn("the terminal process stopped");
        void this.endAll("failed");
      },
    });
    return child;
  }

  private onReport(terminalId: string, report: TerminalReport): void {
    const held = this.held.get(terminalId);
    if (!held) return;
    if (report.state === "ended") this.held.delete(terminalId);
    else if (report.state === "running")
      this.held.set(terminalId, { state: "running", exitCode: null, busy: report.busy });
    else this.held.set(terminalId, { state: "exited", exitCode: report.exitCode, busy: false });
    this.opts.send({ type: "terminal.report", terminalId, report });
  }
}
