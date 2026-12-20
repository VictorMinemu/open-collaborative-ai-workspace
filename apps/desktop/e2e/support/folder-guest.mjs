// Standalone test fixture inside a disposable Linux guest. This file is not
// part of the daemon, the packaged desktop, or installation tooling. Its only
// outside connection is the runner-owned serial console. Never run on a host.

import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

if (
  !process.stdin.isTTY ||
  process.getuid() !== 1000 ||
  !/^NoNewPrivs:\s+1$/m.test(readFileSync("/proc/self/status", "utf8"))
)
  throw Error("No delegated terminal");
if (
  process.platform !== "linux" ||
  process.env.HOME !== "/run/ocw" ||
  process.env.OCW_HOME !== "/run/ocw/.ocw" ||
  process.env.OCW_FOLDER_SERVICE !== "1" ||
  process.env.OCW_ISOLATED_SERVER !== "1" ||
  process.env.OCW_RUNTIME_HOST !== "service" ||
  !/^CapEff:\s+0+$/m.test(readFileSync("/proc/self/status", "utf8")) ||
  !/^0::\/ocw\.service$/m.test(readFileSync("/proc/self/cgroup", "utf8")) ||
  Object.keys(networkInterfaces()).some((i) => i !== "lo")
)
  throw Error("Only an isolated Linux fixture is allowed");
const install = "/run/ocw/installed/";
const manifest = JSON.parse(readFileSync(install + "manifest.json", "utf8"));
const digest = (name) =>
  createHash("sha256")
    .update(readFileSync(install + name))
    .digest("hex");
const native = manifest.folderHelpers.find(
  (m) => m.arch === process.arch && m.platform === "linux" && m.protocol === 1,
);
if (
  !native ||
  digest("ocw-runtime.mjs") !== manifest.sha256 ||
  digest("ocw-folders") !== native.sha256 ||
  realpathSync(install + "node_modules") !== install + "node_modules" ||
  lstatSync(install + "ocw-folders").nlink !== 1 ||
  (lstatSync(install + "ocw-folders").mode & 0o7777) !== 0o555
)
  throw Error("An installed, verified service bundle is required");
process.stdin.setRawMode(true);
const sockets = new Map();
let seq = 0,
  runtime;
const send = (x) => process.stdout.write("#" + JSON.stringify(x) + "\n");
const api = createServer((connection) => {
  const id = ++seq;
  sockets.set(id, connection);
  connection.setNoDelay(true);
  connection.on("data", (data) => {
    for (let i = 0; i < data.length; i += 1536)
      send({ out: id, data: data.subarray(i, i + 1536).toString("base64") });
  });
  connection.on("error", () => connection.destroy());
  connection.on("close", () => {
    sockets.delete(id);
    send({ close: id });
  });
  send({ open: id });
});
api.listen(6390, "127.0.0.1");
await once(api, "listening");
// The signer stays in this disposable test supervisor. It cannot establish
// qualification for a platform key store or a production service manager.
const { fixtureAuthority, spawnFixtureRuntime, observeSetup } = await import("/run/ocw/fixture.mjs");
const server = "http://127.0.0.1:6390";
const authority = fixtureAuthority(server);
function daemon(...args) {
  const child = spawnFixtureRuntime(authority, {
    home: process.env.OCW_HOME,
    env: process.env,
    bundle: install + "ocw-runtime.mjs",
    cwd: install,
    args,
  });
  if (args[0] === "enroll") return child;
  const categories = [
    "connection",
    "isolated",
    "permission",
    "Error",
    "server",
    "invalid",
    "failed",
    "device",
    "catalog",
    "hello",
    "closed",
    "lost",
    "refused",
    "folder",
    "runtime",
    "ready",
    "enroll",
  ];
  for (const pipe of [child.stdout, child.stderr])
    createInterface({ input: pipe }).on("line", (line) => {
      const codes = categories.filter((x) => line.toLowerCase().includes(x.toLowerCase()));
      if (codes.length) send({ log: codes });
    });
  child.once("exit", (exit) => send({ exit, command: args[0] }));
  return child;
}
const groupsPath = "/sys/fs/cgroup/ocw.service/";
let armUntil = 0,
  partial = 0;
