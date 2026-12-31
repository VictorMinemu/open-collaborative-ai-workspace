import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type Boot, currentBoot } from "./boot-session.js";
import type { Logger } from "./logger.js";
import { type ProcessSource, systemProcesses, type TurnEnd, TurnProcesses } from "./turn-processes.js";

/**
 * What outlives this daemon about the CLIs it started (ADR-0209). A CLI whose daemon died may go on by itself, and a
 * command whose CLI died stays. In a repository its supervisor then keeps the folder from everybody (ADR-0210). One note per CLI says which processes are its own,
 * so the next daemon ends them before it lets their session start again. A note holds numbers and starts of processes,
 * never a path, a text or an environment.
 */

const FOLDER = "runs";
const MAX_BYTES = 1 << 20;
const Id = z.string().max(80);
const Note = z.object({
  session: z.string().min(1).max(200),
  /** This start of the computer: the numbers mean nothing in another one. Null = the system did not say. */
  boot: z.string().nullable(),
  cli: Id.nullable(),
  before: z.array(Id).nullable(),
  started: z.array(Id),
  /** `cli` is a repository's supervisor: it gives the folder back once nothing below it runs, so all of it ends. */
  supervised: z.boolean().optional(),
});
type Note = z.infer<typeof Note>;

export interface NoteTimes {
  /** Between two looks at the processes while a turn runs. */
  look: number;
  /** After a command was announced: its process is there by then. */
  soon: number;
  /** How long one note, and all of them, may keep the daemon from starting. */
  start: number;
  term: number;
  kill: number;
}
const TIMES: NoteTimes = { look: 2_000, soon: 250, start: 3_000, term: 5_000, kill: 5_000 };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** What is left of an earlier process of a session. */
interface Leftover {
  mark: string;
  processes: TurnProcesses;
  end: Promise<TurnEnd>;
  again: () => Promise<TurnEnd>;
}

export interface CliNote {
  begin(): Promise<void>;
  look(): void;
  over(): void;
  /** Something that is certainly of this CLI does not end: its session does not start again meanwhile. */
  stuck(): void;
  drop(): Promise<void>;
}

export class CliNotes {
  private readonly dir: string;
  private readonly times: NoteTimes;
  private readonly source: ProcessSource;
  private readonly boot: () => Boot;
  /** The CLIs with a running turn, looked at together: one reading of the processes for all of them. */
  private readonly working = new Map<string, (all: Awaited<ReturnType<ProcessSource["list"]>>) => void>();
  private timer: NodeJS.Timeout | null = null;
  private due = 0;
  private readonly left = new Map<string, Leftover[]>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(
    home: string,
    private readonly log: Logger,
    over: { times?: Partial<NoteTimes>; source?: ProcessSource; boot?: () => Boot } = {},
  ) {
    this.dir = join(home, FOLDER);
    this.times = { ...TIMES, ...over.times };
    this.source = over.source ?? systemProcesses;
    this.boot = over.boot ?? currentBoot;
  }

  // ------------------------------------------------------------------------------------------- while a CLI runs

  open(session: string, mark: string, processes: TurnProcesses, supervised = false): CliNote {
    let written = "";
    let dropped = false;
    const write = () => {
      const text = JSON.stringify({
        session,
        boot: this.boot().session,
        ...(supervised ? { ...processes.recordAll(), supervised } : processes.record()),
      } satisfies Note);
      if (dropped || text === written) return this.writes.get(mark) ?? Promise.resolve();
      written = text;
      return this.after(mark, async () => {
        if (dropped) return;
        try {
          await this.save(mark, text);
        } catch (err) {
          // The next look writes it again.
          written = "";
          throw err;
        }
      });
    };
    return {
      begin: async () => {
        if (dropped) return;
        this.working.set(mark, (all) => {
          if (!all) return;
          processes.see(all);
          void write();
        });
        this.schedule(this.times.look);
        await write();
      },
      look: () => this.schedule(this.times.soon),
      over: () => {
        this.working.delete(mark);
        void write();
      },
      stuck: () => {
        // A supervisor lets no other CLI start beside it.
        if (!supervised)
          this.keep(session, mark, processes, () => processes.endCut(), Promise.resolve("alive"));
      },
      drop: () => {
        dropped = true;
        this.working.delete(mark);
        this.forget(session, mark);
        return this.after(mark, () => rm(this.file(mark), { force: true }));
      },
    };
  }

