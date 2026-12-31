import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adapterCheckout, bindAdapter, checkoutWriterSupported, reserveCheckout } from "./checkout.js";
import { ClaudeCodeRuntime } from "./claude/claude-runtime.js";
import { CodexRuntime } from "./codex/codex-runtime.js";
import { CodexSandboxProbe } from "./codex/sandbox-probe.js";
import { writeSessionFile } from "./session-files.js";

let repository: string;
let project: string;
// ADR-0111: only a folder in a Git repository takes the native writer guard. Keep the
// project itself empty inside the repository's working tree.
beforeEach(() => {
  repository = realpathSync(mkdtempSync(join(tmpdir(), "ocw-lifetime-")));
  execFileSync("git", ["init", "-q"], { cwd: repository });
  project = join(repository, "work");
  mkdirSync(project);
});
afterEach(() => {
  rmSync(repository, { recursive: true, force: true });
});

it("checks a revoked generation before the first directory mutation", async () => {
  let reads = 0;
  await expect(
    writeSessionFile(project, "created/file", {
      transferId: "pending",
      sizeBytes: 1,
      sha256: null,
      overwrite: false,
      assertCurrent: async () => {
        throw new Error("checkout_unavailable");
      },
      body: (async function* () {
        reads++;
        yield Buffer.from("a");
      })(),
    }),
  ).rejects.toThrow();
  expect(reads).toBe(0);
  expect(readdirSync(project)).toEqual([]);
});

it("rejects publication after retirement and cleans the private part before a successor", async () => {
  const lease = await reserveCheckout(project);
  const instance = Symbol();
  let current = true;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const events: string[] = [];
  try {
    await lease.arm(() => undefined, { sessionId: "writer", instance, current: () => current });
    const work = lease.withWrite(() =>
      writeSessionFile(project, "report", {
        transferId: "pending",
        sizeBytes: 1,
        sha256: null,
        overwrite: false,
        assertCurrent: lease.assertCurrent,
        body: (async function* () {
          yield Buffer.from("a");
          events.push("wrote-part");
          entered.resolve();
          await resume.promise;
        })(),
      }),
    );
    try {
      await entered.promise;
      expect(readdirSync(project)).toEqual([".ocw-upload-pending.part"]);
      current = false;
      await lease.release();
      await expect(reserveCheckout(project)).rejects.toThrow("checkout_busy");
    } finally {
      resume.resolve();
    }
    await expect(work).rejects.toThrow();
    expect(readdirSync(project)).toEqual([]);
    events.push("cleaned");
    const next = await reserveCheckout(project);
    try {
      await next.arm(() => undefined, { sessionId: "writer", instance, current: () => true });
      events.push("admitted");
      await lease.release();
      await expect(lease.withWrite(async () => events.push("stale"))).rejects.toThrow("checkout_unavailable");
      await next.assertCurrent();
      expect(events).toEqual(["wrote-part", "cleaned", "admitted"]);
    } finally {
      await next.release();
    }
  } finally {
    resume.resolve();
    await lease.release();
  }
});

it("rejects a second arm, checks its owner after awaits, and never revives a retired handle", async () => {
  const lease = await reserveCheckout(project);
  const owner = { sessionId: "writer", instance: Symbol(), current: () => true };
  try {
    await lease.arm(() => undefined, owner);
    await expect(lease.arm(() => undefined, { ...owner, instance: Symbol() })).rejects.toThrow(
      "checkout_unavailable",
    );
    const check = expect(lease.assertCurrent()).rejects.toThrow("checkout_unavailable");
    await lease.release();
    await check;
    await expect(lease.arm(() => undefined, owner)).rejects.toThrow("checkout_unavailable");
  } finally {
    await lease.release();
  }
});

