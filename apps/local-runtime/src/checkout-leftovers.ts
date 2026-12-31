import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { type Boot, currentBoot, fromEarlierBoot } from "./boot-session.js";
import {
  below,
  CLI_MARK,
  type Look,
  openedApp,
  type Proc,
  type ProcessSource,
  systemProcesses,
} from "./turn-processes.js";

/**
 * Folder leases whose holder is gone (ADR-0210). The helper that keeps a lease gives it back when it ends; one that was
 * killed cannot, and its record then refuses the folder to everybody. The kernel says that nobody holds the record any
 * more. That alone does not free the folder: the agent below that helper may still write. So every process of this user
 * is looked at, and the record goes only once nothing of it can be alive.
 */

/** What every process below a repository's supervisor inherits: the generation of its lease. */
export const LEASE_MARK = "OCW_CHECKOUT_LEASE";

/**
 * A generation whose agent carries that mark. It is a UUID with version 8, where runtimes from before the mark wrote a 4:
 * the record itself then says that an agent without the mark is another one's.
 */
export function newGeneration(): string {
  const id = randomUUID().replaceAll("-", "");
  return `${id.slice(0, 12)}8${id.slice(13)}`;
}
const carriesMark = (nonce: string) => nonce[12] === "8";

export interface Leftover {
  nonce: string;
  /** When the record was made, in milliseconds. */
  madeAt: number;
  /** The physical identity of the folder; null = the record cannot be read. */
  root: string | null;
}

/** The two verbs of the native helper. */
export interface LeaseRecords {
  /** Every record that nobody holds. */
  list(): Promise<Leftover[]>;
  /** Removes those that nobody holds still. */
  discard(nonces: string[]): Promise<void>;
}

/** One line of the helper: generation, seconds, `volume:file`. */
export function parseLeftovers(text: string): Leftover[] {
  return text.split("\n").flatMap((line) => {
    const m = /^([0-9a-f]{32}) (\d{1,15}) (\d+:\d+)$/u.exec(line);
    return m ? [{ nonce: m[1]!, madeAt: Number(m[2]) * 1000, root: m[3] === "0:0" ? null : m[3]! }] : [];
  });
}

/** Dates of processes come in whole seconds, or from the clock of now, which may have been set right since. */
const CLOCK_MS = 10_000;
/** `settle`: a process that is just ending shows nothing of itself, so one doubt is not the answer yet. */
const TIMES = { term: 5_000, kill: 5_000, step: 100, settle: 1_500 };

/** The physical identity of a folder and of everything above it. */
function chains() {
  const known = new Map<string, Promise<string[]>>();
  const of = (path: string): Promise<string[]> => {
    let chain = known.get(path);
    if (!chain) {
      chain = (async () => {
        const entry = await stat(path, { bigint: true }).catch(() => null);
        const up = dirname(path);
        return [...(entry ? [`${entry.dev}:${entry.ino}`] : []), ...(up === path ? [] : await of(up))];
      })();
      known.set(path, chain);
    }
    return chain;
  };
  return of;
}

/** What Codex puts into the commands it runs. A person may well set `CODEX_HOME` for themselves. */
const CODEX = "CODEX_(?:THREAD_ID|CI|SANDBOX[A-Z_]*)";
/** Our mark (since 0.8.4), and what the CLIs have of their own: in all that they run, or in themselves. */
const AGENT = new RegExp(`^(?:(?:${CLI_MARK}|CLAUDECODE|${CODEX})=|CLAUDE_CODE_ENTRYPOINT=sdk-)`, "u");
const OF_CODEX = new RegExp(`^${CODEX}=`, "u");
/** Codex can be set to give its commands almost nothing of its own environment, so they may have lost the mark. */
const mayHaveLostMark = (names: string[]) =>
  names.some((w) => OF_CODEX.test(w)) &&
  !names.some((w) => w.startsWith(`${CLI_MARK}=`) || w.startsWith("CLAUDECODE="));
