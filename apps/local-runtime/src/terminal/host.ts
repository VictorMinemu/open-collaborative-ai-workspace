// The terminals of one computer (ADR-0203), in the child process the daemon starts for them. Each has a shell in a PTY and
// a copy of its screen: the copy answers what programs ask a terminal, and is what a window that comes back is shown.
// Everything lives in this process's memory and goes with it.

import {
  chunkTerminalText,
  encodeWorkTerminalOutput,
  WORK_TERMINAL_LIMITS as LIMITS,
  type TerminalOp,
  type TerminalReportFrame,
  type WorkTerminalOutputKind,
} from "@ocw/contracts";
import headless from "@xterm/headless";
import type { Pty, PtySpawn } from "./pty.js";
import { createSerializer, type Serializer } from "./serialize.mjs";
import { killTree, processes, treeOf } from "./tree.js";

export type TerminalReport = TerminalReportFrame["report"];
/** What the daemon asks: the wire's operations, with the folder it chose in place of the project's id. */
export type HostCommand =
  | Exclude<TerminalOp, { op: "policy" } | { op: "open" }>
  | { op: "open"; terminalId: string; cwd: string; cols: number; rows: number }
  /** The link is down: nobody is looking until they attach again. */
  | { op: "offline" };

export interface HostSinks {
  /** One output frame for one connection. */
  output(bytes: Uint8Array): void;
  report(terminalId: string, report: TerminalReport): void;
  /** The shell's process, so the daemon can end it if this process dies. */
  process(terminalId: string, shell: { pid: number; tty: string | null } | null): void;
}

/** Characters of one output frame: at most 3 bytes each, inside `outputMaxBytes`. */
const CHUNK = Math.floor(LIMITS.outputMaxBytes / 3);
/** Output waiting for one slow window; past it, it gets the screen again once it caught up. */
const BEHIND_MAX = 1024 * 1024;
const SNAPSHOT_MAX = 4 * 1024 * 1024;
/** Characters the screen copy has not drawn yet before the programs are paused. */
const PARSE_MAX = 1024 * 1024;
const BUSY_EVERY_MS = 1_000;
/** Connections to one terminal here: every API instance keeps its own `viewers`. */
const ATTACHMENTS_MAX = LIMITS.viewers * 4;
const encoder = new TextEncoder();

interface Piece {
  kind: WorkTerminalOutputKind;
  bytes: Uint8Array;
  cols: number;
  rows: number;
}
interface Attachment {
  id: string;
  seq: number;
  sent: number;
  acked: number;
  queue: Piece[];
  queued: number;
  /** Its snapshot is being taken: output waits behind it. */
  ready: boolean;
  /** It fell behind: only a new snapshot helps. */
  stale: boolean;
  seenAt: number;
}
interface Terminal {
  id: string;
  cwd: string;
  cols: number;
  rows: number;
  screen: headless.Terminal;
  serializer: Serializer;
  cursorHidden: boolean;
  pty: Pty | null;
  state: "running" | "exited";
  exitCode: number | null;
  busy: boolean;
  /** Something was typed or shown since the last look at what runs. */
  touched: boolean;
  /** The processes found in it then. */
  seen: Map<number, number>;
  attachments: Map<string, Attachment>;
  /** Output read in the current second, and what the screen has yet to draw. */
  rate: { at: number; bytes: number };
  parsing: number;
  paused: boolean;
  input: { at: number; bytes: number };
  viewedAt: number;
  ending: Promise<void> | null;
}

export interface TerminalHostOptions {
  spawn: PtySpawn;
  shell: () => { file: string; args: string[] };
  env: (shell: string) => Record<string, string>;
  sinks: HostSinks;
  now?: () => number;
  /** Tests: shorter waits. */
  idleMs?: number;
  idleBusyMs?: number;
  attachLapseMs?: number;
  tickMs?: number;
}

export class TerminalHost {
  private readonly terminals = new Map<string, Terminal>();
  private readonly timer: NodeJS.Timeout;
  private readonly now: () => number;
  private looking = false;

  constructor(private readonly opts: TerminalHostOptions) {
    this.now = opts.now ?? Date.now;
    this.timer = setInterval(() => this.tick(), opts.tickMs ?? BUSY_EVERY_MS);
    this.timer.unref();
  }

  get size(): number {
    return this.terminals.size;
  }

