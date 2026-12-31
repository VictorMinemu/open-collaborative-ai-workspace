import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CliNotes } from "./cli-notes";
import { silentLogger } from "./logger";
import { CLI_MARK, type Proc, type ProcessSource, TurnProcesses, type TurnRecord } from "./turn-processes";

// ADR-0209: what a new daemon does with the notes of a dead one, on a computer made of a list.

const BOOT = "11111111-1111-4111-8111-111111111111";
const FOLDER = "/ocw-no-such-folder";
interface Program extends Proc {
  env?: string | null;
  cwd?: string;
  /** Not even SIGKILL ends it. */
  immortal?: boolean;
}
const program = (pid: number, more: Partial<Program> = {}): Program => ({
  pid,
  ppid: 1,
  pgid: pid,
  started: `s${pid}`,
  env: null,
  cwd: FOLDER,
  ...more,
});
const id = (p: Proc) => `${p.pid}@${p.started}`;

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocw-notes-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function computer(programs: Program[], adoptedByInit = true) {
  const state = { programs, lists: 0, wait: Promise.resolve() };
  const source: ProcessSource = {
    adoptedByInit,
    async list() {
      state.lists++;
      await state.wait;
      return state.programs.map(({ pid, ppid, pgid, started }) => ({ pid, ppid, pgid, started }));
    },
    look: async (pids) =>
      new Map(
        state.programs
          .filter((p) => pids.includes(p.pid))
          .map((p) => [p.pid, { env: p.env ?? null, cwd: p.cwd ?? null }]),
      ),
    startedAt: () => null,
    kill(pid) {
      state.programs = state.programs.filter((p) => p.pid !== pid || p.immortal);
    },
  };
  return { state, source, left: () => state.programs.map((p) => p.pid) };
}
const daemon = (source: ProcessSource, boot: string | null = BOOT) =>
  new CliNotes(home, silentLogger, {
    source,
    boot: () => ({ session: boot, at: 0 }),
    times: { term: 120, kill: 120, start: 1_000, look: 60, soon: 10 },
  });
function note(mark: string, record: TurnRecord, more: { session?: string; boot?: string | null } = {}) {
  mkdirSync(join(home, "runs"), { recursive: true });
  const text = JSON.stringify({ session: "s", boot: BOOT, ...more, ...record });
  writeFileSync(join(home, "runs", `${mark}.json`), text);
}
const notes = () => (existsSync(join(home, "runs")) ? readdirSync(join(home, "runs")) : []);

it("ends the CLI and what its turn started, by number and start, and keeps what is older", async () => {
  const [cli, command, child, server] = [10, 11, 12, 13].map((n) => program(n));
  child!.ppid = 11;
  const pc = computer([cli!, command!, child!, server!]);
  note("m", { cli: id(cli!), before: [id(cli!), id(server!)], started: [id(command!)] });
  const next = daemon(pc.source);
  await next.sweep();
  expect(pc.left()).toEqual([13]);
  expect(await next.admit("s", FOLDER)).toBe("gone");
  expect(notes()).toEqual([]);
});

it("never touches a program that got the number of one that ended", async () => {
  const pc = computer([10, 11].map((n) => program(n, { started: "later", cwd: "/elsewhere" })));
  note("m", { cli: "10@s10", before: [], started: ["11@s11"] });
  await daemon(pc.source).sweep();
  expect(pc.left()).toEqual([10, 11]);
  expect(notes()).toEqual([]);
});

it("touches nothing after the computer restarted, whatever the numbers say", async () => {
  const pc = computer([program(10), program(11, { env: `A=1 ${CLI_MARK}=m` })]);
  note("m", { cli: "10@s10", before: [], started: ["11@s11"] }, { boot: BOOT.replaceAll("1", "2") });
  await daemon(pc.source).sweep();
  expect(pc.left()).toEqual([10, 11]);
  expect(notes()).toEqual([]);
});

it.each([
  [null, BOOT],
  [BOOT, null],
])("goes by the mark alone when the system does not say which start this is", async (then, now) => {
  const mark = { env: `A=1 ${CLI_MARK}=m` };
  const pc = computer([program(10, mark), program(11), program(12, mark), program(13, mark)]);
  note("m", { cli: "10@s10", before: ["10@s10", "13@s13"], started: ["11@s11"] }, { boot: then });
  await daemon(pc.source, now).sweep();
  // 11 shows no environment; 13 is older than the turn.
  expect(pc.left()).toEqual([11, 13]);
});

it("ends only the CLI when no turn ran", async () => {
  const pc = computer([program(10), program(11, { ppid: 10 })]);
  note("m", { cli: "10@s10", before: null, started: [] });
  await daemon(pc.source).sweep();
  expect(pc.left()).toEqual([11]);
});

it.each(["", '{"session":"s","boo', "[]", '{"session":"s"}'])(
  "removes a note that it cannot read, and uses the others: %s",
  async (text) => {
    const pc = computer([program(10)]);
    note("m", { cli: "10@s10", before: [], started: [] });
    writeFileSync(join(home, "runs", "broken.json"), text);
    writeFileSync(join(home, "runs", "half.json.tmp"), text);
    const next = daemon(pc.source);
    await next.sweep();
    expect(pc.left()).toEqual([]);
    expect(notes()).toEqual([]);
    expect(await next.admit("s", FOLDER)).toBe("gone");
  },
);

