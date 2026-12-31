import { execFile } from "node:child_process";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { sep, win32 } from "node:path";

/**
 * Which processes a turn started (ADR-0203). Stop ends a turn only once nothing of that turn runs, and leaves alone
 * what earlier turns left in the background, so both adapters need to tell one from the other.
 *
 * Every process is known by its pid and its start, never by a pid alone. What was not there when the turn's message was
 * sent and hangs from the CLI belongs to the turn. A program that detached itself hangs from nobody: it is the turn's
 * when it still carries the mark of the CLI in its environment. macOS hides the environment of the programs that come
 * with it, so a detached `sleep` cannot be told from one of the person's own: when such a program works in the
 * session's folder the answer is `unknown`, and nobody's process is ended on a guess.
 */

export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  /** When it started, as its system writes it: only compared for equality. */
  started: string;
}

/** The mark that every process below a CLI inherits. Its value names one process of the CLI. */
export const CLI_MARK = "OCW_CLI_RUN";

export interface ProcessSource {
  /** Every process of this user; null where the system cannot be asked. */
  list(): Promise<Proc[] | null>;
  /** `env`: null when the system does not show it. */
  look(pids: number[]): Promise<Map<number, { env: string | null; cwd: string | null }>>;
  kill(pid: number, signal: NodeJS.Signals): void;
  /** Whether a detached process always hangs from pid 1. Linux may give it to a session manager instead. */
  readonly adoptedByInit: boolean;
  /** Where nothing can be listed: ends a process with everything below it. */
  endTree?(pid: number): Promise<void>;
}

/** `gone`: nothing of the turn runs. `unknown`: it cannot be told. `alive`: something would not end. */
export type TurnEnd = "gone" | "unknown" | "alive";

const TERM_MS = 5_000;
const KILL_MS = 5_000;
const STEP_MS = 100;
const COMMAND_MS = 5_000;

const run = (file: string, args: string[]) =>
  new Promise<string | null>((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: "utf8",
        maxBuffer: 1 << 25,
        timeout: COMMAND_MS,
        windowsHide: true,
        // `ps` writes a start in the local time, which a journey or a change of the clock moves.
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      },
      // `ps` and `lsof` end with 1 when a pid they were asked about is gone; what they printed still holds.
      (err, stdout) => resolve(err && typeof err.code !== "number" ? null : stdout),
    );
  });

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name);
  } catch {
    // It ended first.
  }
};

const mac: ProcessSource = {
  adoptedByInit: true,
  async list() {
    const out = await run("/bin/ps", ["-xo", "pid=,ppid=,pgid=,stat=,lstart="]);
    if (!out) return null;
    return out.split("\n").flatMap((line) => {
      // A `Z` has ended: only its parent has not noticed yet.
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+[^Z\s]\S*\s+(.+?)\s*$/u.exec(line);
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: String(m[4]) }] : [];
    });
  },
  async look(pids) {
    const seen = new Map<number, { env: string | null; cwd: string | null }>();
    if (pids.length === 0) return seen;
    const [envs, plain, cwds] = await Promise.all([
      run("/bin/ps", ["-wwEo", "pid=,command=", "-p", pids.join(",")]),
      run("/bin/ps", ["-wwo", "pid=,command=", "-p", pids.join(",")]),
      run("/usr/sbin/lsof", ["-a", "-d", "cwd", "-Fpn", "-p", pids.join(",")]),
    ]);
    const rows = (out: string | null) =>
      new Map(
        (out ?? "").split("\n").flatMap((line) => {
          const m = /^\s*(\d+)\s(.*)$/u.exec(line);
          return m ? [[Number(m[1]), String(m[2])] as const] : [];
        }),
      );
    const withEnv = rows(envs);
    const without = rows(plain);
    let pid = 0;
    const cwd = new Map<number, string>();
    for (const line of (cwds ?? "").split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n")) cwd.set(pid, line.slice(1));
    }
    for (const id of pids) {
      const all = withEnv.get(id);
      const command = without.get(id);
      const env = all && command && all.length > command.length ? all.slice(command.length) : null;
      seen.set(id, { env, cwd: cwd.get(id) ?? null });
    }
    return seen;
  },
  kill: signal,
};