// The worker detaches with or without inherited stdio. A descriptor count,
// a process group disappearing, or the adapter parent's exit cannot retire it.
const descendant = `
const fs=require("node:fs");
fs.appendFileSync("history","writer\\n");
const tick=setInterval(()=>{
 if(!fs.existsSync("allow-exit"))return;
 clearInterval(tick);
 fs.appendFileSync("history","last-write\\n");
},10);
setTimeout(()=>process.exit(1),15000).unref();
`;
const launcher = `
const fs=require("node:fs");
const {spawn}=require("node:child_process");
const child=spawn(process.execPath,["-e",${JSON.stringify(descendant)}],{detached:true,stdio:process.env.OCW_INHERIT==="1"?"inherit":"ignore"});
child.unref();
const tick=setInterval(()=>{
 if(!fs.existsSync("exit-launcher"))return;
 clearInterval(tick);
 fs.appendFileSync("history","launcher-exit\\n");
},10);
setTimeout(()=>process.exit(1),15000).unref();
`;

// A real, separate Node process has its own reservation table and native guard.
// No environment or IPC outside the disposable profile is needed.
const ownerProgram = `
import {reserveCheckout} from "./src/checkout.ts";
const cwd=process.env.OCW_FIXTURE_DIR;
const lease=await reserveCheckout(cwd);
const pending=process.env.OCW_PENDING==="1";
let wait=false;
await lease.arm(()=>{}, {sessionId:"owner",instance:Symbol(),current:()=>true,validate:async()=>{
  if(pending && wait){
    process.send("held");
    await new Promise(()=>{});
  }
}});
wait=true;
const proc=lease.spawn({command:process.execPath,args:["-e",${JSON.stringify(launcher)}],cwd,env:{HOME:cwd,OCW_INHERIT:process.env.OCW_INHERIT}});
proc.on("error",()=>process.send?.("unavailable"));
proc.stdin.end();
proc.once("exit",()=>{if(process.connected)process.send("retired");});
if(!pending) process.send("started");
`;

async function historyIncludes(line: string) {
  await vi.waitFor(
    () =>
      expect(
        existsSync(join(project, "history")) && readFileSync(join(project, "history"), "utf8").includes(line),
      ).toBe(true),
    { timeout: 5000, interval: 20 },
  );
}

async function takeOver() {
  return vi.waitFor(
    async () => {
      const next = await reserveCheckout(project);
      try {
        await next.withWrite(async () => appendFileSync(join(project, "history"), "successor\n"));
      } finally {
        await next.release();
      }
    },
    { timeout: 5000, interval: 50 },
  );
}

it.each([
  ["darwin", "arm64", true],
  ["linux", "x64", true],
  ["win32", "x64", false],
  ["freebsd", "x64", false],
  ["linux", "arm", false],
] as const)("checks native writer availability on %s/%s", (platform, arch, expected) => {
  expect(checkoutWriterSupported(platform, arch)).toBe(expected);
});

it.each(["pending", "running", "inherited"])(
  "survives owner death with a %s native launch",
  async (phase) => {
    const owner = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", ownerProgram],
      {
        cwd: join(import.meta.dirname, ".."),
        env: {
          HOME: project,
          PATH: process.env.PATH,
          OCW_FIXTURE_DIR: project,
          OCW_CHECKOUT_TEST_SPACE: process.env.OCW_CHECKOUT_TEST_SPACE,
          OCW_PENDING: phase === "pending" ? "1" : "0",
          OCW_INHERIT: phase === "inherited" ? "1" : "0",
        },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );
    const exited = new Promise<void>((done) => owner.once("exit", () => done()));
    const signal = new Promise<unknown>((done) => {
      owner.once("message", done);
      owner.once("exit", () => done("unexpected-exit"));
    });
    try {
      expect(await signal).toBe(phase === "pending" ? "held" : "started");
      if (phase !== "pending") await historyIncludes("writer");
      owner.kill("SIGKILL");
      await exited;
      if (phase !== "pending") {
        writeFileSync(join(project, "exit-launcher"), "");
        await historyIncludes("launcher-exit");
        await expect(reserveCheckout(project)).rejects.toThrow("checkout_busy");
        writeFileSync(join(project, "allow-exit"), "");
        await historyIncludes("last-write");
      }
      await takeOver();
      expect(readFileSync(join(project, "history"), "utf8")).toBe(
        phase === "pending" ? "successor\n" : "writer\nlauncher-exit\nlast-write\nsuccessor\n",
      );
    } finally {
      writeFileSync(join(project, "exit-launcher"), "");
      writeFileSync(join(project, "allow-exit"), "");
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
      await exited;
    }
  },
  20000,
);

