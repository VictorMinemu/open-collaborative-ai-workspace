import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reserveCheckout } from "./checkout.js";
import { clearLeftovers, type Leftover, newGeneration, parseLeftovers } from "./checkout-leftovers.js";
import type { Look, Proc, ProcessSource } from "./turn-processes.js";

/** ADR-0210: what an app that did not close well leaves of its folders. Every case ends real processes. */

const SPACE = join(
  process.platform === "darwin" ? "/private/tmp" : "/tmp",
  `${process.env.OCW_CHECKOUT_TEST_SPACE}-${process.getuid?.()}`,
);
let folder: string;
beforeEach(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), "ocw-leftover-")));
  execFileSync("git", ["init", "-q"], { cwd: folder });
});
afterEach(() => {
  writeFileSync(join(folder, "allow-exit"), "");
  rmSync(folder, { recursive: true, force: true });
});

// The agent: like the real ones, it ends when its pipe does. `WORKER` leaves something in the background first.
const agent = `
const {spawn}=require("node:child_process");
if(process.env.WORKER){
  const env=process.env.WORKER==="unmarked"?{CODEX_THREAD_ID:"x",PATH:process.env.PATH}:process.env;
  spawn(process.execPath,["-e",'const fs=require("node:fs");fs.writeFileSync("worker",String(process.pid));setInterval(()=>{if(fs.existsSync("allow-exit"))process.exit()},20)'],
    {detached:true,stdio:"ignore",env}).unref();
}
require("node:fs").writeFileSync("agent",String(process.pid));
process.stdin.resume();
process.stdin.on("end",()=>process.exit(0));
`;
const daemon = `
import {reserveCheckout} from "./src/checkout.ts";
const cwd=process.env.FOLDER;
const lease=await reserveCheckout(cwd);
await lease.arm(()=>{}, {sessionId:"owner",instance:Symbol(),current:()=>true});
const cli=lease.spawn({command:process.execPath,args:["-e",${JSON.stringify(agent)}],cwd,
  env:{HOME:cwd,PATH:process.env.PATH,OCW_CLI_RUN:"mark",WORKER:process.env.WORKER}});
cli.on("error",()=>{});
if(process.env.GRACEFUL)process.on("SIGTERM",async()=>{
  cli.stdin.end();
  await new Promise(done=>cli.once("close",done));
  await lease.release();
  process.exit(0);
});
process.send("ready");
`;

const helpers = (daemonPid: number) =>
  execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
    .flatMap((m) =>
      m && Number(m[2]) === daemonPid && m[3]!.includes("ocw-checkout") ? [Number(m[1])] : [],
    );
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function running(env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", daemon], {
    cwd: join(import.meta.dirname, ".."),
    env: {
      HOME: folder,
      PATH: process.env.PATH,
      FOLDER: folder,
      OCW_CHECKOUT_TEST_SPACE: process.env.OCW_CHECKOUT_TEST_SPACE,
      ...env,
    },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    detached: true,
  });
  const exit = once(child, "exit");
  await once(child, "message");
  await vi.waitFor(() => expect(existsSync(join(folder, "agent"))).toBe(true), { timeout: 5000 });
  if (env.WORKER)
    await vi.waitFor(() => expect(readFileSync(join(folder, "worker"), "utf8")).toMatch(/^\d+$/u), {
      timeout: 5000,
    });
  const own = helpers(child.pid!);
  expect(own).toHaveLength(2);
  return { child, exit, helpers: own, agent: Number(readFileSync(join(folder, "agent"), "utf8")) };
}
/** The records of this test's folder: other files of tests share the namespace. */
const records = () => {
  const id = Buffer.alloc(8);
  id.writeBigUInt64LE(statSync(folder, { bigint: true }).ino);
  return (existsSync(SPACE) ? readdirSync(SPACE) : []).filter((name) => {
    try {
      return readFileSync(join(SPACE, name)).includes(id);
    } catch {
      return false;
    }
  });
};
const opens = async () => {
  const next = await reserveCheckout(folder);
  await next.release();
};

