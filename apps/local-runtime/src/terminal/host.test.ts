import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeWorkTerminalOutput, WORK_TERMINAL_LIMITS, type WorkTerminalOutput } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { shellEnv } from "./env.js";
import { type HostSinks, TerminalHost, type TerminalHostOptions, type TerminalReport } from "./host.js";
import { loadPty, type PtySpawn } from "./pty.js";
import { parseStat } from "./tree.js";

/** ADR-0203 with a real shell in a real PTY: open, type, resize, exit, close with its whole tree, reconnect, bounds. */

const posix = process.platform !== "win32";
const T = "0198a5b0-0000-7000-8000-000000000001";
const A = "0198a5b0-0000-7000-8000-00000000000a";
const B = "0198a5b0-0000-7000-8000-00000000000b";
const size = { cols: 80, rows: 24 };
let spawn: PtySpawn;
let dir: string;
const hosts: TerminalHost[] = [];

beforeAll(async () => {
  spawn = await loadPty();
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ocw-terminal-")));
});
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.closeAll()));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function until<V>(fn: () => V | false | undefined | null, ms = 10_000): Promise<V> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function start(opts: Partial<TerminalHostOptions> = {}) {
  const frames: WorkTerminalOutput[] = [];
  const reports: TerminalReport[] = [];
  let shell: Parameters<HostSinks["process"]>[1] = null;
  /** Acknowledge what each window has drawn, as the web does. */
  const acking = new Set([A, B]);
  const drawn = new Map<string, number>();
  const host: TerminalHost = new TerminalHost({
    spawn,
    shell: () => ({ file: "/bin/sh", args: [] }),
    env: (file) => ({ ...shellEnv(process.env, file), PS1: "$ " }),
    tickMs: 50,
    sinks: {
      output: (bytes) => {
        const f = decodeWorkTerminalOutput(bytes);
        if (!f) throw new Error("bad frame");
        frames.push({ ...f, payload: Uint8Array.from(f.payload) });
        const total = (f.kind === "reset" ? 0 : (drawn.get(f.attachmentId) ?? 0)) + f.payload.length;
        drawn.set(f.attachmentId, total);
        if (acking.has(f.attachmentId))
          setImmediate(() =>
            host.run({ op: "ack", terminalId: T, attachmentId: f.attachmentId, bytes: total }),
          );
      },
      report: (_id, r) => reports.push(r),
      process: (_id, p) => {
        if (p) shell = p;
      },
    },
    ...opts,
  });
  hosts.push(host);
  /** What a window that drew every frame since its last reset has received. */
  const seen = (id = A) => {
    const mine = frames.filter((f) => f.attachmentId === id);
    const from = mine.findLastIndex((f) => f.kind === "reset");
    return Buffer.concat(mine.slice(Math.max(0, from)).map((f) => f.payload)).toString("utf8");
  };
  const type = (data: string, id = A) => host.run({ op: "input", terminalId: T, attachmentId: id, data });
  const attach = (id = A, s = size) => host.run({ op: "attach", terminalId: T, attachmentId: id, ...s });
  host.run({ op: "open", terminalId: T, cwd: dir, ...size });
  return { host, frames, reports, seen, type, attach, acking, pid: () => shell?.pid ?? 0 };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.runIf(posix)("a terminal", () => {
  it("opens in its folder, runs what is typed, tells a running program apart, and says how it ended", async () => {
    const t = start();
    t.attach();
    await until(() => t.seen().includes("$ "));
    t.type("pwd\r");
    await until(() => t.seen().includes(dir));
    expect(t.reports[0]).toEqual({ state: "running", busy: false });
    t.type("sleep 0.6\r");
    await until(() => t.reports.some((r) => r.state === "running" && r.busy));
    await until(() => t.reports.at(-1)?.state === "running" && !(t.reports.at(-1) as { busy: boolean }).busy);
    t.type("exit 7\r");
    expect(await until(() => t.reports.find((r) => r.state === "exited"))).toEqual({
      state: "exited",
      exitCode: 7,
    });
    // Its last screen can still be read, and it can start again.
    t.attach(B);
    await until(() => t.seen(B).includes(dir));
    t.host.run({ op: "restart", terminalId: T, ...size });
    await until(() => t.reports.at(-1)?.state === "running");
    t.type("echo again-$((40+2))\r");
    await until(() => t.seen().includes("again-42"));
  });

  it("gives the shell the size of the window used last, and tells the others", async () => {
    const t = start();
    t.attach();
    t.attach(B, { cols: 100, rows: 30 });
    await until(() => t.seen(B).includes("$ "));
    t.type("stty size\r", B);
    await until(() => t.seen(B).includes("30 100"));
    expect(t.frames.some((f) => f.attachmentId === A && f.kind === "size" && f.cols === 100)).toBe(true);
    t.host.run({ op: "resize", terminalId: T, attachmentId: A, cols: 60, rows: 20 });
    t.type("stty size\r");
    await until(() => t.seen().includes("20 60"));
  });

  it("closing ends the whole tree: background jobs, and what ignores the hang-up", async () => {
    const t = start();
    t.attach();
    t.type("sleep 300 & echo job:$! .\r");
    const job = Number((await until(() => /job:(\d+) \./.exec(t.seen())))[1]);
    t.type("sh -c 'trap \"\" HUP TERM; echo deaf:$$:; while :; do sleep 1; done'\r");
    const deaf = Number((await until(() => /deaf:(\d+):/.exec(t.seen())))[1]);
    const shell = t.pid();
    expect([shell, job, deaf].map(alive)).toEqual([true, true, true]);
    t.host.run({ op: "close", terminalId: T });
    await until(() => t.host.size === 0);
    await until(() => ![shell, job, deaf].some(alive));
  });

  it("a shell that exits leaves nothing running behind it", async () => {
    const t = start();
    t.attach();
    t.type("nohup sleep 300 >/dev/null 2>&1 & echo job:$! .\r");
    const job = Number((await until(() => /job:(\d+) \./.exec(t.seen())))[1]);
    // macOS forgets which terminal a job came from once its shell is gone: it is known from the last look.
    await new Promise((r) => setTimeout(r, 300));
    t.type("exit\r");
    await until(() => t.reports.at(-1)?.state === "exited");
    await until(() => !alive(job));
  });

  it("a window that comes back gets the screen, its colours and its modes, then goes on from there", async () => {
    const t = start();
    t.attach();
    t.type("printf '\\033[31mred\\033[0m\\033[?2004h\\033[?25l'; for i in 1 2 3; do echo line-$i; done\r");
    await until(() => t.seen().includes("line-3"));
    t.host.run({ op: "detach", terminalId: T, attachmentId: A });
    // Nobody looking: it goes on, and what it prints meanwhile is there too.
    t.attach(B);
    await until(() => t.seen(B).includes("line-3"));
    expect(t.frames.find((f) => f.attachmentId === B)).toMatchObject({ kind: "reset", seq: 0 });
    const screen = t.seen(B);
    for (const part of ["\u001b[31mred", "\u001b[?2004h", "\u001b[?25l"]) expect(screen).toContain(part);
    t.type("echo after\r", B);
    await until(() => t.seen(B).lastIndexOf("after") > screen.length);
    const seqs = t.frames.filter((f) => f.attachmentId === B).map((f) => f.seq);
    expect(seqs).toEqual(seqs.map((_, i) => i));
    expect(
      t.frames.some((f) => f.attachmentId === A && f.seq > 0 && Buffer.from(f.payload).includes("after")),
    ).toBe(false);
  });

  it("asks nothing of the windows: the computer answers a program's questions itself", async () => {
    const t = start();
    t.attach();
    await until(() => t.seen().includes("$ "));
    // Where is the cursor? Read back raw, printed as text.
    t.type("stty raw -echo; printf '\\033[6n'; dd bs=1 count=5 2>/dev/null | od -c; stty sane\r");
    await until(() => /033\s+\[/.test(t.seen()));
  });

  it("a window that stops drawing is sent a bounded amount, and the screen as it is once it draws again", async () => {
    const t = start();
    t.acking.delete(A);
    t.attach();
    await until(() => t.frames.length > 0);
    t.type("yes 0123456789abcdef0123456789abcdef | head -c 6000000; echo; echo the-end\r");
    await until(() => t.reports.some((r) => r.state === "running" && r.busy)).catch(() => {});
    await new Promise((r) => setTimeout(r, 2_500));
    const sent = () => {
      const mine = t.frames.filter((f) => f.attachmentId === A);
      return mine
        .slice(mine.findLastIndex((f) => f.kind === "reset"))
        .reduce((n, f) => n + f.payload.length, 0);
    };
    expect(sent()).toBeLessThanOrEqual(
      WORK_TERMINAL_LIMITS.windowBytes + WORK_TERMINAL_LIMITS.outputMaxBytes,
    );
    t.acking.add(A);
    t.host.run({ op: "ack", terminalId: T, attachmentId: A, bytes: sent() });
    await until(() => t.seen().includes("the-end"), 15_000);
    // The screen again, not six megabytes of what scrolled away.
    expect(Buffer.byteLength(t.seen())).toBeLessThan(500_000);
  }, 30_000);

  it("forgets the scrollback on Clear, everywhere", async () => {
    const t = start();
    t.attach();
    t.type("for i in $(seq 1 200); do echo row-$i; done\r");
    await until(() => t.seen().includes("row-200"));
    t.host.run({ op: "clear", terminalId: T });
    await until(() => !t.seen().includes("row-1\r"));
    t.attach(B);
    await until(() => t.frames.some((f) => f.attachmentId === B));
    expect(t.seen(B)).not.toContain("row-1");
  });

  it("ends by itself after a long time with nobody looking, later while a program runs", async () => {
    const t = start({ idleMs: 400, idleBusyMs: 60_000 });
    t.attach();
    t.type("sleep 1.2\r");
    await until(() => t.reports.some((r) => r.state === "running" && r.busy));
    t.host.run({ op: "offline" });
    await new Promise((r) => setTimeout(r, 700));
    expect(t.host.size).toBe(1);
    await until(() => t.reports.find((r) => r.state === "ended"));
    expect(t.reports.at(-1)).toEqual({ state: "ended", reason: "idle" });
    await until(() => !alive(t.pid()));
  });

  it("takes input only from a window that is attached, and opens no more than its limit", async () => {
    const t = start();
    t.type("echo ghost\r");
    t.attach();
    await until(() => t.seen().includes("$ "));
    await new Promise((r) => setTimeout(r, 200));
    expect(t.seen()).not.toContain("ghost");
    for (let i = 0; i < WORK_TERMINAL_LIMITS.perDevice + 2; i++)
      t.host.run({ op: "open", terminalId: `${T.slice(0, 34)}${10 + i}`, cwd: dir, ...size });
    expect(t.host.size).toBeLessThanOrEqual(WORK_TERMINAL_LIMITS.perDevice);
    expect(t.reports).toContainEqual({ state: "ended", reason: "failed" });
  });

  it("starts with the person's own things and none of the daemon's", async () => {
    const parent = {
      ...process.env,
      OCW_DEVICE_TOKEN: "canary",
      ANTHROPIC_API_KEY: "canary",
      HTTPS_PROXY: "http://canary",
      ELECTRON_RUN_AS_NODE: "1",
      NODE_OPTIONS: "--canary",
      LC_CTYPE: "en_US.UTF-8",
    };
    const t = start({ env: (file) => shellEnv(parent, file) });
    t.attach();
    t.type("env; echo env-'end'\r");
    await until(() => t.seen().includes("env-end\r"));
    expect(t.seen()).toContain("TERM=xterm-256color");
    expect(t.seen()).toContain("LC_CTYPE=en_US.UTF-8");
    expect(t.seen()).not.toMatch(/canary|OCW_|ELECTRON|NODE_OPTIONS/);
  });
});

it.runIf(posix)("no shell of these tests is left", async () => {
  await Promise.all(hosts.splice(0).map((h) => h.closeAll()));
  const mine = execFileSync("ps", ["-A", "-o", "ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => l.trim().startsWith(`${process.pid} `) && !l.includes("ps -A"));
  expect(mine.filter((l) => /\/bin\/sh|sleep 300/.test(l))).toEqual([]);
});

describe("what Linux says about a process (ADR-0203)", () => {
  it("reads parent, group, session, tty and what is in front, whatever the program is called", () => {
    // Fields 4 to 8 after the name: parent, group, session, tty device (136 << 8 | 3), group in front.
    expect(parseStat(42, "42 (a) b (c) R 7 40 30 34819 40 4194304 1 2 3")).toEqual({
      pid: 42,
      ppid: 7,
      group: 40,
      session: 30,
      front: 40,
      tty: "pts/3",
    });
    expect(parseStat(1, "1 (init) S 0 1 1 0 -1 4194560 1")?.tty).toBe("?");
    expect(parseStat(1, "garbage")).toBeNull();
  });
});
