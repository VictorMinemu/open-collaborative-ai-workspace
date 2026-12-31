import { execFile } from "node:child_process";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { uptime } from "node:os";
import { sep, win32 } from "node:path";

/**
 * Which processes a turn started (ADR-0207). Stop ends a turn only once nothing of that turn runs, and leaves alone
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
  /** The program's own name, where the system shows it for every process. */
  name?: string;
}

/** What a process shows of itself. `env`: null when the system does not show it. */
export interface Look {
  env: string | null;
  cwd: string | null;
  /** macOS: the system says that it is an application, and that it started it. */
  application?: boolean;
}
/**
 * An application that an agent opened belongs to the person: `open` hands over the whole environment, marks included,
 * but it is the system that runs it. A browser with the person's work in it is never ended for its environment.
 */
export const openedApp = (p: Proc, look: Look | undefined) =>
  look?.application === true && p.ppid <= 1 && p.pgid === p.pid;

/** The mark that every process below a CLI inherits. Its value names one process of the CLI. */
export const CLI_MARK = "OCW_CLI_RUN";

export interface ProcessSource {
  /** Every process of this user; null where the system cannot be asked. */
  list(): Promise<Proc[] | null>;
  look(pids: number[]): Promise<Map<number, Look>>;
  /** When a process of `list` started, in milliseconds; null where that cannot be told. */
  startedAt(p: Proc): number | null;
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
        // The start of a process is written in local time, and has to read the same after the computer changes zone.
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

const launchedAs = (env: string | null | undefined, bundle: string) =>
  ` ${env ?? ""}`.includes(` XPC_SERVICE_NAME=application.${bundle}`);
/**
 * The applications of this Mac, by pid. A process cannot enter this list by what its environment or its path says: the
 * environment of an application goes on to all that hangs from it, agents included.
 */
async function applications(): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  let bundle = "";
  for (const line of ((await run("/usr/bin/lsappinfo", ["list"])) ?? "").split("\n")) {
    if (/^\s*\d+\) /u.test(line)) bundle = "";
    bundle = /^\s+bundleID="([^"]+)"/u.exec(line)?.[1] ?? bundle;
    const pid = /^\s+pid = (\d+) /u.exec(line)?.[1];
    if (pid && bundle) found.set(Number(pid), bundle);
  }
  return found;
}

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
    const seen = new Map<number, Look>();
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
    if ([...seen.values()].some(({ env }) => launchedAs(env, ""))) {
      const known = await applications();
      for (const [id, look] of seen) {
        const bundle = known.get(id);
        look.application = bundle !== undefined && launchedAs(look.env, `${bundle}.`);
      }
    }
    return seen;
  },
  startedAt: (p) => Date.parse(`${p.started} UTC`) || null,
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
            const name = line.slice(line.indexOf("(") + 1, line.lastIndexOf(")"));
            return { pid: Number(n), ppid: Number(f[1]), pgid: Number(f[2]), started: String(f[19]), name };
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
  // In hundredths of a second since the system started, whatever the kernel counts in.
  startedAt: (p) => Date.now() - uptime() * 1000 + Number(p.started) * 10,
  kill: signal,
};