it.runIf(process.platform !== "win32")(
  "gives the folder back when a signal reaches every process of the app",
  async () => {
    const { child, exit, helpers: own } = await running({ GRACEFUL: "1" });
    for (const pid of [...own, child.pid!]) process.kill(pid, "SIGTERM");
    await exit;
    await vi.waitFor(() => expect(own.some(alive)).toBe(false), { timeout: 5000 });
    expect(records()).toEqual([]);
    await opens();
  },
  20_000,
);

it.runIf(process.platform !== "win32")(
  "opens the folder again after everything was killed at once",
  async () => {
    const { child, exit, helpers: own, agent: cli } = await running();
    for (const pid of [...own, child.pid!]) process.kill(pid, "SIGKILL");
    await exit;
    await vi.waitFor(() => expect(alive(cli)).toBe(false), { timeout: 5000 });
    await opens();
  },
  20_000,
);

it.runIf(process.platform !== "win32")(
  "ends what is certainly left of the agent before it opens the folder",
  async () => {
    const { child, exit, helpers: own } = await running({ WORKER: "1" });
    const worker = Number(readFileSync(join(folder, "worker"), "utf8"));
    for (const pid of [...own, child.pid!]) process.kill(pid, "SIGKILL");
    await exit;
    expect(alive(worker)).toBe(true);
    await opens();
    expect(alive(worker)).toBe(false);
  },
  30_000,
);

it.runIf(process.platform !== "win32")(
  "waits for an agent that may have lost the mark, and never ends it",
  async () => {
    const { child, exit, helpers: own } = await running({ WORKER: "unmarked" });
    const worker = Number(readFileSync(join(folder, "worker"), "utf8"));
    for (const pid of [...own, child.pid!]) process.kill(pid, "SIGKILL");
    await exit;
    await expect(reserveCheckout(folder)).rejects.toThrow("checkout_busy");
    expect(alive(worker)).toBe(true);
    writeFileSync(join(folder, "allow-exit"), "");
    await vi.waitFor(() => expect(alive(worker)).toBe(false), { timeout: 5000 });
    await vi.waitFor(opens, { timeout: 10_000, interval: 500 });
  },
  30_000,
);

it.runIf(process.platform !== "win32")(
  "is not stopped by a record that was never finished",
  async () => {
    await reserveCheckout(folder).then(async (lease) => {
      writeFileSync(join(SPACE, `lease-${"0".repeat(32)}`), "", { mode: 0o600 });
      await lease.release();
    });
    await opens();
    expect(existsSync(join(SPACE, `lease-${"0".repeat(32)}`))).toBe(false);
  },
  20_000,
);

it.runIf(process.platform !== "win32")(
  "gives the folder back in the same daemon after its helpers were killed",
  async () => {
    const lease = await reserveCheckout(folder);
    const lost = vi.fn();
    await lease.arm(lost, { sessionId: "owner", instance: Symbol(), current: () => true });
    const cli = lease.spawn({
      command: process.execPath,
      args: ["-e", agent],
      cwd: folder,
      env: { HOME: folder, PATH: process.env.PATH },
    });
    cli.on("error", () => undefined);
    await vi.waitFor(() => expect(existsSync(join(folder, "agent"))).toBe(true), { timeout: 5000 });
    for (const pid of helpers(process.pid)) process.kill(pid, "SIGKILL");
    cli.stdin.end();
    await vi.waitFor(() => expect(lost).toHaveBeenCalled(), { timeout: 5000 });
    await lease.release();
    await vi.waitFor(opens, { timeout: 10_000, interval: 200 });
  },
  20_000,
);