const linux: ProcessSource = {
  adoptedByInit: false,
  async list() {
    const uid = process.getuid?.();
    const names = await readdir("/proc").catch(() => null);
    if (!names) return null;
    const found = await Promise.all(
      names
        .filter((n) => /^\d+$/u.test(n))
        .map(async (n): Promise<Proc | null> => {
          try {
            if ((await stat(`/proc/${n}`)).uid !== uid) return null;
            const line = await readFile(`/proc/${n}/stat`, "utf8");
            // The name may hold spaces and brackets: the fields start after its last bracket.
            const f = line.slice(line.lastIndexOf(")") + 2).split(" ");
            if (f[0] === "Z") return null;
            return { pid: Number(n), ppid: Number(f[1]), pgid: Number(f[2]), started: String(f[19]) };
          } catch {
            return null;
          }
        }),
    );
    return found.filter((p) => p !== null);
  },
  async look(pids) {
    const all = await Promise.all(
      pids.map(async (pid) => {
        const [env, cwd] = await Promise.all([
          readFile(`/proc/${pid}/environ`, "utf8").then(
            (text) => text.replaceAll("\0", " "),
            () => null,
          ),
          readlink(`/proc/${pid}/cwd`).catch(() => null),
        ]);
        return [pid, { env, cwd }] as const;
      }),
    );
    return new Map(all);
  },
  kill: signal,
};

