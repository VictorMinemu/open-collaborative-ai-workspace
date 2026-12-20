import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rmdir,
  statfs,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FOLDER_LIMITS, Id } from "@ocw/contracts";
import { FolderFault } from "./native.js";
import { privateDirectory } from "./state.js";

const launcher = "/usr/bin/bwrap";
const groupRoot = "/sys/fs/cgroup";
function assertHost(ok: unknown): asserts ok {
  if (!ok) throw new FolderFault("unsupported");
}
/** Unprivileged service account, never a login slice or an enclosing
 * delegation. The daemon does not create, configure or enable controllers. */
export async function delegatedRoot() {
  if (process.platform !== "linux" || !process.getuid?.() || process.geteuid?.() !== process.getuid())
    return null;
  if (process.getgroups?.().some((g) => g !== process.getgid?.())) return null;
  const status = await readFile("/proc/self/status", "utf8");
  if (!/^NoNewPrivs:\s+1$/m.test(status) || !/^CapEff:\s+0+$/m.test(status)) return null;
  const group = (await readFile("/proc/self/cgroup", "utf8")).trim().match(/^0::\/(.+\.service)$/)?.[1];
  if (!group || group.split("/").some((x) => !x || x === ".." || x === ".")) return null;
  const dir = join(groupRoot, group);
  if ((await realpath(dir)) !== dir) return null;
  const st = await lstat(dir);
  if (st.uid !== process.getuid() || !st.isDirectory()) return null;
  await access(join(dir, "cgroup.subtree_control"), constants.W_OK);
  return dir;
}

async function groupPath(id: string, create = false) {
  const parent = await delegatedRoot();
  assertHost(parent);
  const path = join(parent, "ocw-" + Id.parse(id));
  if (create) await mkdir(path, { mode: 0o700 });
  const st = await lstat(path);
  assertHost(st.isDirectory() && st.uid === process.getuid?.() && (await realpath(path)) === path);
  await access(join(path, "cgroup.kill"), constants.W_OK);
  return path;
}
export async function folderGroupEmpty(dir: string) {
  return /^populated 0$/m.test(await readFile(join(dir, "cgroup.events"), "utf8"));
}
/** The only kill target is our child of the service's own delegation.
 * Missing, recreated or unreadable process state is never inferred empty. */
export async function stopFolderGroup(id: string, identity?: string) {
  try {
    const path = await groupPath(id);
    if (identity !== undefined && (await fileIdentity(path)) !== identity) return false;
    await writeFile(join(path, "cgroup.kill"), "1");
    for (let i = 0; i < 100; i++) {
      if (await folderGroupEmpty(path)) return true;
      await delay(20);
    }
  } catch {
    return false;
  }
  return false;
}
async function fileIdentity(path: string) {
  const s = await lstat(path, { bigint: true });
  return [s.dev, s.ino, s.ctimeNs, s.size].join(".");
}
export async function trustedExecutable(name: string) {
  const binary = await realpath(name);
  const stat = await lstat(binary);
  assertHost(stat.isFile() && stat.uid === 0 && (stat.mode & 0o6022) === 0 && (stat.mode & 0o111) !== 0);
  for (let dir = dirname(binary); dir !== "/"; dir = dirname(dir)) {
    const entry = await lstat(dir);
    assertHost(entry.isDirectory() && entry.uid === 0 && (entry.mode & 0o022) === 0);
  }
  return binary;
}
const paths = [
  "libdl.so.2",
  "libm.so.6",
  "libc.so.6",
  "libpthread.so.0",
  "libstdc++.so.6",
  "libgcc_s.so.1",
  "libresolv.so.2",
  "libutil.so.1",
  "libatomic.so.1",
  "librt.so.1",
  "libz.so.1",
];
async function runtimeLibraries() {
  const arm = process.arch === "arm64";
  assertHost(arm || process.arch === "x64");
  const loader = arm ? "/lib/ld-linux-aarch64.so.1" : "/lib64/ld-linux-x86-64.so.2";
  const prefix = arm ? "/lib/aarch64-linux-gnu/" : "/lib/x86_64-linux-gnu/";
  const out: string[] = [];
  for (const dest of [loader, ...paths.map((name) => prefix + name)]) {
    const src = await realpath(dest).catch(() => null);
    if (!src) continue;
    const s = await lstat(src);
    assertHost(s.isFile() && s.uid === 0 && (s.mode & 0o022) === 0);
    out.push("--ro-bind", src, dest);
  }
  return out;
}