it("lets a session start beside a program that nobody can tell, and says so once", async () => {
  const pc = computer([program(11), program(12, { cwd: "/elsewhere" })]);
  note("m", { cli: "10@s10", before: [], started: [] });
  const next = daemon(pc.source);
  await next.sweep();
  expect(pc.left()).toEqual([11, 12]);
  expect(await next.admit("s", FOLDER)).toBe("unknown");
  expect(await next.admit("s", FOLDER)).toBe("gone");
});

it("never starts a second CLI beside one that does not end, and holds nobody else", async () => {
  const pc = computer([program(10, { immortal: true })]);
  note("m", { cli: "10@s10", before: null, started: [] });
  const next = daemon(pc.source);
  await next.sweep();
  expect(await next.admit("s", FOLDER)).toBe("alive");
  expect(await next.admit("other", FOLDER)).toBe("gone");
  // The next daemon knows it as well.
  expect(notes()).toEqual(["m.json"]);
  pc.state.programs = [];
  expect(await next.admit("s", FOLDER)).toBe("gone");
  expect(notes()).toEqual([]);
});

it("does not keep the daemon from starting, but its session waits", async () => {
  const pc = computer([program(10)]);
  const slow = Promise.withResolvers<void>();
  pc.state.wait = slow.promise;
  note("m", { cli: "10@s10", before: null, started: [] });
  const next = daemon(pc.source);
  const from = Date.now();
  await next.sweep();
  expect(Date.now() - from).toBeLessThan(2_000);
  let admitted = false;
  const start = next.admit("s", FOLDER).then(() => {
    admitted = true;
  });
  expect(await next.admit("other", FOLDER)).toBe("gone");
  expect(admitted).toBe(false);
  slow.resolve();
  await start;
  expect(pc.left()).toEqual([]);
});

it("reads the processes once a round for every session, and writes only what changed", async () => {
  const clis = [10, 20, 30].map((n) => program(n, { ppid: 2 }));
  const pc = computer(clis);
  const here = daemon(pc.source);
  const kept = clis.map((cli, i) => {
    const processes = new TurnProcesses(`m${i}`, FOLDER, () => cli.pid, pc.source);
    return { processes, note: here.open(`s${i}`, `m${i}`, processes) };
  });
  for (const { processes, note: n } of kept) {
    await processes.begin();
    await n.begin();
  }
  pc.state.lists = 0;
  await new Promise((r) => setTimeout(r, 400));
  expect(pc.state.lists).toBeGreaterThan(2);
  expect(pc.state.lists).toBeLessThan(9);

  const read = (n: number) => JSON.parse(readFileSync(join(home, "runs", `m${n}.json`), "utf8"));
  expect(read(1)).toEqual({ session: "s1", boot: BOOT, cli: "20@s20", before: clis.map(id), started: [] });
  pc.state.programs.push(program(21, { ppid: 20 }));
  await new Promise((r) => setTimeout(r, 200));
  expect([read(0).started, read(1).started]).toEqual([[], ["21@s21"]]);

  for (const { processes, note: n } of kept) {
    processes.over();
    n.over();
  }
  await here.settled();
  expect(read(1)).toMatchObject({ cli: "20@s20", before: null, started: [] });
  pc.state.lists = 0;
  await new Promise((r) => setTimeout(r, 200));
  expect(pc.state.lists).toBeLessThan(2);
  await Promise.all(kept.map(({ note: n }) => n.drop()));
  expect(notes()).toEqual([]);
});

it("leaves alone what a server of an earlier turn starts now, where a detached program keeps its parent", async () => {
  const mark = { env: `${CLI_MARK}=m` };
  const pc = computer([program(10, mark), program(13, { ...mark, ppid: 5 })], false);
  const turn = new TurnProcesses("m", FOLDER, () => 10, pc.source);
  await turn.begin();
  pc.state.programs.push(program(14, { ...mark, ppid: 13 }), program(15, { ...mark, ppid: 5 }));
  expect(await turn.end()).toBe("gone");
  expect(pc.left()).toEqual([10, 13, 14]);
});

it.each([
  ["below it", 10, true],
  ["detached, with its mark", 1, true],
  ["detached, with its mark, where a detached program keeps its parent", 1, false],
])("spares this daemon and what it runs when that very agent started it: %s", async (_, ppid, adopted) => {
  const env = `A=1 ${CLI_MARK}=m`;
  const mine = [
    program(process.pid, { ppid, env }),
    program(process.pid + 1, { ppid: process.pid, env }),
    program(process.pid + 2, { ppid: process.pid + 1, env }),
  ];
  const pc = computer([program(10), program(11, { ppid: 10 }), ...mine], adopted);
  note("m", { cli: "10@s10", before: ["10@s10"], started: ["11@s11"] });
  const next = daemon(pc.source);
  await next.sweep();
  expect(pc.left()).toEqual(mine.map((p) => p.pid));
  expect(await next.admit("s", FOLDER)).toBe("gone");
});

it("writes a note again that the disk did not take, though nothing changed since", async () => {
  const pc = computer([program(10)]);
  writeFileSync(join(home, "runs"), "in the way");
  const of = new TurnProcesses("m", FOLDER, () => 10, pc.source);
  const kept = daemon(pc.source).open("s", "m", of);
  await of.begin();
  await kept.begin();
  rmSync(join(home, "runs"));
  await expect.poll(notes, { timeout: 2_000 }).toEqual(["m.json"]);
  await kept.drop();
});