  run(cmd: HostCommand): void {
    if (cmd.op === "offline") {
      for (const t of this.terminals.values()) t.attachments.clear();
      return;
    }
    if (cmd.op === "open") {
      this.open(cmd);
      return;
    }
    const t = this.terminals.get(cmd.terminalId);
    if (!t) {
      // Nothing here has that id: its row, if there is one, stands for nothing.
      if (cmd.op === "attach" || cmd.op === "restart")
        this.opts.sinks.report(cmd.terminalId, { state: "ended", reason: "device_restarted" });
      return;
    }
    if (cmd.op === "close") void this.close(t);
    else if (cmd.op === "restart") this.restart(t, cmd.cols, cmd.rows);
    else if (cmd.op === "clear") this.clear(t);
    else if (cmd.op === "detach") t.attachments.delete(cmd.attachmentId);
    else if (cmd.op === "attach") this.attach(t, cmd);
    else {
      const a = t.attachments.get(cmd.attachmentId);
      if (!a) return;
      a.seenAt = this.now();
      if (cmd.op === "input") this.input(t, cmd.data);
      else if (cmd.op === "resize") this.resize(t, cmd.cols, cmd.rows);
      else if (cmd.bytes > a.acked && cmd.bytes <= a.sent) {
        a.acked = cmd.bytes;
        this.flush(t, a);
      }
    }
  }

  /** Ends every terminal and everything running in them. */
  async closeAll(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all([...this.terminals.values()].map((t) => this.close(t)));
  }