export interface GenerationGroup {
  path: string;
  id: string;
  identity: string;
}
export interface LinuxMount {
  work: string;
  /** Only local paths opened and verified by this daemon. No mount parameters
   * or executable ever originate from a session or adapter. */
  runner?: { bundle: string; dependencies: string; cli: string; socket: string; skills?: string };
}
export interface KernelEvidence {
  privateUid: true;
  privateNetwork: true;
  namespace: true;
  boundBytes: number;
  originalSeparated: true;
  quiescent: true;
}
/** Join before loading the runtime or running any untrusted input. The
 * launcher's one release byte is sent AFTER join and a fresh fence check.
 * If Stop kills an empty group during spawn the late child is never armed. */
const enter = String.raw`
const fs=require("node:fs");
const [group,...args]=process.argv.slice(1);
fs.writeFileSync(group+"/cgroup.procs","0");
if(!fs.readFileSync(group+"/cgroup.procs","utf8").split("\n").includes(String(process.pid)))process.exit(71);
fs.writeSync(3,"R");
const ok=Buffer.alloc(1);
if(fs.readSync(3,ok,0,1,null)!==1||ok[0]!==49)process.exit(72);
fs.closeSync(3);
process.execve("/usr/bin/bwrap",["/usr/bin/bwrap",...args],{});
`;