/** Windows: every Stop ends the whole CLI, as one tree. */
const windows: ProcessSource = {
  adoptedByInit: false,
  list: async () => null,
  look: async () => new Map(),
  startedAt: () => null,
  kill: signal,
  async endTree(pid) {
    const root = process.env.SystemRoot ?? "C:\\Windows";
    await run(win32.join(root, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"]);
  },
};

export const systemProcesses: ProcessSource =
  process.platform === "darwin" ? mac : process.platform === "linux" ? linux : windows;

/** What a note keeps of a CLI (ADR-0209): numbers and starts of processes, and nothing that they say or work on. */
export interface TurnRecord {
  /** The CLI's own process; null = it was not seen yet. */
  cli: string | null;
  /** What ran when the message of the running turn was sent; null = no turn runs. */
  before: string[] | null;
  /** What the running turn has started and still runs. */
  started: string[];
}

const key = (p: Proc) => `${p.pid}@${p.started}`;
const inside = (cwd: string | null, folder: string | null) =>
  cwd !== null &&
  (folder === null || cwd === folder || cwd.startsWith(folder.endsWith(sep) ? folder : folder + sep));

export class TurnProcesses {
  /** What ran on this computer when the turn's message was sent; null = it could not be read. */
  private before: Set<string> | null = null;
  /** The same for the first turn of this CLI. */
  private first: Set<string> | null = null;
  /** Whether `before` was read right before the message was sent. */
  private exact = false;
  /** No turn runs. */
  private idle = true;
  /** Seen below the CLI while it ran, so that they are found again once nothing holds them. */
  private readonly held = new Set<string>();
  /** The process groups of what was seen to be the CLI's. */
  private readonly groups = new Set<number>();
  private rootKey: string | null = null;
  /** What could not be told from the person's own programs when the last search ended. */
  private doubts: { key: string; cwd: string }[] = [];

  constructor(
    /** The value of `CLI_MARK` in the CLI's environment. */
    private readonly mark: string,
    /** The session's folder, as the system writes it; null = not known, so any folder may be it. */
    private readonly folder: string | null,
    /** The process this daemon started for the CLI, once it has. */
    private readonly root: () => number | undefined,
    private readonly source: ProcessSource = systemProcesses,
    private readonly times = { term: TERM_MS, kill: KILL_MS },
  ) {}

  /**
   * The same CLI after the daemon that started it died (ADR-0209). `sure`: the numbers of the note belong to this start
   * of the computer. Otherwise only the mark tells what is the CLI's.
   */
  static restore(
    mark: string,
    record: TurnRecord,
    sure: boolean,
    source: ProcessSource = systemProcesses,
    times?: { term: number; kill: number },
  ): TurnProcesses {
    const of = new TurnProcesses(mark, null, () => undefined, source, times);
    of.before = new Set(record.before ?? []);
    of.first = of.before;
    of.idle = record.before === null;
    if (sure) {
      of.rootKey = record.cli;
      for (const id of record.started) of.held.add(id);
    } else if (record.cli) of.before.delete(record.cli);
    return of;
  }

  /** Before the turn's message is sent. */
  async begin(): Promise<void> {
    this.exact = false;
    this.before = null;
    this.idle = false;
    const now = await this.source.list();
    if (!now) return;
    this.before = new Set(now.map(key));
    this.exact = true;
    this.first ??= this.before;
    this.see(now);
  }

  /** The CLI began a turn by itself: nobody read what ran before it. What runs now is close enough for a note. */
  async forget(): Promise<void> {
    this.exact = false;
    this.before = null;
    this.idle = false;
    const now = await this.source.list();
    if (!now || this.before) return;
    this.before = new Set(now.map(key));
    this.see(now);
  }

  /** The turn ended: what it left in the background is an earlier turn's from now on. */
  over(): void {
    this.idle = true;
  }

  /** Writes down what hangs from the CLI in `all`, which is every process that runs now. */
  see(all: Proc[]): void {
    const now = new Set(all.map(key));
    for (const id of this.held) if (!now.has(id)) this.held.delete(id);
    const own = this.roots(all);
    for (const p of all) if (this.held.has(key(p)) && !this.before?.has(key(p))) own.add(p.pid);
    for (const p of below(all, own)) this.held.add(key(p));
  }

  /** A repository's CLI, where all of it ends together: what ran before its first turn is what is not its own. */
  recordAll(): TurnRecord {
    return { cli: this.rootKey, before: this.first && [...this.first], started: [...this.held] };
  }

  record(): TurnRecord {
    const before = this.idle ? null : this.before;
    return {
      cli: this.rootKey,
      before: before && [...before],
      started: before ? [...this.held].filter((id) => !before.has(id)) : [],
    };
  }

  /** Ends what the turn started and proves it. Everything older, the CLI included, stays. */
  async end(): Promise<TurnEnd> {
    const { before } = this;
    if (!before || !this.exact) return "unknown";
    const fresh = (p: Proc) => !before.has(key(p));
    return this.endAll(fresh, fresh, false);
  }

  /** The CLI is gone, or nobody listens to it any more: ends it with what its running turn started. */
  async endCut(): Promise<TurnEnd> {
    const { before, idle } = this;
    if (!idle && !before) return "unknown";
    const fresh = (p: Proc) => !idle && !before?.has(key(p));
    return this.endAll(fresh, fresh, false, true);
  }

  /** Of what the last search could not tell, what still runs in `folder`. */
  async doubtsIn(folder: string): Promise<boolean> {
    const near = this.doubts.filter((d) => inside(d.cwd, folder));
    if (near.length === 0) return false;
    const now = new Set((await this.source.list())?.map(key));
    return near.some((d) => now.has(d.key));
  }

  /** What hangs from the CLI now. Called right before the CLI itself is ended. */
  async hold(): Promise<void> {
    const now = await this.source.list();
    if (!now) return;
    for (const p of below(now, this.roots(now))) {
      this.held.add(key(p));
      this.groups.add(p.pgid);
    }
  }

  /**
   * All of a repository's CLI, whose daemon died. Its supervisor is never told to end: it does so by itself once nothing
   * runs below it, and only then the folder is free. That is what this waits for.
   */
  async endSupervised(): Promise<TurnEnd> {
    const start = Date.now();
    let end = await this.endEverything();
    while (end !== "alive" && this.roots((await this.source.list()) ?? []).size > 0) {
      if (Date.now() - start > this.times.term + this.times.kill) return "unknown";
      await new Promise((resolve) => setTimeout(resolve, STEP_MS));
      end = await this.endEverything();
    }
    return end;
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

  private roots(all: Proc[]): Set<number> {
    if (!this.rootKey) {
      const pid = this.root();
      const cli = pid && all.find((p) => p.pid === pid);
      if (cli) this.rootKey = key(cli);
    }
    return new Set(all.filter((p) => key(p) === this.rootKey).map((p) => p.pid));
  }

  private async endAll(
    candidate: (p: Proc) => boolean,
    suspect: (p: Proc) => boolean,
    known: boolean,
    withCli = false,
  ): Promise<TurnEnd> {
    const start = Date.now();
    const told = new Map<string, NodeJS.Signals>();
    for (;;) {
      const found = await this.find(candidate, suspect);
      if (!found) return "unknown";
      const { ours, unsure } = found;
      if (withCli) ours.push(...found.cli);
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
  ): Promise<{ cli: Proc[]; ours: Proc[]; unsure: Proc[] } | null> {
    const all = await this.source.list();
    if (!all) return null;
    const roots = this.roots(all);
    const there = new Set(all.map((p) => p.pid));
    const hanging = new Set(below(all, roots));
    // An agent may have started this very daemon from its terminal. What the daemon runs is then not the agent's.
    const inherited = [...hanging].some((p) => p.pid === process.pid);
    const mine = new Set(below(all, new Set([process.pid])).filter((p) => inherited || !hanging.has(p)));
    const fresh = all.filter(
      (p) => p.pid !== process.pid && !mine.has(p) && !roots.has(p.pid) && candidate(p),
    );
    // Its parent ended and somebody else adopted it.
    const adopted = fresh.filter(
      (p) => !hanging.has(p) && (!this.source.adoptedByInit || p.ppid <= 1 || !there.has(p.ppid)),
    );
    const older = this.source.adoptedByInit ? [] : above(all, adopted).filter((p) => !candidate(p));
    const seen = await this.source.look([...adopted, ...older].map((p) => p.pid));
    const mark = `${CLI_MARK}=${this.mark}`;
    const marked = (p: Proc) =>
      (seen.get(p.pid)?.env ?? "").split(/\s/u).includes(mark) && !openedApp(p, seen.get(p.pid));
    // What a server of an earlier turn starts is the server's.
    const theirs = new Set(
      below(all, new Set(older.filter((p) => !roots.has(p.pid) && marked(p)).map((p) => p.pid))),
    );
    const loose = adopted.filter((p) => !theirs.has(p));
    const seeds = loose.filter((p) => this.held.has(key(p)) || marked(p));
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
    this.doubts = unsure.map((p) => ({ key: key(p), cwd: String(seen.get(p.pid)?.cwd) }));
    return { cli: all.filter((p) => roots.has(p.pid)), ours, unsure };
  }
}

/** Everything that `some` hang from, however far up. */
function above(all: Proc[], some: Proc[]): Proc[] {
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const found = new Set<Proc>();
  for (const p of some)
    for (let up = byPid.get(p.ppid); up && !found.has(up); up = byPid.get(up.ppid)) found.add(up);
  return [...found];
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