it("requires the live checkout, instance and current path before adapter exec", async () => {
  const lease = await reserveCheckout(project);
  let current = true;
  const launch = () =>
    lease.spawn({
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      cwd: project,
      env: { HOME: project },
    });
  try {
    expect(launch).toThrow("checkout_unavailable");
    await lease.arm(() => undefined, { sessionId: "owner", instance: Symbol(), current: () => current });
    expect(() => lease.spawn({ command: process.execPath, args: [], cwd: tmpdir(), env: {} })).toThrow(
      "checkout_unavailable",
    );
    current = false;
    expect(launch).toThrow("checkout_unavailable");
    await lease.release();
    expect(launch).toThrow("checkout_unavailable");
  } finally {
    await lease.release();
  }
});

/** Runs `script` as the adapter of an armed checkout and resolves once its launcher is gone. */
async function runAdapter(script: string) {
  const lease = await reserveCheckout(project);
  const lost = vi.fn();
  await lease.arm(lost, { sessionId: "writer", instance: Symbol(), current: () => true });
  const child = lease.spawn({
    command: "/bin/sh",
    args: ["-c", script],
    cwd: project,
    env: { HOME: project, PATH: "/usr/bin:/bin" },
  });
  child.stdin.end();
  child.stdout.resume();
  child.stderr.resume();
  const exit = once(child, "exit");
  return { lease, lost, exit };
}

// Claude Code and Codex both do this in every session. On macOS `ps` and `top` are setuid root, and Node starts them as such at once. `top` stays alive long enough to be watched.
const readsProcesses = `
const {spawnSync}=require("node:child_process");
for(let i=0;i<40;i++) if(spawnSync("/bin/ps",["-ax"]).status!==0)process.exit(9);
if(process.platform==="darwin" && spawnSync("/usr/bin/top",["-l","2","-s","1","-n","1"]).status!==0)process.exit(9);
`;
it.each([
  ["children that belong to root", `'${process.execPath}' -e '${readsProcesses}' || exit 9`],
  [
    "children that end at once",
    "i=0; while [ $i -lt 60 ]; do /bin/echo & /bin/echo & (/bin/echo &) ; i=$((i+1)); done; wait",
  ],
])(
  "keeps the adapter running with %s",
  async (_name, script) => {
    const { lease, lost, exit } = await runAdapter(`${script}; echo done > finished; exit 7`);
    try {
      expect(await exit).toEqual([7, null]);
      expect(existsSync(join(project, "finished"))).toBe(true);
      expect(lost).not.toHaveBeenCalled();
    } finally {
      await lease.release();
    }
    await takeOver();
  },
  20000,
);

it("still waits for a writer left behind by a child that ended at once", async () => {
  // Each launcher forks the writer and ends in the same breath, so the writer has no parent to be found by.
  const writer = "while [ ! -f allow-exit ]; do /bin/sleep 0.05; done; echo last-write >> history";
  const { lease, exit } = await runAdapter(
    `set -m; i=0; while [ $i -lt 20 ]; do (/bin/sh -c '${writer}' >/dev/null 2>&1 </dev/null &); i=$((i+1)); done; echo launched > history; exit 0`,
  );
  try {
    await historyIncludes("launched");
    await new Promise((r) => setTimeout(r, 500));
    await lease.release();
    await expect(reserveCheckout(project)).rejects.toThrow("checkout_busy");
    writeFileSync(join(project, "allow-exit"), "");
    expect(await exit).toEqual([0, null]);
    await takeOver();
    const lines = readFileSync(join(project, "history"), "utf8").trim().split("\n");
    expect(lines.filter((l) => l === "last-write")).toHaveLength(20);
    expect(lines.at(-1)).toBe("successor");
  } finally {
    writeFileSync(join(project, "allow-exit"), "");
    await lease.release();
  }
}, 20000);

