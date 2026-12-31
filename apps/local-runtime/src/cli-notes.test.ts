import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliNotes } from "./cli-notes";
import { silentLogger } from "./logger";
import { CLI_MARK, type Proc, type ProcessSource } from "./turn-processes";

/** A pretend computer. `stubborn` programs ignore SIGTERM, `immortal` ones everything. */
class Computer implements ProcessSource {
  readonly adoptedByInit = true;
  procs: (Proc & { env?: string; stubborn?: boolean; immortal?: boolean })[] = [];
  readonly signals: [number, string][] = [];
  readable = true;
  add(pid: number, ppid = 1, extra: Partial<Computer["procs"][number]> = {}) {
    this.procs.push({ pid, ppid, pgid: pid, started: `start-${pid}`, ...extra });
  }
  list = vi.fn(async () => (this.readable ? this.procs.map((p) => ({ ...p })) : null));
  async look(pids: number[]) {
    return new Map(
      pids.map((pid) => [pid, { env: this.procs.find((p) => p.pid === pid)?.env ?? null, cwd: null }]),
    );
  }
  kill(pid: number, name: NodeJS.Signals) {
    this.signals.push([pid, name]);
    const p = this.procs.find((x) => x.pid === pid);
    if (!p || name === "SIGSTOP" || p.immortal || (name === "SIGTERM" && p.stubborn)) return;
    this.procs = this.procs.filter((x) => x !== p);
    for (const child of this.procs) if (child.ppid === pid) child.ppid = 1;
  }
  has = (pid: number) => this.procs.some((p) => p.pid === pid);
}

let home: string;
let computer: Computer;
const session = "s-1";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocw-notes-"));
  computer = new Computer();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));
const daemon = (boot: string | null = "boot-1", source: ProcessSource = computer) =>
  new CliNotes(home, silentLogger, {
    source,
    times: { start: 200, term: 40, kill: 40, step: 5 },
    boot: () => ({ session: boot, at: 0 }),
  });
const files = () => readdirSync(join(home, "runs"));
/** The CLI 10 of a daemon that died, with a command and what the command runs. */
async function left(id = session, pid = 10, boot: string | null = "boot-1") {
  const mark = randomUUID();
  computer.add(pid, 1, { env: `PATH=/bin ${CLI_MARK}=${mark}` });
  computer.add(pid + 1, pid);
  computer.add(pid + 2, pid + 1);
  expect(await daemon(boot).write(id, mark, pid)).toBe(true);
  return mark;
}

describe("the note of a CLI", () => {
  it("holds its session, this start of the computer and which process it is, for this user only", async () => {
    const mark = await left();
    expect(files()).toEqual([`${mark}.json`]);
    const path = join(home, "runs", `${mark}.json`);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      session,
      boot: "boot-1",
      cli: "10@start-10",
    });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    await daemon().drop(mark);
    expect(files()).toEqual([]);
  });

  it("is not written when the process cannot be read, or the disk takes nothing", async () => {
    expect(await daemon().write(session, "m", 10)).toBe(false);
    computer.add(10);
    writeFileSync(join(home, "runs"), "");
    expect(await daemon().write(session, "m", 10)).toBe(false);
  });
});

describe("the next daemon", () => {
  it("freezes the CLI, ends it with everything below it, and leaves the rest of the computer alone", async () => {
    await left();
    computer.add(50);
    computer.add(51, 50);
    const next = daemon();
    await next.sweep();
    expect(computer.procs.map((p) => p.pid)).toEqual([50, 51]);
    expect(computer.signals.slice(0, 2)).toEqual([
      [10, "SIGSTOP"],
      [10, "SIGKILL"],
    ]);
    expect(files()).toEqual([]);
    // Said when the session starts again, once.
    expect(await next.admit("another")).toBe("none");
    expect(await next.admit(session)).toBe("ended");
    expect(await next.admit(session)).toBe("none");
  });

  it("never touches another program that has the CLI's number now", async () => {
    await left();
    computer.procs = [];
    computer.add(10, 1, { started: "later" });
    const next = daemon();
    await next.sweep();
    expect(computer.signals).toEqual([]);
    expect(files()).toEqual([]);
    expect(await next.admit(session)).toBe("none");
  });

  it("touches nothing after the computer started again, though number and start are the same", async () => {
    await left();
    await daemon("boot-2").sweep();
    expect(computer.signals).toEqual([]);
    expect(files()).toEqual([]);
  });

  it("asks for the mark when the system does not say which start this is", async () => {
    await left(session, 10, null);
    await left("s-2", 20, "boot-1");
    computer.procs.find((p) => p.pid === 20)!.env = `${CLI_MARK}=other`;
    await daemon(null).sweep();
    expect(computer.has(10)).toBe(false);
    expect(computer.has(20)).toBe(true);
  });

  it("removes a broken note without touching anything, and goes on with the others", async () => {
    await left();
    for (const [name, text] of [
      ["half.json", '{"session":"s-1","boot":"bo'],
      ["other.json", '{"session":"s-1","boot":"boot-1","cli":10}'],
      ["empty.json", ""],
      ["cut.json.tmp", "{}"],
    ])
      writeFileSync(join(home, "runs", name!), text!);
    mkdirSync(join(home, "runs", "folder.json"));
    computer.add(50);
    await daemon().sweep();
    expect(computer.procs.map((p) => p.pid)).toEqual([50]);
    expect(files()).toEqual(["folder.json"]);
  });

  it("does not wait for a slow one, and its session does", async () => {
    await left();
    computer.procs.find((p) => p.pid === 12)!.stubborn = true;
    const slow = new CliNotes(home, silentLogger, {
      source: computer,
      times: { start: 20, term: 150, kill: 500, step: 5 },
      boot: () => ({ session: "boot-1", at: 0 }),
    });
    await slow.sweep();
    expect(computer.has(10)).toBe(false);
    expect(computer.has(12)).toBe(true);
    expect(await slow.admit("another")).toBe("none");
    expect(await slow.admit(session)).toBe("ended");
    expect(computer.has(12)).toBe(false);
  });

  it("keeps only that session closed while something of it survives, and asks again each time", async () => {
    await left();
    computer.procs.find((p) => p.pid === 10)!.immortal = true;
    const next = daemon();
    await next.sweep();
    expect(await next.admit(session)).toBe("alive");
    expect(await next.admit("another")).toBe("none");
    expect(files()).toHaveLength(1);
    computer.procs = [];
    expect(await next.admit(session)).toBe("none");
    expect(files()).toEqual([]);
  });

  it("keeps the session closed while the processes cannot be read", async () => {
    await left();
    computer.readable = false;
    const next = daemon();
    await next.sweep();
    expect(await next.admit(session)).toBe("alive");
    computer.readable = true;
    expect(await next.admit(session)).toBe("ended");
  });

  it("never ends itself, nor what it runs, when the agent's own terminal started it", async () => {
    await left();
    computer.add(process.pid, 12);
    computer.add(process.pid + 1, process.pid);
    await daemon().sweep();
    expect(computer.procs.map((p) => p.pid)).toEqual([process.pid, process.pid + 1]);
  });
});