  private open(cmd: Extract<HostCommand, { op: "open" }>): void {
    if (this.terminals.has(cmd.terminalId)) return;
    if (this.terminals.size >= LIMITS.perDevice) {
      this.opts.sinks.report(cmd.terminalId, { state: "ended", reason: "failed" });
      return;
    }
    const screen = new headless.Terminal({
      cols: cmd.cols,
      rows: cmd.rows,
      scrollback: LIMITS.scrollbackLines,
      allowProposedApi: true,
    });
    const serializer = createSerializer();
    screen.loadAddon(serializer);
    const t: Terminal = {
      id: cmd.terminalId,
      cwd: cmd.cwd,
      cols: cmd.cols,
      rows: cmd.rows,
      screen,
      serializer,
      cursorHidden: false,
      pty: null,
      state: "running",
      exitCode: null,
      busy: false,
      touched: true,
      seen: new Map(),
      attachments: new Map(),
      rate: { at: 0, bytes: 0 },
      parsing: 0,
      paused: false,
      input: { at: 0, bytes: 0 },
      viewedAt: this.now(),
      ending: null,
    };
    // The one answer to what a program asks its terminal: windows that draw the same output stay silent.
    screen.onData((reply) => t.pty?.write(reply));
    for (const [final, hidden] of [
      ["h", false],
      ["l", true],
    ] as const)
      screen.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
        if (params.includes(25)) t.cursorHidden = hidden;
        return false;
      });
    this.terminals.set(t.id, t);
    this.start(t);
  }

  private start(t: Terminal): void {
    const shell = this.opts.shell();
    let pty: Pty;
    try {
      pty = this.opts.spawn(shell.file, shell.args, {
        name: "xterm-256color",
        cols: t.cols,
        rows: t.rows,
        cwd: t.cwd,
        env: this.opts.env(shell.file),
      });
    } catch {
      this.terminals.delete(t.id);
      t.screen.dispose();
      this.opts.sinks.report(t.id, { state: "ended", reason: "failed" });
      return;
    }
    t.pty = pty;
    t.seen = new Map();
    t.state = "running";
    t.exitCode = null;
    t.busy = false;
    const tty = pty.ptsName ?? null;
    this.opts.sinks.process(t.id, { pid: pty.pid, tty });
    pty.onData((data) => {
      if (t.pty === pty) this.output(t, data);
    });
    pty.onExit(({ exitCode, signal }) => {
      // What the shell left behind goes with it: a terminal owns everything that ran in it.
      const ended = killTree(pty.pid, tty, { graceMs: 300, seen: t.seen });
      if (t.pty !== pty) return;
      t.pty = null;
      void ended.then(() => {
        if (!t.pty) this.opts.sinks.process(t.id, null);
      });
      if (t.ending) return;
      t.state = "exited";
      t.exitCode = signal ? 128 + signal : exitCode;
      t.busy = false;
      this.report(t);
    });
    this.report(t);
  }

  private report(t: Terminal): void {
    this.opts.sinks.report(
      t.id,
      t.state === "running" ? { state: "running", busy: t.busy } : { state: "exited", exitCode: t.exitCode },
    );
  }

  private output(t: Terminal, data: string): void {
    const now = this.now();
    if (now - t.rate.at >= 1_000) t.rate = { at: now, bytes: 0 };
    t.rate.bytes += data.length;
    t.parsing += data.length;
    t.touched = true;
    if (!t.paused && (t.rate.bytes > LIMITS.outputBytesPerSecond || t.parsing > PARSE_MAX)) {
      t.paused = true;
      t.pty?.pause();
      const again = setInterval(
        () => {
          if (t.parsing > PARSE_MAX / 2) return;
          clearInterval(again);
          t.paused = false;
          t.rate = { at: this.now(), bytes: 0 };
          t.pty?.resume();
        },
        Math.max(20, 1_000 - (now - t.rate.at)),
      );
    }
    t.screen.write(data, () => {
      t.parsing -= data.length;
    });
    for (const a of t.attachments.values()) this.queue(t, a, "data", data);
  }

  private queue(t: Terminal, a: Attachment, kind: WorkTerminalOutputKind, text: string): void {
    if (a.stale) return;
    const size = { cols: t.cols, rows: t.rows };
    if (kind === "size") a.queue.push({ kind, bytes: new Uint8Array(), ...size });
    else
      for (const part of chunkTerminalText(text, CHUNK)) {
        const bytes = encoder.encode(part);
        a.queue.push({ kind, bytes, ...size });
        a.queued += bytes.length;
      }
    if (a.queued > BEHIND_MAX && a.ready) {
      a.stale = true;
      a.queue = [];
      a.queued = 0;
    }
    this.flush(t, a);
  }

  private flush(t: Terminal, a: Attachment): void {
    if (!a.ready) return;
    while (a.queue.length > 0 && a.sent - a.acked < LIMITS.windowBytes) {
      const piece = a.queue.shift() as Piece;
      a.queued -= piece.bytes.length;
      if (piece.kind === "reset") {
        a.seq = 0;
        a.sent = 0;
        a.acked = 0;
      }
      const frame = encodeWorkTerminalOutput({
        kind: piece.kind,
        terminalId: t.id,
        attachmentId: a.id,
        seq: a.seq++,
        cols: piece.cols,
        rows: piece.rows,
        payload: piece.bytes,
      });
      a.sent += piece.bytes.length;
      if (frame) this.opts.sinks.output(frame);
    }
    if (a.stale && a.sent === a.acked) this.snapshot(t, a);
  }

  /** Sends the whole screen, then what came after it. */
  private snapshot(t: Terminal, a: Attachment): void {
    a.stale = false;
    a.ready = false;
    a.queue = [];
    a.queued = 0;
    // Drawn up to here when this runs: later output is already waiting in the queue.
    t.screen.write("", () => {
      if (t.attachments.get(a.id) !== a) return;
      let text = "";
      for (const scrollback of [LIMITS.scrollbackLines, 500, 0]) {
        text = t.serializer.serialize({ scrollback });
        if (text.length <= SNAPSHOT_MAX) break;
      }
      if (t.cursorHidden) text += "\u001b[?25l";
      const pieces = chunkTerminalText(text.slice(0, SNAPSHOT_MAX), CHUNK);
      const size = { cols: t.cols, rows: t.rows };
      a.queue.unshift(
        ...[pieces[0] ?? "", ...pieces.slice(1)].map((part, i) => ({
          kind: i === 0 ? ("reset" as const) : ("data" as const),
          bytes: encoder.encode(part),
          ...size,
        })),
      );
      a.queued = a.queue.reduce((n, p) => n + p.bytes.length, 0);
      a.ready = true;
      a.sent = 0;
      a.acked = 0;
      this.flush(t, a);
    });
  }

  private attach(t: Terminal, cmd: Extract<HostCommand, { op: "attach" }>): void {
    const known = t.attachments.get(cmd.attachmentId);
    if (known) {
      known.seenAt = this.now();
      return;
    }
    if (t.attachments.size >= ATTACHMENTS_MAX) return;
    // The window that just opened is the one somebody is looking at: its size counts.
    this.resize(t, cmd.cols, cmd.rows);
    const a: Attachment = {
      id: cmd.attachmentId,
      seq: 0,
      sent: 0,
      acked: 0,
      queue: [],
      queued: 0,
      ready: false,
      stale: false,
      seenAt: this.now(),
    };
    t.attachments.set(a.id, a);
    this.snapshot(t, a);
  }

  private input(t: Terminal, data: string): void {
    const now = this.now();
    if (now - t.input.at >= 1_000) t.input = { at: now, bytes: 0 };
    t.input.bytes += Buffer.byteLength(data);
    if (t.input.bytes > LIMITS.inputBytesPerSecond) return;
    t.touched = true;
    t.pty?.write(data);
  }

  private resize(t: Terminal, cols: number, rows: number): void {
    if (t.cols === cols && t.rows === rows) return;
    t.cols = cols;
    t.rows = rows;
    try {
      t.pty?.resize(cols, rows);
    } catch {
      // The shell is on its way out.
    }
    // In step with the output: what came before was drawn at the old size.
    t.screen.write("", () => t.screen.resize(cols, rows));
    for (const a of t.attachments.values()) this.queue(t, a, "size", "");
  }

  /** Forgets the scrollback and what is on screen but the line in front, everywhere at once. */
  private clear(t: Terminal): void {
    t.screen.write("", () => {
      t.screen.clear();
      for (const a of t.attachments.values()) this.snapshot(t, a);
    });
  }

  private restart(t: Terminal, cols: number, rows: number): void {
    if (t.state !== "exited" || t.ending) return;
    this.resize(t, cols, rows);
    // The old screen stays above; its modes (mouse, alternate screen, hidden cursor) do not.
    const line =
      "\u001b[?1049l\u001b[!p\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?2004l\u001b[?25h\u001b[0m\r\n";
    t.screen.write(line);
    for (const a of t.attachments.values()) this.queue(t, a, "data", line);
    this.start(t);
  }

  private close(t: Terminal, reason?: "idle"): Promise<void> {
    t.ending ??= (async () => {
      t.attachments.clear();
      const pty = t.pty;
      if (pty) {
        await killTree(pty.pid, pty.ptsName ?? null, { seen: t.seen });
        try {
          pty.kill(process.platform === "win32" ? undefined : "SIGKILL");
        } catch {
          // Gone already.
        }
      }
      this.opts.sinks.process(t.id, null);
      this.terminals.delete(t.id);
      t.screen.dispose();
      if (reason) this.opts.sinks.report(t.id, { state: "ended", reason });
    })();
    return t.ending;
  }

  private tick(): void {
    void this.look();
    const now = this.now();
    for (const t of this.terminals.values()) {
      if (t.ending) continue;
      for (const a of t.attachments.values())
        if (now - a.seenAt > (this.opts.attachLapseMs ?? LIMITS.attachLapseMs)) t.attachments.delete(a.id);
      if (t.attachments.size > 0) t.viewedAt = now;
      const limit = t.busy
        ? (this.opts.idleBusyMs ?? LIMITS.idleBusyMs)
        : (this.opts.idleMs ?? LIMITS.idleMs);
      if (now - t.viewedAt > limit) void this.close(t, "idle");
    }
  }

  /**
   * Whether something besides the shell is in front: the tty's foreground group is not the shell's. Only that fact is
   * read, never what runs. Asked only after something happened in a terminal.
   */
  private async look(): Promise<void> {
    // Windows does not say.
    if (this.looking || process.platform === "win32") return;
    const active = [...this.terminals.values()].filter((t) => t.pty && !t.ending && t.touched);
    if (active.length === 0) return;
    this.looking = true;
    for (const t of active) t.touched = false;
    try {
      const all = await processes();
      for (const t of active) {
        const shell = all.find((p) => p.pid === t.pty?.pid);
        if (!shell || shell.front <= 0) continue;
        t.seen = new Map(treeOf(all, shell.pid, t.pty?.ptsName ?? null, t.seen).map((p) => [p.pid, p.group]));
        const busy = shell.front !== shell.group;
        // A program that starts and ends in silence would otherwise be asked about never again.
        if (busy) t.touched = true;
        if (busy === t.busy) continue;
        t.busy = busy;
        this.report(t);
      }
    } finally {
      this.looking = false;
    }
  }
}