// Use known, freshly generated record names only. The cleanup below never
// scans the user's checkout namespace or deletes another lease.
async function rawOwner() {
  const output = realpathSync(mkdtempSync(join(tmpdir(), "ocw-supervisor-")));
  const build = join(import.meta.dirname, "../scripts/build-checkout.mjs");
  execFileSync(process.execPath, [build, output], { stdio: "pipe" });
  const executable = join(output, "ocw-checkout");
  const holder = spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"] });
  const nonce = () => randomUUID().replaceAll("-", "");
  const { dev, ino } = lstatSync(project, { bigint: true });
  const id = `${dev}:${ino}`;
  const request = (key: string) => [project, id, id, "N", key, ""].join("\0");
  const sponsor = nonce();
  const hello = once(holder.stdout, "data");
  holder.stdin.write(request(sponsor));
  expect(String((await hello)[0])).toMatch(/^OCW_CHECKOUT_V1:/);
  const ready = once(holder.stdout, "data");
  holder.stdin.write("D");
  expect(String((await ready)[0]).trim()).toBe("Y");
  return {
    offer(key = sponsor) {
      const child = spawn(executable, ["--writer"], { stdio: ["ignore", "ignore", "ignore", "pipe"] });
      const closed = once(child, "close");
      const control = child.stdio[3] as Duplex;
      control.on("error", () => undefined);
      const generation = nonce();
      const record = join(
        process.platform === "darwin" ? "/private/tmp" : "/tmp",
        `${process.env.OCW_CHECKOUT_TEST_SPACE}-${process.getuid!()}`,
        `lease-${generation}`,
      );
      expect(existsSync(record)).toBe(false);
      control.write(`${request(generation)}${key}\0`);
      return { child, control, closed, record, generation };
    },
    async close() {
      const closed = once(holder, "close");
      holder.stdin.end("R");
      await closed;
      rmSync(output, { force: true, recursive: true });
    },
  };
}

// Exercise the actual monitor in a private process. A child born before
// registration has no marker. Its watched process handle must still block
// release, and an unaccounted fork must never count as proof of exit.
if (process.platform === "darwin") {
  it("refuses an occupied marker and a missing inheritance, and never takes an unseen fork for an exit", () => {
    const fixture = join(project, "monitor");
    const source = `
#define OCW_CHECKOUT_BUILD "synthetic-monitor-test"
#define main checkout_main
#include "main.c"
#undef main

int main(void) {
  // Inspect a conflicting registration in a separate process. The inspection
  // itself takes a send reference and would invalidate the missing-right test.
  pid_t occupied = fork();
  if (occupied < 0) return 1;
  if (!occupied) {
    if (!prepare_monitor()) _exit(2);
    mach_port_t original = marker_port;
    _exit(prepare_monitor() || marker_port != original ? 3 : 0);
  }
  int status;
  if (waitpid(occupied, &status, 0) != occupied || !WIFEXITED(status) || WEXITSTATUS(status)) return 4;
  int barrier[2];
  if (pipe(barrier)) return 5;
  pid_t child = fork();
  if (child < 0) return 6;
  if (!child) {
    char stop;
    close(barrier[1]);
    (void)read(barrier[0], &stop, 1);
    _exit(0);
  }
  close(barrier[0]);
  if (!prepare_monitor()) return 7;
  if (begin_monitor(child) || marker_held() != 0) return 8;
  if (watch_process(child, getpid()) != 1 || active_count != 1) return 9;
  // A fork whose child is already gone is normal. It never makes the live writer look finished.
  if (quiescent(child) || !follow_fork(child) || active_count != 1 || quiescent(child)) return 10;
  // A matching pid with another start time is never the same process.
  watches[0].sec++;
  if (watch_process(child, getpid()) || active_count != 1) return 13;
  watches[0].sec--;
  close(barrier[1]);
  if (waitpid(child, &status, 0) != child || !WIFEXITED(status)) return 11;
  struct pollfd event = {queue_fd, POLLIN, 0};
  if (poll(&event, 1, 1000) != 1 || !monitor_step() || active_count) return 12;
  return 0;
}
`;
    execFileSync(
      "/usr/bin/cc",
      [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-D_DARWIN_C_SOURCE",
        "-I",
        join(import.meta.dirname, "../native/checkout"),
        "-x",
        "c",
        "-",
        "-o",
        fixture,
      ],
      { cwd: project, input: source, stdio: "pipe", timeout: 15000 },
    );
    const result = spawnSync(fixture, [], {
      cwd: project,
      env: { HOME: project },
      stdio: "pipe",
      timeout: 5000,
    });
    expect(result.status).toBe(0);
  }, 22000);
}

