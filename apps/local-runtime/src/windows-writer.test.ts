import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { verifyCheckoutHelper } from "./checkout.js";

const sources = join(import.meta.dirname, "../native/checkout");
const script = join(import.meta.dirname, "../scripts/build-checkout.mjs");
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function frame(data: Buffer) {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([size, data]);
}

function launch(command: string, ...args: string[]) {
  const fields = [command, ...args].map((arg) => `A${arg}`);
  fields.push("E", "VEXAMPLE=α=β");
  if (process.platform === "win32" && process.env.SystemRoot)
    fields.push(`VSystemRoot=${process.env.SystemRoot}`);
  return frame(Buffer.from([...fields, ""].join("\0")));
}

it("binds both length-prefixed Windows inputs and preserves the reviewed Unix digest", async () => {
  const { checkoutSourceDigest } = (await import(pathToFileURL(script).href)) as {
    checkoutSourceDigest(platform?: string): string;
  };
  const lease = readFileSync(join(sources, "main.c"));
  expect(checkoutSourceDigest("darwin")).toBe(sha(lease));
  expect(checkoutSourceDigest("linux")).toBe(sha(lease));
  expect(checkoutSourceDigest("win32")).not.toBe(sha(lease));
  const writer = readFileSync(join(sources, "windows.c"));
  const expected = sha(Buffer.concat([frame(lease), frame(writer)]));
  expect(checkoutSourceDigest("win32")).toBe(expected);
  expect(checkoutSourceDigest()).toBe(process.platform === "win32" ? expected : sha(lease));
});

// Compile the same bounded decoder and CRT quoting routine on Unix. This says
// nothing about Windows process creation, NTFS identities or job containment.
it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "decodes a private launch frame without interpreting commands or accepting partial fields",
  () => {
    const out = mkdtempSync(join(tmpdir(), "ocw-launch-"));
    try {
      const tool = join(out, "decode");
      const fixture = String.raw`
#include "windows.c"
static Launch launch;
int main(void) {
  if (!read_launch(stdin, &launch)) return 125;
  wchar_t line[128] = {0};
  size_t used = 0;
  if (!append_argument(line,128,&used,L"a b") ||
      !append_argument(line,128,&used,L"") ||
      !append_argument(line,128,&used,L"\\\"") ||
      !append_argument(line,128,&used,L"x\\") ||
      append_argument(line,used+1,&used,L"overflow")) return 1;
  if (launch.argc != 3 || launch.envc != 1 || strcmp(launch.argv[1],"") ||
      strcmp(launch.argv[2],"a b") || strcmp(launch.env[0],"EXAMPLE=α=β")) return 2;
  return printf("%ls",line) < 0;
}
`;
      execFileSync(
        "/usr/bin/cc",
        ["-std=c11", "-Werror", "-Wall", "-Wextra", "-I", sources, "-x", "c", "-", "-o", tool],
        { cwd: out, input: fixture, timeout: 15000, stdio: "pipe" },
      );
      const run = (input: Buffer) => spawnSync(tool, [], { input, encoding: "utf8", timeout: 5000 });
      expect(run(launch("C:\\Program Files\\worker.exe", "", "a b"))).toMatchObject({
        status: 0,
        stdout: String.raw`"a b" "" "\\\"" "x\\"`,
      });
      const exe = "AC:\\worker.exe\0";
      for (const data of [
        Buffer.alloc(4),
        Buffer.from([1, 0, 16, 0]),
        launch("C:\\worker.exe").subarray(0, -1),
        ...[
          "E\0",
          "Aworker.exe\0E\0",
          "AC:worker.exe\0E\0",
          "AC:\\worker.cmd\0E\0",
          "AC:\\cmd.exe:worker.exe\0E\0",
          exe,
          `${exe}E`,
          `${exe}\0E\0`,
          `${exe}E\0E\0`,
          `${exe}E\0V=no\0`,
          `${exe}E\0Vbad\0`,
          `${exe}E\0Aextra\0`,
          `${exe}${"A\0".repeat(8192)}E\0`,
        ].map((value) => frame(Buffer.from(value))),
      ])
        expect(run(data).status).toBe(125);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  },
  25000,
);

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "requires consistent job totals, a signalled leader and a second zero under the mutex",
  () => {
    const out = mkdtempSync(join(tmpdir(), "ocw-census-"));
    try {
      const tool = join(out, "census");
      const fixture = `
#include "windows.c"
int main(void) {
  Census state={0};
  if (observe(&state,1,1,0)!=OCCUPIED || observe(&state,3,2,1)!=OCCUPIED ||
      observe(&state,4,1,1)!=OCCUPIED || observe(&state,4,0,1)!=DRAINED) return 1;
  if (!confirmed(&state,4,0) || confirmed(&state,5,0) || confirmed(&state,4,1)) return 2;
  Census pending={0};
  if (observe(&pending,1,0,0)!=OCCUPIED || confirmed(&pending,1,0)) return 3;
  if (observe(&pending,1,0,1)!=DRAINED || !confirmed(&pending,1,0)) return 4;
  Census invalid={0};
  if (observe(&invalid,0,0,1)!=UNCERTAIN || observe(&invalid,1,2,0)!=UNCERTAIN) return 5;
  if (observe(&invalid,3,1,1)!=OCCUPIED || observe(&invalid,2,0,1)!=UNCERTAIN) return 6;
  if (observe(&invalid,3,2,1)!=UNCERTAIN || confirmed(&invalid,3,0)) return 7;
  return 0;
}
`;
      execFileSync("/usr/bin/cc", ["-std=c11", "-Werror", "-I", sources, "-x", "c", "-", "-o", tool], {
        cwd: out,
        input: fixture,
        timeout: 15000,
        stdio: "pipe",
      });
      expect(spawnSync(tool, [], { timeout: 5000 }).status).toBe(0);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  },
  22000,
);