const words = (env: string | null) => (env ?? "").split(/\s/u);
/** The folders that a shell wrote in its environment. A value may hold spaces: it ends where the next name starts. */
const visited = (env: string | null) =>
  [...(env ?? "").matchAll(/(?:^|\s)(?:OLD)?PWD=(.*?)(?=\s[A-Za-z_][A-Za-z0-9_]*=|$)/gsu)]
    .map((m) => m[1]!.trim())
    .filter((path) => isAbsolute(path));

const ownOf = (all: Proc[]) =>
  new Set([process.pid, ...below(all, new Set([process.pid])).map((p) => p.pid)]);
const idOf = (p: Proc) => `${p.pid}@${p.started}`;
/** How often what was born during a look is looked at too. A busy computer starts something at any moment. */
const ROUNDS = 4;

/**
 * Everything that runs and what it shows. What ends while it is looked at shows nothing, and it may have left a child: so
 * whatever has appeared meanwhile is looked at too, before the one that is gone stops counting.
 */
async function lookAtAll(source: ProcessSource) {
  let all = await source.list();
  if (!all) return null;
  let own = ownOf(all);
  const seen = await source.look([process.pid, ...all.map((p) => p.pid).filter((pid) => !own.has(pid))]);
  // A system that cannot even show this process says nothing about the others.
  if (!seen.get(process.pid)?.cwd) return null;
  const blank = (p: Proc) => !own.has(p.pid) && !seen.get(p.pid)?.env && !seen.get(p.pid)?.cwd;
  for (let round = 1; all.some(blank); round++) {
    const now = await source.list();
    if (!now) return null;
    const known = new Set(all.map(idOf));
    const there = new Set(now.map(idOf));
    if (all.every((p) => !blank(p) || there.has(idOf(p)))) break;
    if (round === ROUNDS) {
      all = all.filter((p) => !blank(p) || there.has(idOf(p)));
      break;
    }
    own = ownOf(now);
    const born = now.filter((p) => !known.has(idOf(p)) && !own.has(p.pid)).map((p) => p.pid);
    for (const pid of born) seen.delete(pid);
    for (const [pid, look] of await source.look(born)) seen.set(pid, look);
    all = now;
  }
  return { all, seen };
}

/**
 * What of `records` may still be at work. `ours`: certainly that lease's. `doubt`: it cannot be told. `old`: a record of
 * an earlier start of the computer, of which only a mark could say that it is not.
 */