/** Windows: every Stop ends the whole CLI, as one tree. */
const windows: ProcessSource = {
  adoptedByInit: false,
  list: async () => null,
  look: async () => new Map(),
  kill: signal,
  async endTree(pid) {
    const root = process.env.SystemRoot ?? "C:\\Windows";
    await run(win32.join(root, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"]);
  },
};

export const systemProcesses: ProcessSource =
  process.platform === "darwin" ? mac : process.platform === "linux" ? linux : windows;

export const key = (p: Proc) => `${p.pid}@${p.started}`;
const inside = (cwd: string | null, folder: string) =>
  cwd !== null && (cwd === folder || cwd.startsWith(folder.endsWith(sep) ? folder : folder + sep));

export class TurnProcesses {
  /** What ran on this computer when the turn's message was sent; null = it could not be read. */
  private before: Set<string> | null = null;
  /** The same for the first turn of this CLI. */
  private first: Set<string> | null = null;
  /** Seen below the CLI before it was ended, so that they are found again once nothing holds them. */
  private readonly held = new Set<string>();
  /** The process groups of what was seen to be the CLI's. */
  private readonly groups = new Set<number>();
  private rootPid: number | undefined;

  constructor(
    /** The value of `CLI_MARK` in the CLI's environment. */
    private readonly mark: string,
    /** The session's folder, as the system writes it. */
    private readonly folder: string,
    /** The process this daemon started for the CLI, once it has. */
    private readonly root: () => number | undefined,
    private readonly source: ProcessSource = systemProcesses,
    private readonly times = { term: TERM_MS, kill: KILL_MS },
  ) {}

  /** Before the turn's message is sent. */
  async begin(): Promise<void> {
    this.before = null;
    const now = await this.source.list();
    if (!now) return;
    this.before = new Set(now.map(key));
    this.first ??= this.before;
  }

  /** The CLI began a turn by itself: nobody read what ran before it. */
  forget(): void {
    this.before = null;
  }

  /** Ends what the turn started and proves it. Everything older, the CLI included, stays. */
  async end(): Promise<TurnEnd> {
    const { before } = this;
    if (!before) return "unknown";
    const fresh = (p: Proc) => !before.has(key(p));
    return this.endAll(fresh, fresh, false);
  }

  /** What hangs from the CLI now. Called right before the CLI itself is ended. */
  async hold(): Promise<void> {
    const now = await this.source.list();
    if (!now) return;
    for (const p of below(now, this.roots())) {
      this.held.add(key(p));
      this.groups.add(p.pgid);
    }
  }

  /**
   * The same for everything that ever hung from this CLI, which has ended. `known`: the caller has another proof that
   * something of this CLI still runs, so the only group that cannot be told from it is it.
   */
  endEverything(known = false): Promise<TurnEnd> {
    const { first } = this;
    return this.endAll(
      () => true,
      (p) => !first?.has(key(p)),
      known,
    );
  }

  private roots(): Set<number> {
    this.rootPid = this.root() ?? this.rootPid;
    return new Set(this.rootPid ? [this.rootPid] : []);
  }

  private async endAll(
    candidate: (p: Proc) => boolean,
    suspect: (p: Proc) => boolean,
    known: boolean,
  ): Promise<TurnEnd> {
    const start = Date.now();
    const told = new Map<string, NodeJS.Signals>();
    for (;;) {
      const found = await this.find(candidate, suspect);
      if (!found) return "unknown";
      const { ours, unsure } = found;
      if (known && ours.length === 0 && new Set(unsure.map((p) => p.pgid)).size === 1) ours.push(...unsure);
      if (ours.length === 0) return unsure.length > 0 ? "unknown" : "gone";
      const passed = Date.now() - start;
      if (passed > this.times.term + this.times.kill) return "alive";
      const name = passed > this.times.term ? "SIGKILL" : "SIGTERM";
      for (const p of ours) {
        if (told.get(key(p)) === name) continue;
        told.set(key(p), name);
        this.source.kill(p.pid, name);
      }
      await new Promise((resolve) => setTimeout(resolve, STEP_MS));
    }
  }

  private async find(
    candidate: (p: Proc) => boolean,
    suspect: (p: Proc) => boolean,
  ): Promise<{ ours: Proc[]; unsure: Proc[] } | null> {
    const all = await this.source.list();
    if (!all) return null;
    const roots = this.roots();
    const there = new Set(all.map((p) => p.pid));
    const hanging = new Set(below(all, roots));
    const fresh = all.filter((p) => p.pid !== process.pid && !roots.has(p.pid) && candidate(p));
    // Its parent ended and somebody else adopted it.
    const loose = fresh.filter(
      (p) => !hanging.has(p) && (!this.source.adoptedByInit || p.ppid <= 1 || !there.has(p.ppid)),
    );
    const seen = await this.source.look(loose.map((p) => p.pid));
    const mark = `${CLI_MARK}=${this.mark}`;
    const seeds = loose.filter(
      (p) => this.held.has(key(p)) || (seen.get(p.pid)?.env ?? "").split(/\s/u).includes(mark),
    );
    for (const p of seeds) this.groups.add(p.pgid);
    for (const p of fresh) if (hanging.has(p)) this.groups.add(p.pgid);
    // Whoever shares a process group with one of the CLI's was started by the same command. The CLI and this daemon
    // may share one with programs that are nobody's business.
    const shared = new Set(all.filter((p) => roots.has(p.pid) || p.pid === process.pid).map((p) => p.pgid));
    const mates = loose.filter((p) => this.groups.has(p.pgid) && !shared.has(p.pgid));
    const own = new Set([...seeds, ...mates].map((p) => p.pid));
    for (const p of below(all, own)) own.add(p.pid);
    const ours = fresh.filter((p) => hanging.has(p) || own.has(p.pid));
    const unsure = loose.filter(
      (p) =>
        !own.has(p.pid) &&
        suspect(p) &&
        seen.get(p.pid)?.env === null &&
        inside(seen.get(p.pid)?.cwd ?? null, this.folder),
    );
    return { ours, unsure };
  }
}

/** The processes below `roots`, however deep, without the roots themselves. */
export function below(all: Proc[], roots: Set<number>): Proc[] {
  const children = new Map<number, Proc[]>();
  for (const p of all) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const found: Proc[] = [];
  const seen = new Set(roots);
  const next = [...roots];
  for (let pid = next.pop(); pid !== undefined; pid = next.pop())
    for (const p of children.get(pid) ?? []) {
      if (seen.has(p.pid)) continue;
      seen.add(p.pid);
      found.push(p);
      next.push(p.pid);
    }
  return found;
}