describe("what may still be alive", () => {
  const nonce = "a".repeat(32);
  const boot = () => ({ session: "now", at: Date.now() - 3_600_000 });
  const proc = (pid: number, over: Partial<Proc> = {}): Proc => ({
    pid,
    ppid: 1,
    pgid: pid,
    started: new Date(Date.now() - 60_000).toUTCString().replace(" GMT", ""),
    ...over,
  });
  const run = async (
    procs: Proc[],
    seen: Record<number, Look>,
    over: Partial<Leftover> = {},
    adoptedByInit = true,
  ) => {
    const { dev, ino } = statSync(folder, { bigint: true });
    const record = { nonce, madeAt: Date.now() - 120_000, root: `${dev}:${ino}`, ...over };
    const killed: number[] = [];
    const self = { env: "A=b", cwd: "/" };
    const source: ProcessSource = {
      adoptedByInit,
      startedAt: (p) => Date.parse(`${p.started} UTC`),
      list: async () => [proc(process.pid, { ppid: 8 }), ...procs].filter((p) => !killed.includes(p.pid)),
      look: async (pids) =>
        new Map(
          pids.flatMap((pid) => {
            const what = seen[pid] ?? (pid === process.pid ? self : undefined);
            return what ? [[pid, what] as const] : [];
          }),
        ),
      kill: (pid) => void killed.push(pid),
    };
    const { cleared } = await clearLeftovers(
      { list: async () => [record], discard: async () => undefined },
      source,
      boot,
      { term: 50, kill: 50, step: 1, settle: 10 },
    );
    return { cleared: cleared.length === 1, killed };
  };

  it("clears a lease that nothing holds", async () => {
    expect(await run([proc(10)], { 10: { env: "HOME=/x", cwd: folder } })).toEqual({
      cleared: true,
      killed: [],
    });
  });
  it("clears a lease of an earlier start of the computer without looking", async () => {
    const hidden = { 10: { env: null, cwd: folder } };
    expect(await run([proc(10)], hidden)).toEqual({ cleared: false, killed: [] });
    expect((await run([proc(10)], hidden, { madeAt: Date.now() - 86_400_000 })).cleared).toBe(true);
  });
  it("ends the lease's own processes and what hangs from them", async () => {
    const procs = [proc(10), proc(11, { ppid: 10 }), proc(12)];
    const env = `HOME=/x OCW_CHECKOUT_LEASE=${nonce}`;
    expect(
      await run(procs, { 10: { env, cwd: "/" }, 11: { env: null, cwd: "/" }, 12: { env: "A=b", cwd: "/" } }),
    ).toEqual({ cleared: true, killed: [10, 11] });
  });
  it("waits for a hidden program in the folder that nobody holds, unless it is older than the lease", async () => {
    const seen = { 10: { env: null, cwd: folder } };
    expect((await run([proc(10)], seen)).cleared).toBe(false);
    expect(
      (await run([proc(10, { ppid: 9 }), proc(9)], { ...seen, 9: { env: "A=b", cwd: "/" } })).cleared,
    ).toBe(true);
    const older = proc(10, { started: new Date(Date.now() - 600_000).toUTCString().replace(" GMT", "") });
    expect((await run([older], seen)).cleared).toBe(true);
  });
  it("waits for an older agent that worked in the folder, also with spaces in its path", async () => {
    const env = `OCW_CLI_RUN=x OLDPWD=${folder} PWD=/ TERM=dumb`;
    expect((await run([proc(10)], { 10: { env, cwd: "/" } })).cleared).toBe(false);
    expect((await run([proc(10)], { 10: { env: "OCW_CLI_RUN=x PWD=/", cwd: "/" } })).cleared).toBe(true);
    // The agent of another lease.
    const other = `OCW_CLI_RUN=x OCW_CHECKOUT_LEASE=${"b".repeat(32)}`;
    expect((await run([proc(10)], { 10: { env: other, cwd: folder } })).cleared).toBe(true);
  });
  it("waits for a program that shows nothing of itself, and for the agent that started this daemon", async () => {
    expect((await run([proc(10)], {})).cleared).toBe(false);
    const env = `OCW_CHECKOUT_LEASE=${nonce}`;
    const { cleared, killed } = await run([proc(8)], { 8: { env, cwd: "/" } });
    expect({ cleared, killed }).toEqual({ cleared: false, killed: [] });
  });
  it("does not wait for programs that end while they are looked at, however many a busy computer starts", async () => {
    let pid = 100;
    const source: ProcessSource = {
      adoptedByInit: true,
      startedAt: (p) => Date.parse(`${p.started} UTC`),
      list: async () => [proc(process.pid, { ppid: 8 }), proc(pid++)],
      look: async () => new Map([[process.pid, { env: "A=b", cwd: "/" }]]),
      kill: () => undefined,
    };
    const record = { nonce, madeAt: Date.now() - 120_000, root: "1:2" };
    const { cleared } = await clearLeftovers(
      { list: async () => [record], discard: async () => undefined },
      source,
      boot,
      { term: 50, kill: 50, step: 1, settle: 10 },
    );
    expect(cleared).toEqual([nonce]);
  });
  it("finds the child that a program of the lease left while it was looked at", async () => {
    let lists = 0;
    const killed: number[] = [];
    const source: ProcessSource = {
      adoptedByInit: true,
      startedAt: (p) => Date.parse(`${p.started} UTC`),
      list: async () =>
        [proc(process.pid, { ppid: 8 }), proc(lists++ ? 11 : 10)].filter((p) => !killed.includes(p.pid)),
      look: async (pids) =>
        new Map([
          [process.pid, { env: "A=b", cwd: "/" }],
          ...(pids.includes(11) ? [[11, { env: `OCW_CHECKOUT_LEASE=${nonce}`, cwd: "/" }] as const] : []),
        ]),
      kill: (pid) => void killed.push(pid),
    };
    const { cleared } = await clearLeftovers(
      { list: async () => [{ nonce, madeAt: Date.now(), root: "1:2" }], discard: async () => undefined },
      source,
      boot,
      { term: 50, kill: 50, step: 1, settle: 10 },
    );
    expect({ cleared, killed }).toEqual({ cleared: [nonce], killed: [11] });
  });
  it("tells an agent of an older runtime from the person's own server", async () => {
    const at = (env: string) => run([proc(10)], { 10: { env, cwd: folder } });
    expect((await at("CLAUDECODE=1 PATH=/bin")).cleared).toBe(false);
    expect((await at("CODEX_THREAD_ID=x PATH=/bin")).cleared).toBe(false);
    expect((await at("PATH=/bin")).cleared).toBe(true);
    const older = proc(10, { started: new Date(Date.now() - 600_000).toUTCString().replace(" GMT", "") });
    expect((await run([older], { 10: { env: "CLAUDECODE=1", cwd: folder } })).cleared).toBe(true);
  });
  it("does not wait for the person's own agent when the lease's agent would carry its mark", async () => {
    const made = newGeneration();
    expect(made).toMatch(/^[0-9a-f]{12}8[0-9a-f]{19}$/u);
    const at = (env: string) => run([proc(10)], { 10: { env, cwd: folder } }, { nonce: made });
    expect((await at("CLAUDECODE=1 PATH=/bin")).cleared).toBe(true);
    expect((await at("OCW_CLI_RUN=x PATH=/bin")).cleared).toBe(true);
    // Codex may have taken the mark from what it runs.
    expect((await at("CODEX_THREAD_ID=x PATH=/bin")).cleared).toBe(false);
    expect((await at(`OCW_CHECKOUT_LEASE=${made}`)).killed).toEqual([10]);
  });
  it("does not take a person's own settings for an agent, and knows one that an older runtime left", async () => {
    const at = (env: string) => run([proc(10)], { 10: { env, cwd: folder } });
    expect((await at("CODEX_HOME=/x PATH=/bin")).cleared).toBe(true);
    expect((await at("CODEX_CI=1 PATH=/bin")).cleared).toBe(false);
    expect((await at("CLAUDE_CODE_ENTRYPOINT=sdk-ts PATH=/bin")).cleared).toBe(false);
    expect((await at("CLAUDE_CODE_ENTRYPOINT=cli PATH=/bin")).cleared).toBe(true);
  });
  it("does not wait for an agent that somebody runs in their own terminal", async () => {
    const env = "CODEX_THREAD_ID=x PATH=/bin";
    const seen = {
      10: { env, cwd: folder },
      9: { env, cwd: folder },
      7: { env: null, cwd: folder },
      6: { env: "A=b", cwd: "/" },
    };
    const codex = [proc(10, { ppid: 9 }), proc(9, { ppid: 7 })];
    // Their shell belongs to a terminal that shows itself, or to one that this person cannot even see.
    expect((await run([...codex, proc(7, { ppid: 6 }), proc(6)], seen)).cleared).toBe(true);
    expect((await run([...codex, proc(7, { ppid: 5 })], seen)).cleared).toBe(true);
    // Nobody holds that shell: it may be what is left of the lease's agent.
    expect((await run([...codex, proc(7)], seen)).cleared).toBe(false);
  });
  it("never ends an application that the agent opened, nor what that runs (macOS)", async () => {
    const env = `OCW_CLI_RUN=x OCW_CHECKOUT_LEASE=${nonce}`;
    const seen = { 10: { env, cwd: folder, application: true }, 11: { env, cwd: folder } };
    const app = [proc(10), proc(11, { ppid: 10 })];
    expect(await run(app, seen)).toEqual({ cleared: true, killed: [] });
    // The same program started by the agent itself is the agent's.
    expect((await run([proc(10, { pgid: 9 })], seen)).killed).toEqual([10]);
  });
  it("on Linux waits for a hidden program only when nobody holds it", async () => {
    const linux = (procs: Proc[], seen: Record<number, Look>) => run(procs, seen, {}, false);
    const hidden = { env: null, cwd: null };
    const manager = proc(20, { name: "systemd", started: "Thu Jan  1 2026 00:00:00" });
    const all = { 20: hidden, 21: hidden, 22: { env: "A=b", cwd: "/" } };
    expect((await linux([manager, proc(21, { ppid: 20, name: "(sd-pam)" })], all)).cleared).toBe(true);
    // The connection of somebody who signed in after the lease was made.
    expect((await linux([proc(21, { ppid: 900, name: "sshd-session" })], all)).cleared).toBe(true);
    expect((await linux([proc(22), proc(21, { ppid: 22, name: "ssh-agent" })], all)).cleared).toBe(true);
    expect((await linux([manager, proc(21, { ppid: 20, name: "ssh-agent" })], all)).cleared).toBe(false);
    expect((await linux([proc(21, { name: "ssh-agent" })], all)).cleared).toBe(false);
    const older = proc(21, { started: new Date(Date.now() - 600_000).toUTCString().replace(" GMT", "") });
    expect((await linux([older], all)).cleared).toBe(true);
  });
  it("ends the lease's own processes even if the clock says that the computer started later", async () => {
    const env = `OCW_CHECKOUT_LEASE=${nonce}`;
    const old = { madeAt: Date.now() - 86_400_000 };
    expect(await run([proc(10)], { 10: { env, cwd: "/" } }, old)).toEqual({ cleared: true, killed: [10] });
  });
  it("keeps every lease when the look at the processes failed", async () => {
    expect((await run([proc(10)], { [process.pid]: { env: null, cwd: null } })).cleared).toBe(false);
  });
  it("keeps a lease when the system does not say what runs", async () => {
    const { cleared } = await clearLeftovers(
      { list: async () => [{ nonce, madeAt: Date.now(), root: "1:2" }], discard: async () => undefined },
      {
        adoptedByInit: true,
        list: async () => null,
        look: async () => new Map(),
        startedAt: () => null,
        kill: () => undefined,
      },
      boot,
    );
    expect(cleared).toEqual([]);
  });
});

it("reads only well-formed lines", () => {
  expect(parseLeftovers(`${"a".repeat(32)} 12 3:4\nother\n${"b".repeat(32)} 12 0:0\n`)).toEqual([
    { nonce: "a".repeat(32), madeAt: 12_000, root: "3:4" },
    { nonce: "b".repeat(32), madeAt: 12_000, root: null },
  ]);
});
