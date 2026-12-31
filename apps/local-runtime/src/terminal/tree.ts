// The processes of a terminal (ADR-0203): what runs in front, and how everything it started is ended, first with SIGHUP
// as a closed terminal does, then with SIGKILL. Used by the terminal host, and by the daemon when the host died.

import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";

export interface Proc {
  pid: number;
  ppid: number;
  group: number;
  /** The group in front on its tty. */
  front: number;
  tty: string;
  /** Linux: the shell it was started from, whatever became of its parent. macOS does not say (null). */
  session: number | null;
}
/** Processes seen in a terminal before, with their group: a job outlives its shell under another parent. */
export type Seen = ReadonlyMap<number, number>;

const run = (file: string, args: string[]) =>
  new Promise<string>((resolve) => {
    execFile(file, args, { timeout: 5_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (_err, stdout) =>
      resolve(String(stdout ?? "")),
    );
  });

/** One `/proc/<pid>/stat`. The name, in parentheses, may hold anything; it is skipped, never read. */
export function parseStat(pid: number, stat: string): Proc | null {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const [ppid, group, session, device, front] = fields.slice(1, 6).map(Number);
  if (
    ppid === undefined ||
    group === undefined ||
    session === undefined ||
    device === undefined ||
    front === undefined ||
    [ppid, group, session, device, front].some((n) => !Number.isInteger(n))
  )
    return null;
  // The kernel's device number: pseudo-terminals are majors 136 to 143, 256 each here, then the high bits.
  const major = (device >>> 8) & 0xfff;
  const minor = (device & 0xff) | ((device >>> 12) & 0xfff00);
  const pts = major >= 136 && major <= 143 ? `pts/${(major - 136) * 256 + minor}` : "?";
  return { pid, ppid, group, front, session, tty: pts };
}

/** Linux without `ps`, which small servers and containers often lack. */
async function fromProc(): Promise<Proc[]> {
  const pids = (await readdir("/proc").catch(() => [])).filter((name) => /^\d+$/.test(name));
  const all = await Promise.all(
    pids.map((pid) =>
      readFile(`/proc/${pid}/stat`, "latin1").then(
        (stat) => parseStat(Number(pid), stat),
        () => null, // It ended meanwhile.
      ),
    ),
  );
  return all.filter((p) => p !== null);
}

/** Numbers and the tty only: no command line is ever read. Empty where there is no usable `ps`. */
export async function processes(): Promise<Proc[]> {
  if (process.platform === "win32") return [];
  if (process.platform === "linux") return fromProc();
  const out = await run("ps", ["-A", "-o", "pid=,ppid=,pgid=,tpgid=,tty="]);
  const list: Proc[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)/.exec(line);
    if (!m) continue;
    const [pid, ppid, group, front] = m.slice(1, 5).map(Number) as [number, number, number, number];
    list.push({ pid, ppid, group, front, session: null, tty: m[5] as string });
  }
  return list;
}

/**
 * The live processes of a terminal: its shell, what descends from it, what was started from it, what was seen in it
 * before, and what the system's first process adopted on its tty. (A tty's name and a process id are used again, by a
 * process with another parent or group.)
 */
export function treeOf(
  all: readonly Proc[],
  shell: number,
  tty: string | null,
  seen: Seen = new Map(),
): Proc[] {
  const name = tty?.replace(/^\/dev\//, "");
  const own = new Set(
    all
      .filter(
        (p) =>
          p.pid === shell ||
          p.ppid === shell ||
          p.session === shell ||
          seen.get(p.pid) === p.group ||
          (p.ppid === 1 && p.tty === name),
      )
      .map((p) => p.pid),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of all)
      if (!own.has(p.pid) && own.has(p.ppid)) {
        own.add(p.pid);
        grew = true;
      }
  }
  own.delete(process.pid);
  own.delete(1);
  return all.filter((p) => own.has(p.pid));
}

function signal(pids: Iterable<number>, name: "SIGHUP" | "SIGKILL"): void {
  for (const pid of pids)
    try {
      process.kill(pid, name);
    } catch {
      // Already gone.
    }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function killTree(
  shell: number,
  tty: string | null,
  { graceMs = 800, seen = new Map() }: { graceMs?: number; seen?: Seen } = {},
): Promise<void> {
  if (!Number.isInteger(shell) || shell <= 1) return;
  if (process.platform === "win32") {
    await run("taskkill", ["/PID", String(shell), "/T", "/F"]);
    return;
  }
  // Read before the first signal: a child outlives its parent and would no longer be found under it.
  const first = await processes();
  if (first.length === 0) {
    // No usable `ps` here: at least the shell and its own group.
    signal([-shell, shell], "SIGHUP");
    await sleep(graceMs);
    signal([-shell, shell], "SIGKILL");
    return;
  }
  const known = new Map(seen);
  for (const until = Date.now() + graceMs, all = { now: first }; ; all.now = await processes()) {
    const left = treeOf(all.now, shell, tty, known);
    if (left.length === 0) return;
    const pids = left.map((p) => p.pid);
    if (Date.now() >= until) {
      signal(pids, "SIGKILL");
      return;
    }
    if (all.now === first) signal(pids, "SIGHUP");
    for (const p of left) known.set(p.pid, p.group);
    await sleep(50);
  }
}
