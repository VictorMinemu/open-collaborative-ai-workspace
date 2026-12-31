import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { CliNote, CliNotes } from "./cli-notes.js";
import {
  CLI_MARK,
  type ProcessSource,
  systemProcesses,
  type TurnEnd,
  TurnProcesses,
} from "./turn-processes.js";

/** What this file needs of a process that an adapter started. */
export interface CliProcess {
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): unknown;
  once(event: "exit", listener: () => void): unknown;
  readonly stdout?: { once(event: "end", listener: () => void): unknown } | null;
}

export interface StopTimes {
  /** How long a CLI may take to say that it stopped, before all of it is closed. */
  confirm: number;
  /** How often it is asked: a CLI that has not begun the turn yet forgets the question. */
  ask: number;
  /** From SIGTERM to SIGKILL, and from SIGKILL to calling it stuck. */
  term: number;
  kill: number;
  /** Between two looks at something that does not end. */
  again: number;
}

export const STOP_TIMES: StopTimes = { confirm: 10_000, ask: 2_000, term: 5_000, kill: 5_000, again: 2_000 };

/** The supervisor of a repository looks at its processes every few milliseconds. */
const SETTLE_MS = 300;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

const physical = (folder: string) => {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
};

/** One process of a CLI and everything that hangs from it (ADR-0207). */
export class CliRun {
  /** What every process below this CLI inherits. */
  readonly env: Readonly<Record<string, string>>;
  private readonly processes: TurnProcesses;
  private child: CliProcess | null = null;
  private readonly exit = Promise.withResolvers<void>();
  private exited = false;
  private turns = 0;
  /** A turn runs. */
  private open = false;
  private closing = false;
  private cut: Promise<TurnEnd> | null = null;
  /** It died in a repository, where its background work cannot outlive it. */
  lostBackground = false;
  private readonly note: CliNote | null;

  constructor(
    folder: string,
    /** The process is a repository's supervisor: it only ends once nothing that the CLI started runs. */
    private readonly supervised: boolean,
    private readonly times: StopTimes = STOP_TIMES,
    private readonly source: ProcessSource = systemProcesses,
    /** Where what survives this daemon is written down (ADR-0209). A supervisor needs no note. */
    notes?: { of: CliNotes; sessionId: string } | null,
  ) {
    const mark = randomUUID();
    this.env = { [CLI_MARK]: mark };
    this.processes = new TurnProcesses(mark, physical(folder), () => this.child?.pid, source, times);
    this.note = notes ? notes.of.open(notes.sessionId, mark, this.processes, !supervised) : null;
  }

  own<T extends CliProcess>(child: T): T {
    this.child = child;
    child.once("exit", () => {
      this.exited = true;
      this.exit.resolve();
      if (!this.closing) void this.endCut();
    });
    // A supervisor outlives its CLI for as long as anything that it started runs.
    child.stdout?.once("end", () => void this.ended());
    return child;
  }

  /** Whether an earlier turn of this process may have left something in the background. */
  get older(): boolean {
    return this.turns > 1;
  }

  /** Right before a turn's message is sent. */
  async begin(): Promise<void> {
    this.turns++;
    if (!this.child?.pid) return;
    await this.processes.begin();
    await this.note?.begin();
    this.open = true;
  }

  /** The CLI began a turn by itself: nobody read what ran before it. */
  beganByItself(): void {
    this.turns++;
    this.open = true;
    void this.processes.forget().then(() => (this.open ? this.note?.begin() : undefined));
  }

  /** The turn ended by itself. */
  over(): void {
    if (!this.open) return;
    this.open = false;
    this.processes.over();
    this.note?.over();
  }

  /** The running turn may have just started something. */
  look(): void {
    if (this.open) this.note?.look();
  }

  /**
   * The CLI ended, or stopped listening, and nobody asked it to: ends what its running turn had started, and leaves what
   * earlier turns did. Resolves once that is over.
   */
  async ended(): Promise<TurnEnd> {
    if (this.cut) return this.cut;
    if (!this.child?.pid || !this.open || this.closing) return "gone";
    await Promise.race([this.exit.promise, sleep(SETTLE_MS)]);
    if (this.cut) return this.cut;
    if (this.closing) return "gone";
    return this.supervised && !this.exited ? this.endSupervised() : this.endCut();
  }

  /** Its supervisor holds the folder until nothing of the CLI runs, whichever turn started it. */
  private endSupervised(): Promise<TurnEnd> {
    this.cut ??= (async () => {
      const stuck = Promise.withResolvers<void>();
      const closed = this.close({ force: true, stuck: stuck.resolve }).then(() => {
        this.lostBackground = this.older;
      });
      await Promise.race([closed, stuck.promise]);
      this.open = false;
      return "gone" as const;
    })();
    return this.cut;
  }

