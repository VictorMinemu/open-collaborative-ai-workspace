import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import { type CliProcess, CliRun, type StopTimes } from "./cli-run";
import type { Proc, ProcessSource } from "./turn-processes";

const TIMES: StopTimes = { confirm: 200, ask: 50, term: 100, kill: 100, again: 20 };
const FOLDER = "/ocw-no-such-folder";

/** A computer with one CLI, and a program that detached itself in the session's folder and shows nothing of itself. */
function computer(detached: { stays: boolean }) {
  const cli: Proc = { pid: 900_001, ppid: 1, pgid: 900_001, started: "a" };
  const program: Proc = { pid: 900_002, ppid: 1, pgid: 900_002, started: "b" };
  const killed: number[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: cli.pid,
    alive: true,
    kill() {
      if (!child.alive) return;
      child.alive = false;
      setImmediate(() => child.emit("exit"));
    },
  });
  const state = { began: false };
  const source: ProcessSource = {
    adoptedByInit: true,
    list: async () => [...(child.alive ? [cli] : []), ...(state.began && detached.stays ? [program] : [])],
    look: async (pids) => new Map(pids.map((pid) => [pid, { env: null, cwd: FOLDER }])),
    startedAt: () => null,
    kill: (pid) => killed.push(pid),
  };
  const run = new CliRun(FOLDER, false, TIMES, source);
  run.own(child as unknown as CliProcess);
  return { run, state, killed };
}

it("does not end a turn while something of it may run, and never ends what it cannot tell (ADR-0207)", async () => {
  const detached = { stays: true };
  const { run, state, killed } = computer(detached);
  await run.begin();
  await run.begin();
  state.began = true;
  expect(await run.endTurn()).toBe(false);

  let stuck = 0;
  let closed = false;
  const close = run.close({ stuck: () => stuck++ }).then(() => {
    closed = true;
  });
  await new Promise((r) => setTimeout(r, 1_500));
  // Said once; it goes on looking.
  expect({ stuck, closed }).toEqual({ stuck: 1, closed: false });

  detached.stays = false;
  await close;
  expect({ stuck, closed, killed }).toEqual({ stuck: 1, closed: true, killed: [] });
});