async function remains(records: Leftover[], old: (r: Leftover) => boolean, source: ProcessSource) {
  const looked = await lookAtAll(source);
  if (!looked) return null;
  const { all, seen } = looked;
  // This daemon and what it runs answer for themselves, and are never ended here.
  const own = ownOf(all);
  // An agent may have started this very daemon from its terminal: then it is still at work.
  const above = new Set<number>();
  const byPid = new Map(all.map((p) => [p.pid, p]));
  for (let up = byPid.get(process.pid); up && up.ppid > 1 && !above.has(up.ppid); up = byPid.get(up.ppid))
    above.add(up.ppid);
  const strangers = all.filter((p) => !own.has(p.pid));
  const of = (p: Proc): Look => seen.get(p.pid) ?? { env: null, cwd: null };
  const apps = new Set(strangers.filter((p) => openedApp(p, of(p))).map((p) => p.pid));
  for (const p of below(all, apps)) apps.add(p.pid);
  const others = strangers.filter((p) => !apps.has(p.pid));
  const agent = (env: string) => words(env).some((w) => AGENT.test(w));
  /** Who runs it is there: somebody's own agent, in their terminal or in another app. Only macOS says it for sure. */
  const held = (p: Proc) => {
    if (!source.adoptedByInit) return false;
    let top = p;
    for (let up = byPid.get(p.ppid), n = 0; up && n < 64; up = byPid.get(up.ppid), n++) {
      const { env } = of(up);
      if (env !== null && !agent(env)) break;
      top = up;
    }
    return top.ppid > 1;
  };
  /** Nobody holds it. On Linux the session manager may have taken it, which has a helper of its own. */
  const orphan = (p: Proc) =>
    p.ppid <= 1 || (!source.adoptedByInit && byPid.get(p.ppid)?.name === "systemd" && p.name !== "(sd-pam)");
  /** It started before the lease was made. */
  const before = (p: Proc, madeAt: number) => {
    const at = source.startedAt(p);
    return at !== null && at + CLOCK_MS < madeAt;
  };
  const chain = chains();
  const inside = async (path: string | null, root: string) =>
    path !== null && (await chain(path)).includes(root);

  const found = new Map<string, { ours: Proc[]; doubt: boolean }>();
  for (const record of records) {
    const { nonce, madeAt, root } = record;
    const marked = others.filter((p) => words(of(p).env).includes(`${LEASE_MARK}=${nonce}`));
    let doubt = marked.some((p) => above.has(p.pid));
    const seeds = marked.filter((p) => !above.has(p.pid));
    const tree = new Set(below(all, new Set(seeds.map((p) => p.pid))));
    const ours = others.filter((p) => !above.has(p.pid) && (seeds.includes(p) || tree.has(p)));
    for (const p of others) {
      if (doubt || old(record)) break;
      const { env, cwd } = of(p);
      if (env) {
        // The agent of a runtime from before this mark, or of a folder without Git. What an agent never started is the
        // person's: their own servers and terminals keep no folder from anybody.
        const names = words(env);
        if (!names.some((w) => AGENT.test(w)) || names.some((w) => w.startsWith(`${LEASE_MARK}=`))) continue;
        // The person's own Claude Code may work in the same folder, and leave a server there for days.
        if ((carriesMark(nonce) && !mayHaveLostMark(names)) || before(p, madeAt) || held(p)) continue;
        if (root === null || cwd === null) doubt = true;
        for (const path of [cwd, ...visited(env)]) doubt ||= root !== null && (await inside(path, root));
      } else if (root !== null && orphan(p) && !before(p, madeAt))
        // macOS hides the environment of its own programs, and Linux what keeps secrets: one that nobody holds and
        // works there may be the agent's.
        doubt = cwd === null || (await inside(cwd, root));
    }
    found.set(nonce, { ours, doubt });
  }
  return found;
}

/**
 * Removes every record that is proven dead, and first ends what is certainly left of its agent: the supervisor above it
 * is gone, so nobody can stop it or read it any more, and a session that closes ends all of it too (ADR-0207).
 */
export async function clearLeftovers(
  records: LeaseRecords,
  source: ProcessSource = systemProcesses,
  boot: () => Boot = currentBoot,
  times = TIMES,
): Promise<{ cleared: string[]; kept: string[] }> {
  const found = await records.list();
  if (found.length === 0) return { cleared: [], kept: [] };
  const now = boot();
  const old = (r: Leftover) => fromEarlierBoot({ startedAt: new Date(r.madeAt).toISOString() }, now);
  const dead: Leftover[] = [];
  let open = found;
  const start = Date.now();
  const told = new Map<string, NodeJS.Signals>();
  while (open.length > 0) {
    const left = await remains(open, old, source);
    if (!left) {
      dead.push(...open.filter(old));
      break;
    }
    const passed = Date.now() - start;
    const name = passed > times.term ? "SIGKILL" : "SIGTERM";
    const next: Leftover[] = [];
    for (const record of open) {
      const { ours, doubt } = left.get(record.nonce)!;
      if (ours.length === 0) {
        if (!doubt) dead.push(record);
        else if (passed < times.settle) next.push(record);
        continue;
      }
      next.push(record);
      for (const p of ours) {
        const id = `${p.pid}@${p.started}`;
        if (told.get(id) === name) continue;
        told.set(id, name);
        source.kill(p.pid, name);
      }
    }
    open = next;
    if (passed > times.term + times.kill) break;
    if (open.length > 0) await new Promise((resolve) => setTimeout(resolve, times.step));
  }
  // Another daemon of this user may be clearing the same ones: what is dead is dead for both.
  const cleared = dead.map((r) => r.nonce);
  if (cleared.length > 0) await records.discard(cleared);
  return { cleared, kept: found.map((r) => r.nonce).filter((n) => !cleared.includes(n)) };
}