it("requires a matching, locked generation and never trusts a pid or reused identity", async () => {
  const parent = await rawOwner();
  try {
    const stale = parent.offer(randomUUID().replaceAll("-", ""));
    stale.control.end();
    const [code] = await stale.closed;
    expect(code).not.toBe(0);
    expect(existsSync(stale.record)).toBe(false);
    expect(readdirSync(project)).toEqual([]);
    const pending = parent.offer();
    expect(String((await once(pending.control, "data"))[0])).toBe("P");
    const duplicate = parent.offer();
    duplicate.control.end();
    expect((await duplicate.closed)[0]).not.toBe(0);
    expect(existsSync(duplicate.record)).toBe(false);
    pending.control.end();
    await pending.closed;
    expect(existsSync(pending.record)).toBe(false);
  } finally {
    await parent.close();
  }
  await takeOver();
});

it("keeps the record of a supervisor that died until its independent writer has ended", async () => {
  const parent = await rawOwner();
  const writer = parent.offer();
  let closed = false;
  try {
    expect(String((await once(writer.control, "data"))[0])).toBe("P");
    const record = lstatSync(writer.record, { bigint: true });
    const bytes = readFileSync(writer.record);
    expect(record.mode & 0o777n).toBe(0o600n);
    expect(bytes.includes(Buffer.from(writer.generation))).toBe(true);
    const data = Buffer.from(
      [
        `A${process.execPath}`,
        "A-e",
        `A${descendant}`,
        "E",
        `VHOME=${project}`,
        "VOCW_CLI_RUN=earlier",
        "",
      ].join("\0"),
    );
    const length = Buffer.alloc(4);
    length.writeUInt32LE(data.length);
    writer.control.write(Buffer.concat([length, data]));
    await historyIncludes("writer");
    writer.child.kill("SIGKILL");
    await writer.closed;
    await parent.close();
    closed = true;
    await expect(reserveCheckout(project)).rejects.toThrow("checkout_busy");
    const after = lstatSync(writer.record, { bigint: true });
    expect(
      after.dev === record.dev &&
        after.ino === record.ino &&
        after.nlink === 1n &&
        after.isFile() &&
        readFileSync(writer.record).equals(bytes),
    ).toBe(true);
    writeFileSync(join(project, "allow-exit"), "");
    await historyIncludes("last-write");
    await vi.waitFor(async () => (await reserveCheckout(project)).release(), {
      timeout: 10_000,
      interval: 500,
    });
    expect(existsSync(writer.record)).toBe(false);
  } finally {
    writeFileSync(join(project, "allow-exit"), "");
    writer.control.destroy();
    if (!closed) await parent.close();
  }
}, 20000);