  private schedule(ms: number): void {
    const at = Date.now() + ms;
    if (this.working.size === 0 || (this.timer && this.due <= at)) return;
    if (this.timer) clearTimeout(this.timer);
    this.due = at;
    this.timer = setTimeout(() => void this.round(), ms);
    this.timer.unref();
  }

  private async round(): Promise<void> {
    const all = await this.source.list().catch(() => null);
    this.timer = null;
    for (const see of this.working.values()) see(all);
    this.schedule(this.times.look);
  }

  /** Every write has reached the disk. */
  async settled(): Promise<void> {
    await Promise.all(this.writes.values());
  }

  /** One after the other for each note, so that none comes back after it was dropped. A turn never waits for a full disk. */
  private after(mark: string, work: () => Promise<void>): Promise<void> {
    const next = (this.writes.get(mark) ?? Promise.resolve()).then(work).catch((err: unknown) => {
      this.log.warn("a process note was not kept", { code: (err as NodeJS.ErrnoException).code ?? "error" });
    });
    this.writes.set(mark, next);
    void next.then(() => {
      if (this.writes.get(mark) === next) this.writes.delete(mark);
    });
    return next;
  }

  private file(mark: string): string {
    return join(this.dir, `${mark}.json`);
  }

  private async save(mark: string, text: string): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file(mark)}.tmp`;
    await writeFile(tmp, text, { mode: 0o600 });
    await rename(tmp, this.file(mark));
  }

  // ------------------------------------------------------------------------------------------- after a daemon died

  /**
   * Reads every note that an earlier daemon left and ends what they name. Nothing here keeps this daemon from starting:
   * what takes longer goes on, and only its own session waits for it (`admit`).
   */
  async sweep(): Promise<void> {
    const names = await readdir(this.dir).catch(() => []);
    const work = names.map((name) => this.clean(name));
    await Promise.race([Promise.all(work), sleep(this.times.start)]);
  }

  private async clean(name: string): Promise<void> {
    const mark = name.replace(/\.json$/u, "");
    const path = join(this.dir, name);
    try {
      const text = name.endsWith(".json") ? await readFile(path, "utf8") : "";
      const note = text.length > MAX_BYTES ? null : Note.safeParse(json(text)).data;
      const boot = this.boot().session;
      if (!note || (note.boot !== null && boot !== null && note.boot !== boot)) {
        if (!note) this.log.warn("an unreadable process note was removed");
        await rm(path, { force: true });
        return;
      }
      const processes = TurnProcesses.restore(
        mark,
        note,
        note.boot !== null && boot !== null,
        this.source,
        this.times,
      );
      const again = () => (note.supervised ? processes.endSupervised() : processes.endCut());
      const end = again();
      this.keep(note.session, mark, processes, again, end);
      const result = await end;
      this.log.info("ended what an earlier run left of a session", { sessionId: note.session, result });
      if (result !== "alive") await rm(path, { force: true });
    } catch (err) {
      this.log.warn("a process note could not be used", {
        code: (err as NodeJS.ErrnoException).code ?? "error",
      });
    }
  }

  private keep(
    session: string,
    mark: string,
    processes: TurnProcesses,
    again: () => Promise<TurnEnd>,
    end: Promise<TurnEnd>,
  ): void {
    const others = (this.left.get(session) ?? []).filter((l) => l.mark !== mark);
    this.left.set(session, [...others, { mark, processes, end, again }]);
  }

  private forget(session: string, mark: string): void {
    const others = (this.left.get(session) ?? []).filter((l) => l.mark !== mark);
    if (others.length > 0) this.left.set(session, others);
    else this.left.delete(session);
  }

  /** Resolves once what an earlier daemon left of this session was ended, or would not end. */
  async ended(session: string): Promise<void> {
    await Promise.all((this.left.get(session) ?? []).map((l) => l.end));
  }

  /**
   * Before a session starts a CLI: waits until its earlier one has ended. `alive`: it does not, and two CLIs never work
   * for one session. `unknown`: something in its folder may be of the earlier one, or the person's. Said once.
   */
  async admit(session: string, folder: string): Promise<TurnEnd> {
    let answer: TurnEnd = "gone";
    for (const { mark, processes, end, again } of this.left.get(session) ?? []) {
      const last = (await end) === "alive" ? await again() : await end;
      if (last === "alive") return "alive";
      if (await processes.doubtsIn(folder)) answer = "unknown";
      this.forget(session, mark);
      await rm(this.file(mark), { force: true }).catch(() => undefined);
    }
    return answer;
  }
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