function armPartial() {
  if (!runtime || partial) throw Error("No fresh service");
  const child = runtime;
  armUntil = Date.now() + 45000;
  const dir = process.env.OCW_HOME + "/folder-service/copies";
  const timer = setInterval(() => {
    if (child !== runtime || Date.now() > armUntil || child.signalCode || child.exitCode !== null) {
      clearInterval(timer);
      return;
    }
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[-0-9a-f]{36}$/.test(entry.name)) continue;
        const names = readdirSync(dir + "/" + entry.name + "/work");
        if (names.length === 1 && ["move.txt", "note.txt", "remove.txt"].includes(names[0])) {
          clearInterval(timer);
          if (child.kill("SIGKILL")) partial = names.length;
          return;
        }
      }
    } catch {
      /* The private copy may still be opening. */
    }
  }, 3);
  timer.unref();
}
function evidence() {
  if (existsSync(process.env.OCW_HOME + "/device-token")) throw Error("Unexpected obsolete credential");
  const groups = readdirSync(groupsPath).filter((s) => s.startsWith("ocw-"));
  const live = groups.filter((s) =>
    /^populated 1$/m.test(readFileSync(groupsPath + s + "/cgroup.events", "utf8")),
  );
  const workers = live.reduce(
    (n, s) =>
      n +
      readFileSync(groupsPath + s + "/cgroup.procs", "utf8")
        .trim()
        .split("\n").length,
    0,
  );
  return {
    observedAt: Date.now(),
    partial,
    groups: groups.length,
    live: live.length,
    workers,
    up: runtime?.exitCode === null && !runtime?.signalCode,
  };
}
async function stop(crash = false) {
  const p = runtime;
  runtime = undefined;
  if (p && p.exitCode === null && !p.signalCode) {
    const ended = once(p, "exit");
    p.kill(crash ? "SIGKILL" : "SIGTERM");
    await ended;
  }
}
async function execute(command) {
  const { op, name } = command;
  if (op === "partial") armPartial();
  if (op === "pair") {
    if (
      !Number.isSafeInteger(command.id) ||
      command.id <= 0 ||
      !/^Studio [a-z0-9]{8}$/.test(name) ||
      runtime ||
      existsSync(process.env.OCW_HOME + "/runtime.json")
    )
      throw Error("Bad fixture");
    const pending = daemon("enroll", "--server", server, "--name", name);
    const { pairing, setupDone } = observeSetup(pending);
    try {
      const { code, checksum } = await pairing;
      send({ review: { id: command.id, code, checksum } });
      if ((await setupDone) !== 0) throw Error("Enrollment failed");
    } finally {
      if (pending.exitCode === null && !pending.signalCode) pending.kill("SIGTERM");
    }
  }
  if (op === "restart" || op === "crash") await stop(op === "crash");
  if (["restart", "crash", "pair"].includes(op)) {
    runtime = daemon("run");
    await delay(50);
  }
  if (op === "quit") {
    await stop();
    await new Promise((res) => process.stdout.write('#{"done":true}\n', res));
    process.exit(0);
  }
  if (!["restart", "crash", "pair", "status", "partial"].includes(op)) throw Error("Unknown fixture op");
  return evidence();
}
let queue = Promise.resolve();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.startsWith("#") || line.length > 8192) return;
  const v = JSON.parse(line.slice(1));
  if (v.op)
    queue = queue
      .then(() => execute(v))
      .then(
        (state) => send({ reply: v.id, state }),
        () => send({ reply: v.id, failed: true }),
      );
  else if (v.in) sockets.get(v.in)?.write(Buffer.from(v.data, "base64"));
  else if (v.close) sockets.get(v.close)?.destroy();
});
send({ bundle: manifest.sha256, helper: native.sha256 });
send({ ready: true, arch: process.arch, node: process.versions.node });