it("does not deliver a signal to a retired child and waits for actual delayed exit", async () => {
  const binding = await reserveCheckout(project);
  try {
    await binding.arm(() => undefined, { sessionId: "owner", instance: Symbol(), current: () => true });
    const child = binding.spawn({
      command: process.execPath,
      cwd: project,
      args: [
        "-e",
        `process.on("SIGTERM",()=>require("node:fs").appendFileSync("history","requested\\n"));${descendant}`,
      ],
      env: { HOME: project },
    });
    const closed = once(child, "close");
    child.stdin.end();
    await historyIncludes("writer");
    child.kill("SIGTERM");
    await historyIncludes("requested");
    await binding.release();
    await expect(reserveCheckout(project)).rejects.toThrow("checkout_busy");
    writeFileSync(join(project, "allow-exit"), "");
    await closed;
    expect(child.kill("SIGKILL")).toBe(false);
    await takeOver();
    expect(readFileSync(join(project, "history"), "utf8")).toBe("writer\nrequested\nlast-write\nsuccessor\n");
  } finally {
    writeFileSync(join(project, "allow-exit"), "");
    await binding.release();
  }
}, 15000);

it.each(["write", "chmod"])("refuses to %s a moved part after an asynchronous read", async (step) => {
  const tmp = join(project, ".ocw-upload-pending.part");
  const moved = join(project, "moved");
  await expect(
    writeSessionFile(project, "output", {
      transferId: "pending",
      sizeBytes: 1,
      sha256: null,
      overwrite: false,
      body: (async function* () {
        if (step === "chmod") yield Buffer.from("a");
        renameSync(tmp, moved);
        chmodSync(moved, 0o600);
        if (step === "write") yield Buffer.from("b");
      })(),
    }),
  ).rejects.toThrow();
  expect(readFileSync(moved, "utf8")).toBe(step === "chmod" ? "a" : "");
  expect(lstatSync(moved).mode & 0o777).toBe(0o600);
  expect(readdirSync(project)).toEqual(["moved"]);
});

it("does not remove a substituted part when a transfer loses its directory", async () => {
  const part = join(project, ".ocw-upload-owned.part");
  await expect(
    writeSessionFile(project, "summary", {
      transferId: "owned",
      sizeBytes: 1,
      sha256: null,
      overwrite: false,
      body: (async function* () {
        yield Buffer.from("a");
        renameSync(part, join(project, "moved"));
        writeFileSync(part, "other");
      })(),
    }),
  ).rejects.toThrow();
  expect(existsSync(join(project, "summary"))).toBe(false);
  expect(existsSync(part) && readFileSync(part, "utf8")).toBe("other");
});

it("will not transfer native authority to another session, directory or retired generation", async () => {
  const checkout = await reserveCheckout(project);
  const options = { sessionId: "owner", cwd: project, permissionMode: "plan" as const };
  try {
    await checkout.arm(() => undefined, { sessionId: "owner", instance: Symbol(), current: () => true });
    expect(() => bindAdapter({ ...options, sessionId: "unrelated" }, checkout)).toThrow(
      "checkout_unavailable",
    );
    expect(() => bindAdapter({ ...options, cwd: tmpdir() }, checkout)).toThrow("checkout_unavailable");
    const admitted = bindAdapter({ ...options }, checkout);
    expect(adapterCheckout(admitted)).toBe(checkout);
    expect(JSON.stringify(admitted)).toBe(JSON.stringify(options));
    await checkout.release();
    expect(() => adapterCheckout(admitted)).toThrow("checkout_unavailable");
  } finally {
    await checkout.release();
  }
});