  private endCut(): Promise<TurnEnd> {
    this.cut ??= (async () => {
      const end = this.open && !this.supervised ? await this.processes.endCut() : "gone";
      this.open = false;
      if (end === "alive") this.note?.stuck();
      else await this.note?.drop();
      return end;
    })();
    return this.cut;
  }

  /**
   * After the CLI said that it stopped the turn: ends what the turn started. False: that is not certain, so all of it
   * has to be closed. That is also the answer in the first turn of a process: its MCP servers started with the turn, and
   * no earlier turn can lose anything.
   */
  async endTurn(): Promise<boolean> {
    if (!this.child?.pid) return true;
    return this.older && (await this.processes.end()) === "gone";
  }

  /**
   * Ends the CLI and everything below it, and resolves once nothing is left. `held`: what hangs from it is written
   * down, so it may end now. `stuck`: something would not end, or cannot be told from the person's own programs.
   * It goes on looking.
   */
  async close(on: { held?: () => void; stuck?: () => void; force?: boolean } = {}): Promise<void> {
    const { child } = this;
    this.closing = true;
    if (child?.pid) await this.processes.hold();
    on.held?.();
    if (!child) return;
    if (!child.pid) {
      // It never started, or it runs where no process of this computer can be seen.
      child.kill("SIGKILL");
      return;
    }
    const start = Date.now();
    if (this.source.endTree) {
      // Windows: the tree is ended as one, while its root still lives, and that end is all there is to see.
      await this.source.endTree(child.pid);
      child.kill("SIGKILL");
      await this.exit.promise;
      await this.note?.drop();
      return;
    }
    child.kill(on.force ? "SIGKILL" : "SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), this.times.term);
    try {
      let known = false;
      let told = false;
      for (;;) {
        const left = await this.processes.endEverything(known);
        await Promise.race([this.exit.promise, sleep(SETTLE_MS)]);
        if (this.exited && (this.supervised || left === "gone")) {
          await this.note?.drop();
          return;
        }
        // The CLI has ended and its supervisor still sees something.
        known = this.supervised && left === "unknown";
        const late = Date.now() - start > this.times.term + this.times.kill;
        if (!told && (late || left === "alive" || (this.exited && left === "unknown"))) {
          told = true;
          if (!this.exited || left === "alive") this.note?.stuck();
          on.stuck?.();
        }
        if (told) await Promise.race([...(this.exited ? [] : [this.exit.promise]), sleep(this.times.again)]);
      }
    } finally {
      clearTimeout(kill);
    }
  }
}

/** One Stop, from the press to the end of its turn. `Completed`: the turn's end as the CLI told it. */
export class Halt<Completed = unknown> {
  completed: Completed | null = null;
  /** The CLI said that the turn ended. */
  confirmed = false;
  /** The whole CLI is being closed: the turn ends there and nowhere else. */
  closing = false;
  private over = false;
  private forced = false;
  private changed = Promise.withResolvers<void>();
  private readonly ended = Promise.withResolvers<void>();
  private readonly pinned = Promise.withResolvers<void>();

  /** The turn has ended. */
  end(): void {
    this.over = true;
    this.pinned.resolve();
    this.ended.resolve();
    this.changed.resolve();
  }

  /** Does not wait for the CLI any longer. */
  force(): void {
    this.forced = true;
    this.changed.resolve();
  }

  /** What hangs from the CLI is written down. */
  readonly held = (): void => this.pinned.resolve();

  whenHeld(): Promise<void> {
    return this.pinned.promise;
  }

  whenOver(): Promise<void> {
    return this.ended.promise;
  }

  /** `work`, unless the person presses Stop again meanwhile. */
  unlessForced(work: Promise<boolean>): Promise<boolean> {
    return this.forced
      ? Promise.resolve(false)
      : Promise.race([work, this.changed.promise.then(() => false)]);
  }

  /** Asks the CLI until the turn ends; closes all of it when it does not answer, or is told not to wait. */
  async drive(ask: () => void, close: () => Promise<void>, times: StopTimes = STOP_TIMES): Promise<void> {
    const start = Date.now();
    while (!this.over && !this.forced) {
      if (!this.confirmed) {
        const left = times.confirm - (Date.now() - start);
        if (left <= 0) break;
        ask();
        await Promise.race([this.changed.promise, sleep(Math.min(times.ask, left))]);
      } else await this.changed.promise;
    }
    if (this.over) return;
    this.closing = true;
    await close();
  }
}