const generation = () => randomUUID().replaceAll("-", "");
function request(directory: string, key: string) {
  const { dev, ino } = statSync(directory, { bigint: true });
  const id = `${dev}:${ino}`;
  return [directory, id, id, "N", key, ""].join("\0");
}

describe.runIf(process.platform === "win32" && process.arch === "x64")("Windows x64 on fixed NTFS", () => {
  let root: string;
  let helper: Awaited<ReturnType<typeof verifyCheckoutHelper>>;
  const pending = new Set<() => Promise<unknown>>();
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ocw-job-")));
    const metadata = JSON.parse(
      execFileSync(process.execPath, [script, root], { encoding: "utf8", timeout: 30000 }),
    );
    helper = await verifyCheckoutHelper(root, metadata);
    expect(helper.marker).toMatch(/^OCW_CHECKOUT_V1:win32:x64:/);
  }, 40000);
  afterEach(async () => {
    // A failed expectation must also close the private pipes. Never search
    // for stale records or remove anything from the user's lease directory.
    await Promise.all([...pending].map((close) => close()));
  }, 15000);
  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  function project() {
    const directory = join(root, `Folder α ${generation()}`);
    mkdirSync(directory);
    return directory;
  }
  async function own(directory: string, guard = helper) {
    const key = generation();
    const child = spawn(guard.executable, [], {
      cwd: root,
      env: { SystemRoot: process.env.SystemRoot },
      detached: true,
      windowsHide: true,
    });
    const closed = once(child, "close");
    child.stdin.on("error", () => undefined);
    const close = () => {
      if (child.stdin.writable) child.stdin.end("R");
      return closed;
    };
    pending.add(close);
    child.once("close", () => pending.delete(close));
    const hello = once(child.stdout, "data");
    child.stdin.write(request(directory, key));
    expect(String((await hello)[0]).trim()).toBe(guard.marker);
    const armed = once(child.stdout, "data");
    child.stdin.write("D");
    expect(String((await armed)[0]).trim()).toBe("Y");
    return {
      key,
      child,
      closed,
      async release() {
        expect((await close())[0]).toBe(0);
      },
    };
  }
  function writer(directory: string, key: string, guard = helper) {
    const child = spawn(guard.executable, ["--writer"], {
      cwd: root,
      env: {},
      detached: true,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const control = child.stdio[3] as Duplex;
    const closed = once(child, "close");
    const close = () => {
      control.destroy();
      return closed;
    };
    pending.add(close);
    child.once("close", () => pending.delete(close));
    let messages = "";
    control.on("data", (data) => {
      messages += String(data);
    });
    control.on("error", () => undefined);
    child.stdin.on("error", () => undefined);
    const nonce = generation();
    const ready = Promise.race([
      once(control, "data").then(
        ([data]) => String(data),
        () => "error",
      ),
      closed.then(() => "closed"),
    ]);
    control.write(`${request(directory, nonce)}${key}\0`);
    return { child, control, nonce, ready, messages: () => messages, closed };
  }
  function compare(directory: string, guard = helper) {
    const probe = spawnSync(guard.executable, [], {
      cwd: root,
      env: { SystemRoot: process.env.SystemRoot },
      windowsHide: true,
      input: `${request(directory, generation())}R`,
      encoding: "utf8",
      timeout: 7000,
    });
    expect(probe.error).toBeUndefined();
    return probe.stdout.trim();
  }
  function sentinel(directory: string, item: string) {
    return vi.waitFor(() => expect(existsSync(join(directory, item))).toBe(true), {
      timeout: 5000,
      interval: 20,
    });
  }
  const writeOnce = 'require("node:fs").appendFileSync("history","successor\\n")';
  async function restart(directory: string, oldKey: string) {
    const next = await own(directory);
    const stale = writer(directory, oldKey);
    const contenders = [writer(directory, next.key), writer(directory, next.key)];
    try {
      expect(await stale.ready).not.toBe("P");
      expect((await stale.closed)[0]).toBe(125);
      const replies = await Promise.all(contenders.map((attempt) => attempt.ready));
      expect(replies.filter((reply) => reply === "P")).toHaveLength(1);
      const child = contenders[replies.indexOf("P")]!;
      const loser = contenders.find((attempt) => attempt !== child)!;
      expect((await loser.closed)[0]).toBe(125);
      expect(loser.messages()).toBe("");
      child.control.write(launch(process.execPath, "-e", writeOnce));
      expect((await child.closed)[0]).toBe(0);
      expect(child.messages()).toBe("PQ");
    } finally {
      stale.control.destroy();
      for (const attempt of contenders) attempt.control.destroy();
      await next.release();
    }
  }
  const grandchild = `
    const fs = require("node:fs");
    fs.appendFileSync("history","child\\n");
    fs.writeFileSync("running","");
    const timer = setInterval(()=>{
      if (!fs.existsSync("finish")) return;
      clearInterval(timer);
      fs.appendFileSync("history","last\\n");
    },10);
    setTimeout(()=>process.exit(71),15000).unref();
  `;
  const leader = `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}],
      {stdio:"ignore",detached:true,windowsHide:true}).unref();
  `;
  it("runs one sponsored writer with three standard pipes and literal Unicode arguments", async () => {
    const dir = project();
    const owner = await own(dir);
    const first = writer(dir, owner.key);
    try {
      expect(await first.ready).toBe("P");
      const other = writer(dir, owner.key);
      expect(await other.ready).not.toBe("P");
      expect((await other.closed)[0]).toBe(125);
      expect(other.messages()).toBe("");
      const out = once(first.child.stdout, "data");
      const err = once(first.child.stderr, "data");
      const args = ["", "space here", 'a\\"b', "ends\\", "α & %EXAMPLE% 😀"];
      first.control.write(
        launch(
          process.execPath,
          "-e",
          `
        process.stdin.once("data", bytes => {
          require("node:fs").writeFileSync("sentinel", bytes);
          process.stdout.write(JSON.stringify(process.argv.slice(1)));
          process.stderr.write(process.env.EXAMPLE);
        });
      `,
          ...args,
        ),
      );
      first.child.stdin.end("written");
      expect((await first.closed)[0]).toBe(0);
      expect(first.messages()).toBe("PQ");
      expect(JSON.parse(String((await out)[0]))).toEqual(args);
      expect(String((await err)[0])).toBe("α=β");
      expect(readFileSync(join(dir, "sentinel"), "utf8")).toBe("written");
    } finally {
      first.control.destroy();
      await owner.release();
    }
  }, 15000);
  it("refuses an unrelated generation or physical directory before the launch barrier", async () => {
    const dir = project();
    const owner = await own(dir);
    try {
      for (const attempt of [writer(dir, generation()), writer(project(), owner.key)]) {
        expect(await attempt.ready).not.toBe("P");
        expect((await attempt.closed)[0]).toBe(125);
        expect(attempt.messages()).toBe("");
      }
      expect(existsSync(join(dir, "sentinel"))).toBe(false);
    } finally {
      await owner.release();
    }
  }, 15000);

  it("keeps the record after leader exit, across aliases, until the detached grandchild drains", async () => {
    const dir = project();
    const nested = join(dir, "inside");
    mkdirSync(nested);
    const junction = join(root, generation());
    symlinkSync(dir, junction, "junction");
    const owner = await own(dir);
    const active = writer(dir, owner.key);
    try {
      expect(await active.ready).toBe("P");
      const leaderClosed = once(active.child.stdout, "end");
      active.child.stdout.resume();
      active.control.write(launch(process.execPath, "-e", leader));
      await sentinel(dir, "running");
      await leaderClosed;
      await owner.release();
      expect(active.messages()).toBe("P");
      expect(compare(dir)).toBe("B");
      expect(compare(dir.replace("Folder α", "FOLDER α"))).toBe("B");
      expect(compare(nested)).toBe("B");
      expect(compare(junction)).toBe("X");
      expect(() => renameSync(dir, join(root, generation()))).toThrow();
      const nestedWriter = writer(dir, active.nonce);
      expect(await nestedWriter.ready).not.toBe("P");
      expect((await nestedWriter.closed)[0]).toBe(125);
      expect(nestedWriter.messages()).toBe("");
      writeFileSync(join(dir, "finish"), "");
      expect((await active.closed)[0]).toBe(0);
      expect(active.messages()).toBe("PQ");
      await restart(dir, owner.key);
      expect(readFileSync(join(dir, "history"), "utf8")).toBe("child\nlast\nsuccessor\n");
    } finally {
      active.control.destroy();
      if (owner.child.exitCode === null) await owner.release();
    }
  }, 25000);

  it.each(["T", "K", "EOF"])(
    "cancels only the owned live job on %s and permits a clean restart",
    async (stop) => {
      const dir = project();
      const owner = await own(dir);
      const active = writer(dir, owner.key);
      try {
        expect(await active.ready).toBe("P");
        active.control.write(launch(process.execPath, "-e", leader));
        await sentinel(dir, "running");
        await owner.release();
        expect(compare(dir)).toBe("B");
        if (stop === "EOF") active.control.destroy();
        else active.control.write(stop);
        await active.closed;
        expect(active.messages()).toBe(stop === "EOF" ? "P" : "PQ");
        writeFileSync(join(dir, "finish"), "");
        await restart(dir, owner.key);
        expect(readFileSync(join(dir, "history"), "utf8")).toBe("child\nsuccessor\n");
      } finally {
        active.control.destroy();
        if (owner.child.exitCode === null) await owner.release();
      }
    },
    20000,
  );

  it.each(["T", "K", "release", "empty frame"])(
    "refuses %s at the launch barrier without a first mutation",
    async (reason) => {
      const dir = project();
      const owner = await own(dir);
      const active = writer(dir, owner.key);
      try {
        expect(await active.ready).toBe("P");
        if (reason === "release") await owner.release();
        const cancel = Buffer.from(reason === "release" ? "" : reason);
        active.control.write(
          reason === "empty frame"
            ? Buffer.alloc(4)
            : Buffer.concat([launch(process.execPath, "-e", writeOnce), cancel]),
        );
        expect((await active.closed)[0]).toBe(125);
        expect(active.messages()).toBe("PQ");
        expect(existsSync(join(dir, "history"))).toBe(false);
      } finally {
        active.control.destroy();
        if (owner.child.exitCode === null) await owner.release();
      }
    },
    15000,
  );

  it("survives abrupt daemon loss with a live child and restarts only after the job drains", async () => {
    const dir = project();
    const program = `
      import {spawn} from "node:child_process";
      import {once} from "node:events";
      let json="";
      for await (const bytes of process.stdin) json+=bytes;
      const {file,offer,owner,body}=JSON.parse(json);
      const options={env:{SystemRoot:process.env.SystemRoot},detached:true,windowsHide:true};
      const lease=spawn(file,[],options);
      lease.stdin.write(owner);
      if(!String((await once(lease.stdout,"data"))[0]).startsWith("OCW_CHECKOUT_V1:"))process.exit(2);
      lease.stdin.write("D");
      if(String((await once(lease.stdout,"data"))[0]).trim()!=="Y")process.exit(3);
      const writer=spawn(file,["--writer"],{...options,stdio:["pipe","pipe","pipe","pipe"]});
      const control=writer.stdio[3];
      control.write(offer);
      if(String((await once(control,"data"))[0])!=="P")process.exit(4);
      control.write(Buffer.from(body,"base64"));
    `;
    const daemon = spawn(process.execPath, ["--input-type=module", "--eval", program], {
      cwd: root,
      env: { SystemRoot: process.env.SystemRoot },
      windowsHide: true,
    });
    const exited = once(daemon, "exit");
    const key = generation();
    try {
      daemon.stdin.end(
        JSON.stringify({
          file: helper.executable,
          owner: request(dir, key),
          offer: `${request(dir, generation())}${key}\0`,
          body: launch(process.execPath, "-e", leader).toString("base64"),
        }),
      );
      await sentinel(dir, "running");
      expect(compare(dir)).toBe("B");
      expect(daemon.kill("SIGKILL")).toBe(true);
      await exited;
      await vi.waitFor(() => expect(compare(dir)).toBe(helper.marker), { timeout: 7000, interval: 100 });
      writeFileSync(join(dir, "finish"), "");
      await restart(dir, key);
      expect(readFileSync(join(dir, "history"), "utf8")).toBe("child\nsuccessor\n");
    } finally {
      if (daemon.exitCode === null && !daemon.killed) daemon.kill("SIGKILL");
      await exited;
    }
  }, 22000);

  // Fault injection is confined to an independently compiled, disposable
  // namespace. These cases are supplemental, never installed-helper evidence.
  async function isolated(failMembership = false) {
    const fixture = project();
    const native = join(fixture, "native/checkout");
    mkdirSync(native, { recursive: true });
    mkdirSync(join(fixture, "scripts"));
    const compile = join(fixture, "scripts/build-checkout.mjs");
    copyFileSync(script, compile);
    const location = String.raw`L"%ls\\ocw-checkout-v1",local`;
    const base = readFileSync(join(sources, "main.c"), "utf8");
    expect(base).toContain(location);
    const units = fixture
      .split("")
      .map((u) => `\\x${u.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const privateLease = base
      .replace(location, String.raw`L"%ls\\ocw-checkout-v1",L"${units}"`)
      .replace("OCW-checkout-v1-%ls", `OCW-checkout-${generation()}-%ls`);
    writeFileSync(join(native, "main.c"), privateLease);
    const entry = readFileSync(join(sources, "windows.c"), "utf8");
    const failure = '#include "main.c"\n#define IsProcessInJob(...) FALSE';
    writeFileSync(
      join(native, "windows.c"),
      failMembership ? entry.replace('#include "main.c"', failure) : entry,
    );
    const metadata = JSON.parse(
      execFileSync(process.execPath, [compile, fixture], { encoding: "utf8", timeout: 30000 }),
    );
    const guard = await verifyCheckoutHelper(fixture, metadata);
    expect(guard.marker).not.toBe(helper.marker);
    const record = (key: string) => join(fixture, "ocw-checkout-v1", `lease-${key}`);
    return { guard, record };
  }
  it("produces no child effects after a failed suspended membership check", async () => {
    const dir = project();
    const { guard, record } = await isolated(true);
    const owner = await own(dir, guard);
    const active = writer(dir, owner.key, guard);
    try {
      expect(await active.ready).toBe("P");
      expect(existsSync(record(active.nonce))).toBe(true);
      active.control.write(launch(process.execPath, "-e", writeOnce));
      expect((await active.closed)[0]).toBe(125);
      expect(existsSync(join(dir, "history"))).toBe(false);
    } finally {
      active.control.destroy();
      await owner.release();
    }
  }, 45000);
  it("blocks replay of an unlocked sponsor even with the same valid nonce and identity", async () => {
    const dir = project();
    const { guard, record } = await isolated();
    const owner = await own(dir, guard);
    expect(existsSync(record(owner.key))).toBe(true);
    expect(owner.child.kill("SIGKILL")).toBe(true);
    await owner.closed;
    const replay = writer(dir, owner.key, guard);
    expect(await replay.ready).not.toBe("P");
    expect((await replay.closed)[0]).toBe(125);
    expect(replay.messages()).toBe("");
    expect(compare(dir, guard)).toBe("B");
  }, 45000);
  it("keeps the exact unresolved record after supervisor death and refuses damaged restart", async () => {
    const dir = project();
    const { guard, record } = await isolated();
    const owner = await own(dir, guard);
    const active = writer(dir, owner.key, guard);
    try {
      expect(await active.ready).toBe("P");
      const path = record(active.nonce);
      const original = statSync(path, { bigint: true });
      const bytes = readFileSync(path);
      expect(bytes.includes(Buffer.from(active.nonce))).toBe(true);
      active.control.write(launch(process.execPath, "-e", leader));
      await sentinel(dir, "running");
      expect(() => renameSync(path, join(root, generation()))).toThrow();
      expect(active.child.kill("SIGKILL")).toBe(true);
      await active.closed;
      expect(active.messages()).toBe("P");
      await owner.release();
      expect(compare(dir, guard)).toBe("B");
      expect(statSync(path, { bigint: true }).ino).toBe(original.ino);
      expect(readFileSync(path)).toEqual(bytes);
      writeFileSync(path, bytes.subarray(1));
      expect(compare(dir, guard)).toBe("X");
      expect(readFileSync(join(dir, "history"), "utf8")).toBe("child\n");
    } finally {
      active.control.destroy();
      if (owner.child.exitCode === null) await owner.release();
    }
  }, 45000);
});
