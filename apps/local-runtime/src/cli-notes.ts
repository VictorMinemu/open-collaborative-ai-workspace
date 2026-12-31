import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type Boot, currentBoot } from "./boot-session.js";
import type { Logger } from "./logger.js";
import { below, CLI_MARK, key, type Proc, type ProcessSource, systemProcesses } from "./turn-processes.js";

/**
 * The CLIs that outlive their daemon (ADR-0205). In a folder without Git no supervisor ends a CLI whose daemon died: it
 * goes on alone, and the session starts again by itself beside it. One note for each CLI says which process it is, so
 * the next daemon ends it, with what hangs from it, before it takes any session.
 */

const FOLDER = "runs";
const Note = z.strictObject({
  session: z.string().min(1).max(200),
  /** This start of the computer: a process number means nothing in another one. Null = the system did not say. */
  boot: z.string().max(200).nullable(),
  /** Its number and its start. The mark in its environment is the file's name. */
  cli: z.string().max(80),
});
type Note = z.infer<typeof Note>;

/** `none`: nothing of it ran. `ended`: it ran, and now nothing does. `alive`: something would not end. */
type Outcome = "none" | "ended" | "alive";
interface Leftover {
  mark: string;
  note: Note;
  outcome: Promise<Outcome>;
}

/** `start`: how long all the notes together may keep the daemon from starting. */
const TIMES = { start: 3_000, term: 5_000, kill: 5_000, step: 100 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

export class CliNotes {
  private readonly dir: string;
  private readonly times: typeof TIMES;
  private readonly source: ProcessSource;
  private readonly boot: () => Boot;
  private readonly left = new Map<string, Leftover[]>();

  constructor(
    home: string,
    private readonly log: Logger,
    over: { times?: Partial<typeof TIMES>; source?: ProcessSource; boot?: () => Boot } = {},
  ) {
    this.dir = join(home, FOLDER);
    this.times = { ...TIMES, ...over.times };
    this.source = over.source ?? systemProcesses;
    this.boot = over.boot ?? currentBoot;
  }

  /** False: it is not written down, because the process could not be read or the disk took nothing. */
  async write(session: string, mark: string, pid: number): Promise<boolean> {
    try {
      const cli = (await this.source.list())?.find((p) => p.pid === pid);
      if (!cli) return false;
      const note: Note = { session, boot: this.boot().session, cli: key(cli) };
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.file(mark)}.tmp`;
      await writeFile(tmp, JSON.stringify(note), { mode: 0o600 });
      await rename(tmp, this.file(mark));
      return true;
    } catch (err) {
      this.warn("a CLI could not be written down", err);
      return false;
    }
  }

  /** The CLI has ended, and that is certain. */
  async drop(mark: string): Promise<void> {
    await rm(this.file(mark), { force: true }).catch((err) => this.warn("a CLI's note was not removed", err));
  }

  /**
   * Ends every CLI that an earlier daemon left. Only the holder of the installation's lease calls it, before it takes a
   * session. What takes longer than `start` goes on, and only its own session waits for it (`admit`).
   */
  async sweep(): Promise<void> {
    const names = await readdir(this.dir).catch(() => []);
    await Promise.race([Promise.all(names.map((name) => this.clean(name))), sleep(this.times.start)]);
  }

  /** Before a session starts a CLI: two of them never work for one session. */
  async admit(session: string): Promise<Outcome> {
    let answer: Outcome = "none";
    for (const one of this.left.get(session) ?? []) {
      if ((await one.outcome) === "alive") one.outcome = this.end(one.mark, one.note);
      const outcome = await one.outcome;
      if (outcome === "alive") return "alive";
      if (outcome === "ended") answer = "ended";
      await this.drop(one.mark);
    }
    this.left.delete(session);
    return answer;
  }

  private async clean(name: string): Promise<void> {
    const mark = name.replace(/\.json$/u, "");
    const note = await this.read(name);
    if (!note) {
      this.log.warn("an unreadable CLI note was removed");
      await rm(join(this.dir, name), { force: true }).catch(() => undefined);
      return;
    }
    const outcome = this.end(mark, note);
    this.left.set(note.session, [...(this.left.get(note.session) ?? []), { mark, note, outcome }]);
    const result = await outcome;
    if (result !== "none")
      this.log.info("a CLI outlived its daemon", { sessionId: note.session, outcome: result });
    if (result !== "alive") await this.drop(mark);
  }

  private async read(name: string): Promise<Note | null> {
    if (!name.endsWith(".json")) return null;
    try {
      return Note.parse(JSON.parse(await readFile(join(this.dir, name), "utf8")));
    } catch {
      return null;
    }
  }

  /** Only the process with this number and this start, in this start of the computer or with the mark, is the CLI. */
  private async isCli(p: Proc, mark: string, note: Note): Promise<boolean> {
    if (key(p) !== note.cli) return false;
    const now = this.boot().session;
    if (now !== null && note.boot !== null) return now === note.boot;
    const env = (await this.source.look([p.pid])).get(p.pid)?.env ?? "";
    return env.split(/\s/u).includes(`${CLI_MARK}=${mark}`);
  }

  private async end(mark: string, note: Note): Promise<Outcome> {
    try {
      const all = await this.source.list();
      // Nobody can be asked: the session waits and asks again.
      if (!all) return "alive";
      const cli = all.find((p) => key(p) === note.cli);
      if (!cli || !(await this.isCli(cli, mark, note))) return "none";
      // Frozen first: it neither starts anything else nor asks the model again while what hangs from it is read.
      this.source.kill(cli.pid, "SIGSTOP");
      const ours = new Set([key(cli), ...this.hanging((await this.source.list()) ?? all, [cli])]);
      this.source.kill(cli.pid, "SIGKILL");
      const start = Date.now();
      const told = new Map<string, NodeJS.Signals>();
      for (;;) {
        const now = await this.source.list();
        const there = now?.filter((p) => ours.has(key(p)));
        if (there?.length === 0) return "ended";
        const passed = Date.now() - start;
        if (passed > this.times.term + this.times.kill) return "alive";
        for (const id of this.hanging(now ?? [], there ?? [])) ours.add(id);
        for (const p of there ?? []) {
          const name = p.pid === cli.pid || passed > this.times.term ? "SIGKILL" : "SIGTERM";
          if (told.get(key(p)) === name) continue;
          told.set(key(p), name);
          this.source.kill(p.pid, name);
        }
        await sleep(this.times.step);
      }
    } catch (err) {
      this.warn("a CLI that outlived its daemon could not be ended", err);
      return "alive";
    }
  }

  /** An agent may have started this very daemon from its terminal: neither it nor what it starts is the agent's. */
  private hanging(all: Proc[], roots: Proc[]): string[] {
    const others = all.filter((p) => p.pid !== process.pid);
    return below(others, new Set(roots.map((p) => p.pid))).map(key);
  }

  private file(mark: string): string {
    return join(this.dir, `${mark}.json`);
  }

  private warn(what: string, err: unknown): void {
    this.log.warn(what, { code: (err as NodeJS.ErrnoException).code ?? "error" });
  }
}