export class LinuxFolderKernel {
  private constructor(
    private common: string[],
    readonly network: string,
    readonly boundBytes: number,
  ) {}
  static async check(home: string) {
    assertHost(process.platform === "linux" && (await delegatedRoot()));
    const dir = await privateDirectory(home);
    const fs = await statfs(dir);
    const bytes = fs.blocks * fs.bsize;
    // Require an actual bounded volume. Free-space checks alone cannot
    // contain a runaway process, nor can the file scanner after Stop.
    assertHost(bytes >= 64 * 1024 * 1024 && bytes <= FOLDER_LIMITS.capacity);
    assertHost((await trustedExecutable(launcher)) === launcher);
    const node = await trustedExecutable(process.execPath);
    const network = await readlink("/proc/self/ns/net");
    const common = [
      "--unshare-user",
      "--unshare-pid",
      "--unshare-uts",
      "--unshare-ipc",
      "--unshare-net",
      "--unshare-cgroup",
      "--disable-userns",
      "--die-with-parent",
      "--new-session",
      "--uid",
      "65534",
      "--gid",
      "65534",
      "--clearenv",
      "--cap-drop",
      "ALL",
      ...(await runtimeLibraries()),
      "--ro-bind",
      node,
      "/usr/bin/node",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--size",
      "16777216",
      "--tmpfs",
      "/tmp",
      "--size",
      "16777216",
      "--tmpfs",
      "/home",
      "--dir",
      "/home/worker",
      "--setenv",
      "PATH",
      "/usr/bin",
      "--setenv",
      "HOME",
      "/home/worker",
      "--setenv",
      "TMPDIR",
      "/tmp",
      "--setenv",
      "LANG",
      "C.UTF-8",
      "--setenv",
      "OCW_PARENT_NETWORK",
      network,
    ];
    return new LinuxFolderKernel(common, network, bytes);
  }
  async create(id: string): Promise<GenerationGroup> {
    const path = await groupPath(id, true);
    assertHost(await folderGroupEmpty(path));
    return { path, id, identity: await fileIdentity(path) };
  }
  async stop(group: GenerationGroup) {
    return stopFolderGroup(group.id, group.identity);
  }
  async spawn(
    group: GenerationGroup,
    mount: LinuxMount,
    check: () => Promise<void>,
    probe?: { kind: "write" | "sibling" | "ordinary"; denied: string[] },
  ) {
    const { work, runner } = mount;
    assertHost(!!runner !== !!probe);
    assertHost(
      group.path === (await groupPath(group.id)) && (await fileIdentity(group.path)) === group.identity,
    );
    assertHost((await realpath(work)) === work && (await lstat(work)).isDirectory());
    const args = [...this.common, "--bind", work, "/work", "--chdir", "/work"];
    if (runner) {
      args.push(
        "--ro-bind",
        runner.bundle,
        "/runner/main.mjs",
        "--ro-bind",
        runner.dependencies,
        "/runner/node_modules",
        "--ro-bind",
        runner.cli,
        "/usr/bin/adapter",
        "--ro-bind",
        runner.socket,
        "/run/relay",
      );
      if (runner.skills) args.push("--ro-bind", runner.skills, "/skills");
    }
    args.push("--remount-ro", "/", "--", "/usr/bin/node", "--no-warnings");
    if (probe) args.push("-e", probeCode, JSON.stringify(probe));
    else args.push("/runner/main.mjs", "folder-adapter");
    await check();
    const child = spawn(process.execPath, ["--no-warnings", "-e", enter, group.path, ...args], {
      cwd: "/",
      env: {},
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    const gate = child.stdio[3];
    child.on("error", () => {});
    try {
      assertHost(gate && "write" in gate);
      gate.on("error", () => {});
      const signal = AbortSignal.timeout(5000);
      const [byte] = await once(gate, "data", { signal });
      assertHost(Buffer.isBuffer(byte) && byte.toString() === "R" && !(await folderGroupEmpty(group.path)));
      await check();
      assertHost((await fileIdentity(group.path)) === group.identity);
      gate.end("1");
      return child;
    } catch (e) {
      gate?.destroy();
      await this.stop(group);
      throw e;
    }
  }
}

const probeCode = String.raw`
const fs=require("node:fs"),assert=require("node:assert/strict"),{spawn}=require("node:child_process");
const p=JSON.parse(process.argv[1]);
assert.equal(process.getuid(),65534);
assert.notEqual(fs.readlinkSync("/proc/self/ns/net"),process.env.OCW_PARENT_NETWORK);
assert.ok(/^CapEff:\s+0+$/m.test(fs.readFileSync("/proc/self/status","utf8")));
assert.equal(process.env.AWS_SECRET_ACCESS_KEY,undefined);
for(const path of p.denied)assert(!fs.existsSync(path));
assert.throws(()=>fs.writeFileSync("/host-file","private"));
assert.throws(()=>fs.writeFileSync("/usr/bin/disallowed","private"));
if(p.kind==="write"){
 fs.writeFileSync("/work/edit","private",{flag:"wx"});
 const code="const fs=require('node:fs');let fd=fs.openSync('/work/edit','a');fs.writeSync(fd,'-open');fs.writeSync(1,'READY');setInterval(()=>{},1000)";
 const sub=spawn("/usr/bin/node",["-e",code],{detached:true,stdio:["ignore",1,2]});
 sub.unref();setInterval(()=>{},1000);
}else{
 assert.equal(fs.existsSync("/work/edit"),false);
 fs.writeFileSync("/work/side",p.kind,{flag:"wx"});
 process.stdout.write("READY");
}
`;
async function ready(child: ChildProcessWithoutNullStreams) {
  const signal = AbortSignal.timeout(5000);
  const go = once(child.stdout, "data", { signal });
  const end = once(child, "exit", { signal }).then(() => {
    throw new FolderFault("unsupported");
  });
  child.stderr.resume();
  const [message] = await Promise.race([go, end]);
  assertHost(Buffer.isBuffer(message) && message.toString() === "READY");
}

/** Real, independent generation probes. These controls qualify only the
 * kernel. Each runtime must still complete its own isolated startup. */
export async function qualifyFolderKernel(home: string) {
  const kernel = await LinuxFolderKernel.check(home);
  const base = await mkdtemp(join(home, "probe-"));
  const first = await privateDirectory(join(base, "generation"));
  const original = join(base, "recovery");
  await writeFile(original, "recovery", { flag: "wx", mode: 0o600 });
  const denied = [
    first,
    original,
    join(base, "sibling"),
    "/run/docker.sock",
    "/sys/fs/cgroup",
    "/root",
    "/etc/passwd",
    home,
  ];
  const group = await kernel.create(randomUUID());
  const check = async () => {};
  try {
    const child = await kernel.spawn(group, { work: first }, check, { kind: "write", denied });
    await ready(child);
    assertHost((await readFile(join(first, "edit"), "utf8")) === "private-open");
    for (const kind of ["sibling", "ordinary"] as const) {
      const other = await kernel.create(randomUUID());
      const work = await privateDirectory(join(base, kind));
      try {
        const second = await kernel.spawn(other, { work }, check, { kind, denied });
        await ready(second);
        assertHost((await readFile(join(work, "side"), "utf8")) === kind);
      } finally {
        assertHost(await kernel.stop(other));
        await rmdir(other.path);
      }
    }
    assertHost(!(await folderGroupEmpty(group.path)) && (await kernel.stop(group)));
    assertHost((await readFile(original, "utf8")) === "recovery" && (await folderGroupEmpty(group.path)));
    const evidence: KernelEvidence = {
      privateUid: true,
      privateNetwork: true,
      namespace: true,
      boundBytes: kernel.boundBytes,
      originalSeparated: true,
      quiescent: true,
    };
    return { kernel, evidence };
  } finally {
    if (await kernel.stop(group)) await rmdir(group.path);
  }
}
