import { type ChildProcess, spawn } from "node:child_process";
import {
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLI_MARK, systemProcesses, TurnProcesses } from "./turn-processes.js";

// Real processes: what a stand-in for a CLI starts, in every way a command can leave something behind.

const supported = process.platform === "darwin" || process.platform === "linux";
const mac = process.platform === "darwin";
/** Runs each line it reads in a shell of its own group, as both CLIs do, and says when that shell ended. */
const CLI = `
const { spawn } = require("node:child_process");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  spawn("/bin/sh", ["-c", line], { detached: true, stdio: "ignore" }).on("close", () => console.log("done"));
  console.log("started");
});`;
const BUSY = "setInterval(() => {}, 1e6)";

let folder: string;
let cli: ChildProcess;
let turn: TurnProcesses;
let tags = 0;
const left = new Set<number>();

const said = (word: string) =>
  new Promise<void>((resolve) => {
    const on = (data: Buffer) => {
      if (!data.toString().includes(word)) return;
      cli.stdout?.off("data", on);
      resolve();
    };
    cli.stdout?.on("data", on);
  });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Runs `line` below the stand-in; `$PIDFILE` holds the pid of what it leaves running. */
async function start(line: string, waits = false): Promise<number> {
  const file = join(folder, `pid-${tags++}`);
  const word = said(waits ? "started" : "done");
  cli.stdin?.write(`PIDFILE=${file}; export PIDFILE; ${line}\n`);
  await word;
  const { readFile } = await import("node:fs/promises");
  for (let i = 0; i < 100; i++) {
    const pid = Number(await readFile(file, "utf8").catch(() => ""));
    if (pid) {
      left.add(pid);
      return pid;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("nothing was started");
}
const NODE = `"${process.execPath}"`;

beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "ocw-turn-")));
  const mark = `run-${process.pid}-${tags++}`;
  cli = spawn(process.execPath, ["-e", CLI], {
    cwd: folder,
    env: { ...process.env, [CLI_MARK]: mark },
    stdio: ["pipe", "pipe", "ignore"],
  });
  turn = new TurnProcesses(mark, folder, () => cli.pid, undefined, { term: 500, kill: 2_000 });
});
afterEach(() => {
  cli.kill("SIGKILL");
  for (const pid of left) if (alive(pid)) process.kill(pid, "SIGKILL");
  left.clear();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe.runIf(supported)("the processes of one turn", () => {
  const detachedNode = `${NODE} -e 'const c = require("child_process").spawn(process.execPath, ["-e", "${BUSY}"], { detached: true, stdio: "ignore" }); c.unref(); require("fs").writeFileSync(process.env.PIDFILE, String(c.pid))'`;
  it.each([
    ["a command at work", `echo $$ > "$PIDFILE"; exec sleep 600`, true],
    ["one that ignores SIGTERM", `trap "" TERM; echo $$ > "$PIDFILE"; while :; do sleep 1; done`, true],
    ["a server in the background", `${NODE} -e '${BUSY}' & echo $! > "$PIDFILE"`, false],
    ["nohup", `nohup ${NODE} -e '${BUSY}' >/dev/null 2>&1 & echo $! > "$PIDFILE"`, false],
    ["a double fork", `(${NODE} -e '${BUSY}' & echo $! > "$PIDFILE")`, false],
    ["a session of its own", detachedNode, false],
  ])("ends %s and leaves alone what an earlier turn left running", async (_name, line, waits) => {
    const earlier = await start(`${NODE} -e '${BUSY}' & echo $! > "$PIDFILE"`);
    await turn.begin();
    const pid = await start(line, waits);
    expect(await turn.end()).toBe("gone");
    // On Linux an ended process keeps its number until whoever adopted it has noticed.
    await vi.waitFor(() => expect(alive(pid)).toBe(false));
    expect(alive(earlier)).toBe(true);
    expect(alive(cli.pid as number)).toBe(true);
  });

  it("has nothing to do when the turn started nothing", async () => {
    await turn.begin();
    expect(await turn.end()).toBe("gone");
  });

  it("ends a detached program of the system on Linux, and never guesses on macOS", async () => {
    await turn.begin();
    const pid = await start(`sleep 600 >/dev/null 2>&1 & echo $! > "$PIDFILE"`);
    expect(await turn.end()).toBe(mac ? "unknown" : "gone");
    expect(alive(pid)).toBe(mac);
  });

  it("knows a detached program of the system by the command that is still at work", async () => {
    await turn.begin();
    const pid = await start(`(sleep 600 & echo $! > "$PIDFILE"); exec sleep 601`, true);
    expect(await turn.end()).toBe("gone");
    expect(alive(pid)).toBe(false);
  });

  it.runIf(mac)("ends the one that it could not tell once there is another proof", async () => {
    await turn.begin();
    const pid = await start(`sleep 600 >/dev/null 2>&1 & echo $! > "$PIDFILE"`);
    expect(await turn.endEverything()).toBe("unknown");
    expect(alive(pid)).toBe(true);
    expect(await turn.endEverything(true)).toBe("gone");
    expect(alive(pid)).toBe(false);
  });

  it.runIf(mac)(
    "leaves alone an application that the turn opened, and not what only looks like one",
    async () => {
      const contents = join(folder, "Some App.app", "Contents");
      const app = join(contents, "MacOS", "app");
      const id = `test.ocw.p${process.pid}`;
      mkdirSync(join(contents, "MacOS"), { recursive: true });
      copyFileSync(process.execPath, app, constants.COPYFILE_FICLONE);
      writeFileSync(
        join(contents, "Info.plist"),
        `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>app</string><key>LSBackgroundOnly</key><true/></dict></plist>`,
      );
      const busy = `require("node:fs").writeFileSync(process.env.PIDFILE,String(process.pid));${BUSY}`;
      await turn.begin();
      const opened = await start(`/usr/bin/open -g -n '${join(folder, "Some App.app")}' --args -e '${busy}'`);
      // The same program and the same words in its environment, but the system never started it.
      const alike = await start(
        `XPC_SERVICE_NAME=application.${id}.1.2 ${NODE} -e 'require("child_process").spawn(process.argv[1],["-e",process.argv[2]],{detached:true,stdio:"ignore"}).unref()' '${app}' '${busy}'`,
      );
      expect(await turn.end()).toBe("gone");
      expect({ opened: alive(opened), alike: alive(alike) }).toEqual({ opened: true, alike: false });
    },
  );

  it("knows when a process started", async () => {
    const me = (await systemProcesses.list())?.find((p) => p.pid === cli.pid);
    const at = systemProcesses.startedAt(me!)!;
    expect(Math.abs(Date.now() - at)).toBeLessThan(5_000);
  });

  it("does not take for the turn's what somebody else runs in the same folder", async () => {
    await turn.begin();
    const other = spawn(process.execPath, ["-e", BUSY], { cwd: folder, stdio: "ignore", detached: true });
    left.add(other.pid as number);
    expect(await turn.end()).toBe("gone");
    expect(alive(other.pid as number)).toBe(true);
  });

  it("says that it cannot tell when the turn's start was never read", async () => {
    expect(await turn.end()).toBe("unknown");
  });

  it("says that it cannot tell a turn that the CLI began by itself", async () => {
    await turn.begin();
    turn.forget();
    expect(await turn.end()).toBe("unknown");
  });

  it("ends everything that hung from a CLI that was killed", async () => {
    const earlier = await start(`${NODE} -e '${BUSY}' & echo $! > "$PIDFILE"`);
    await turn.begin();
    const pid = await start(`echo $$ > "$PIDFILE"; exec sleep 600`, true);
    await turn.hold();
    const ended = new Promise((resolve) => cli.once("exit", resolve));
    cli.kill("SIGKILL");
    await ended;
    expect(alive(pid)).toBe(true);
    expect(await turn.endEverything()).toBe("gone");
    expect([alive(pid), alive(earlier)]).toEqual([false, false]);
  });
});