it("uses the native checkout for each Claude query and fences a retained SDK callback", async () => {
  const checkout = await reserveCheckout(project);
  const options = { sessionId: "owner", cwd: project, permissionMode: "plan" as const };
  const callbacks: Array<() => void> = [];
  const starts = vi.spyOn(checkout, "spawn");
  const runtime = new ClaudeCodeRuntime({
    claudePath: process.execPath,
    queryFn: ({ options: sdk }) => {
      const invoke = () =>
        sdk.spawnClaudeCodeProcess!({
          command: process.execPath,
          args: ["-e", 'require("node:fs").appendFileSync("history","launched\\n");process.stdin.resume()'],
          cwd: project,
          env: { HOME: project },
          signal: new AbortController().signal,
        });
      callbacks.push(invoke);
      const child = invoke();
      const done = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      const close = () => child.stdin.end();
      return {
        close,
        interrupt: async () => undefined,
        setModel: async () => undefined,
        setPermissionMode: async () => undefined,
        applyFlagSettings: async () => undefined,
        initializationResult: async () => ({ models: [] }),
        getContextUsage: async () => ({ maxTokens: 1000, model: "synthetic" }),
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              await done;
              return { done: true, value: undefined };
            },
          };
        },
      };
    },
  });
  try {
    await checkout.arm(() => undefined, { sessionId: "owner", instance: Symbol(), current: () => true });
    await runtime.start(bindAdapter(options, checkout), () => undefined);
    await historyIncludes("launched");
    expect(await runtime.retireIdle()).toBe(1);
    await checkout.waitForWriter();
    await expect(reserveCheckout(project)).rejects.toThrow("checkout_busy");
    expect(() => callbacks[0]!()).toThrow("checkout_unavailable");
    await runtime.configure("owner", { model: "synthetic" });
    await historyIncludes("launched\nlaunched");
    expect(starts).toHaveBeenCalledTimes(2);
    expect(() => callbacks[0]!()).toThrow("checkout_unavailable");
  } finally {
    for (const started of starts.mock.results) {
      if (started.type === "return") started.value.stdin.end();
    }
    await runtime.stopAll();
    await checkout.release();
  }
}, 15000);

it("keeps Codex under the same guard at app-server start and thread resume", async () => {
  const checkout = await reserveCheckout(project);
  const previous = process.env;
  const cli = join(project, "adapter");
  writeFileSync(
    cli,
    `#!${process.execPath}
const lines=require("node:readline").createInterface({input:process.stdin});
lines.on("line",line=>{
 const {id,method,params:p}=JSON.parse(line);
 if(id===undefined)return;
 const session=method==="thread/start"||method==="thread/resume";
 if(session)require("node:fs").appendFileSync("history",method+"\\n");
 const result=session?{thread:{id:"thread-1"},model:"synthetic",reasoningEffort:"medium",approvalPolicy:p.approvalPolicy,approvalsReviewer:p.approvalsReviewer,sandbox:{type:"readOnly",networkAccess:false}}:method==="turn/start"?{turn:{id:"t"}}:{};
 process.stdout.write(JSON.stringify({id,result})+"\\n");
});
`,
    { mode: 0o700 },
  );
  const guard = vi.spyOn(checkout, "spawn");
  const sandbox = new CodexSandboxProbe({ exec: async () => ({ stdout: "", stderr: "", code: 0 }) });
  const runtime = new CodexRuntime({ codexPath: cli, sandbox });
  try {
    // A refused Git writer reads the repository's revision, so Git stays reachable.
    const git = dirname(execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim());
    process.env = { HOME: project, CODEX_HOME: project, PATH: `${dirname(process.execPath)}:${git}` };
    expect(await sandbox.begin(cli)(true)).toBe(true);
    await checkout.arm(() => undefined, { sessionId: "owner", instance: Symbol(), current: () => true });
    // A resumed thread has history, so its wake-up resumes it too (a turnless one would start afresh).
    await runtime.start(
      bindAdapter(
        { sessionId: "owner", cwd: project, permissionMode: "plan", resumeRuntimeSessionId: "thread-1" },
        checkout,
      ),
      () => undefined,
    );
    await historyIncludes("thread/resume");
    expect(await runtime.retireIdle()).toBe(1);
    await checkout.waitForWriter();
    await expect(reserveCheckout(project)).rejects.toThrow("checkout_busy");
    await runtime.prompt("owner", { promptId: "next", text: "go" });
    await historyIncludes("thread/resume\nthread/resume");
    expect(guard).toHaveBeenCalledTimes(2);
  } finally {
    process.env = previous;
    await runtime.stopAll();
    await checkout.release();
  }
}, 15000);
