// Only the independently provisioned SELinux qualification host can issue a
// protected process. The public checks below are also exercised on synthetic
// observations. The entry point has no way to supply observations or a policy.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { RUNTIME_BUNDLE_FILE, RUNTIME_EXTERNAL_LOCK_FILE } from "@ocw/contracts";
import { z } from "zod";
import { installation } from "../control-secret.js";
import { type ServiceKeyContext, ServiceKeyContextSchema, serviceHostProfile } from "../device-key-store.js";
import type { ProtectedRelease } from "../maintenance/supervision.js";
import type { LinuxDeviceCustody, LinuxDeviceOperation } from "./linux-device-provider.js";

const failure = () => new Error("Protected service qualification unavailable");
function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw failure();
}
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const hexadecimal = z.string().regex(/^[0-9a-f]{64}$/);
const manifest = "/etc/ocw-runtime/qualification.json";
const base = "/opt/ocw-runtime/releases";
const policy = "/sys/fs/selinux";
const nodeFlag = "--no-global-search-paths";
export const linuxDomains = Object.freeze({
  supervisor: "system_u:system_r:ocw_service_supervisor_t:s0",
  client: "system_u:system_r:ocw_service_cli_t:s0",
  coding: "system_u:system_r:ocw_session_t:s0",
});
const Qualification = z.strictObject({
  version: z.literal(1),
  context: ServiceKeyContextSchema,
  installationId: z.uuid(),
  scope: hexadecimal,
  generation: z.int().positive(),
  closureSha256: hexadecimal,
  sha256: hexadecimal,
  policySha256: hexadecimal,
  libraries: z.array(z.strictObject({ path: z.string().max(1024), sha256: hexadecimal })).max(256),
});
type Qualification = z.infer<typeof Qualification>;
function relativePath(name: string) {
  return (
    name.length > 0 &&
    name.length <= 2048 &&
    name.split("/").every((part) => part !== "." && part !== ".." && part.length > 0 && !/\p{Cc}/u.test(part))
  );
}

export function parseLinuxQualification(input: unknown) {
  const record = Qualification.parse(input);
  const { context, libraries } = record;
  requireMatch(
    context.manager === "systemd-system" &&
      context.clientId === "ocw-runtime" &&
      context.origin.startsWith("https://") &&
      new URL(context.origin).origin === context.origin,
  );
  const paths = new Set<string>();
  for (const { path } of libraries) {
    requireMatch(/^\/usr\/lib(?:64)?\//.test(path) && relativePath(path.slice(1)) && !paths.has(path));
    paths.add(path);
  }
  return record;
}

function invocations({ origin, account }: ServiceKeyContext) {
  const enrollment = ["enroll", "--server", origin];
  return {
    run: ["run"],
    provision: ["version"],
    setup: ["setup", "--server", origin, "--service", "system", "--user-name", account, "--yes"],
    enroll: enrollment,
    rotate: [...enrollment, "--rotate-key"],
    recover: [...enrollment, "--replace-lost-key"],
    status: ["status"],
    inspect: ["service", "status", "--system"],
    doctor: ["doctor", "--json"],
    install: ["service", "install", "--system", "--user-name", account],
  };
}
export type ServiceOperation = keyof ReturnType<typeof invocations>;
function issuedUnit(command: ServiceOperation) {
  return command === "run" ? "ocw-runtime.service" : `ocw-runtime-${command}.service`;
}
export function commandForUnit(
  unit: string,
  args: readonly string[],
  context: ServiceKeyContext,
): ServiceOperation {
  const issued = invocations(context);
  for (const command of Object.keys(issued) as ServiceOperation[]) {
    if (issuedUnit(command) === unit && isDeepStrictEqual(issued[command], args)) return command;
  }
  throw failure();
}
const inspectActions = ["attest", "read", "keyStatus", "authorize", "open"] as const;
const manage = [...inspectActions, "readControl", "authorizeControl"] as const;
const enroll = [...manage, "create", "replace"] as const;
const access: Record<ServiceOperation, readonly LinuxDeviceOperation[]> = {
  provision: ["bootstrap"],
  run: [...manage, "replaceControl", "signExchange", "signSocket"],
  setup: [...enroll, "signEnrollment"],
  enroll: [...enroll, "signEnrollment"],
  rotate: [...enroll, "signRotation"],
  recover: [...enroll, "signRecovery"],
  doctor: manage,
  inspect: manage,
  status: ["attest", "readControl", "authorizeControl"],
  install: manage,
};
export function allowedServiceOperation(command: ServiceOperation, operation: LinuxDeviceOperation) {
  return Object.hasOwn(access, command) && access[command].includes(operation);
}

export interface ProcessEvidence {
  pid: number;
  ppid: number;
  start: string;
  domain: string;
  uid: number;
  unit: string;
  exe: string;
  cwd: string;
  argv: string[];
  enforcing: boolean;
  policySha256: string;
  scope: string;
}
type Identity = Pick<ProcessEvidence, "pid" | "start">;
type Role = "supervisor" | "client";
const directory = (release: Qualification) => join(base, release.closureSha256);
function executable(release: Qualification, role: Role) {
  return join(directory(release), role === "supervisor" ? "supervisor-node" : "node");
}
export function approvedPeer(
  release: Qualification,
  processInfo: ProcessEvidence,
  args: readonly string[],
  role: Role,
  parent: number,
  pinned?: Identity,
): boolean {
  try {
    const p = processInfo;
    commandForUnit(p.unit, args, release.context);
    return (
      p.enforcing &&
      p.domain === linuxDomains[role] &&
      p.policySha256 === release.policySha256 &&
      p.scope === release.scope &&
      p.uid === release.context.uid &&
      Number.isSafeInteger(p.pid) &&
      p.pid > 1 &&
      p.ppid === parent &&
      (role === "supervisor" ? parent === 1 : parent > 1) &&
      /^[1-9]\d*$/.test(p.start) &&
      (!pinned || (pinned.pid === p.pid && pinned.start === p.start)) &&
      p.cwd === directory(release) &&
      p.exe === executable(release, role) &&
      isDeepStrictEqual(p.argv, [p.exe, nodeFlag, join(p.cwd, RUNTIME_BUNDLE_FILE), ...args])
    );
  } catch {
    return false;
  }
}

type FileEntry = { path: string; mode: number; sha256: string };
export function closureDigest(entries: readonly FileEntry[]) {
  const digest = createHash("sha256").update("ocw.system-release.v1\0");
  let previous: string | undefined;
  requireMatch(entries.length);
  for (const item of [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    requireMatch(
      relativePath(item.path) &&
        item.path !== previous &&
        [0o444, 0o555].includes(item.mode) &&
        hexadecimal.safeParse(item.sha256).success,
    );
    digest.update(JSON.stringify([item.path, item.mode, item.sha256])).update("\n");
    previous = item.path;
  }
  return digest.digest("hex");
}

// The complete release is a separate immutable image. A read-only bind of
// a mutable filesystem or a child mount hiding a dependency does not qualify.
export function validateReleaseMount(info: string, root: string) {
  let id: string | undefined;
  for (const line of info.split("\n")) {
    const fields = line.split(" ");
    const mount = fields[4];
    if (!mount) continue;
    requireMatch(!mount.startsWith(`${root}/`));
    if (mount !== root) continue;
    const split = fields.indexOf("-");
    const flags = fields[5]?.split(",") ?? [];
    requireMatch(
      !id &&
        fields[3] === "/" &&
        split >= 6 &&
        /^(erofs|squashfs)$/.test(fields[split + 1] ?? "") &&
        ["ro", "nosuid", "nodev"].every((flag) => flags.includes(flag)) &&
        !flags.includes("noexec") &&
        !flags.includes("rw") &&
        fields[split + 3]?.split(",").includes("ro"),
    );
    id = fields[0];
  }
  requireMatch(id && /^[1-9]\d*$/.test(id));
  return id;
}

function trustedPath(path: string, kind: "file" | "directory") {
  requireMatch(path.startsWith("/") && realpathSync.native(path) === path);
  for (let check = path; ; check = dirname(check)) {
    const info = lstatSync(check);
    requireMatch(
      info.uid === 0 &&
        !(info.mode & 0o7022) &&
        (check === path && kind === "file" ? info.isFile() && info.nlink === 1 : info.isDirectory()),
    );
    if (check === "/") return;
  }
}
function digestFile(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const prior = fstatSync(fd, { bigint: true });
    requireMatch(
      prior.isFile() && prior.nlink === 1n && prior.uid === 0n && prior.size <= 512n * 1024n * 1024n,
    );
    const state = createHash("sha256");
    const buf = Buffer.allocUnsafe(128 * 1024);
    let read = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      read += n;
      requireMatch(BigInt(read) <= prior.size);
      state.update(buf.subarray(0, n));
    }
    const after = lstatSync(path, { bigint: true });
    requireMatch(
      BigInt(read) === prior.size &&
        prior.dev === after.dev &&
        prior.ino === after.ino &&
        prior.ctimeNs === after.ctimeNs,
    );
    return state.digest("hex");
  } finally {
    closeSync(fd);
  }
}
function measure(release: Qualification) {
  const root = directory(release);
  trustedPath(root, "directory");
  const rows: FileEntry[] = [];
  function walk(path: string, depth: number) {
    requireMatch(depth < 64);
    for (const name of readdirSync(path, { encoding: "buffer" })) {
      const next = join(path, name.toString());
      requireMatch(name.equals(Buffer.from(basename(next))) && rows.length < 100000);
      const file = lstatSync(next);
      requireMatch(file.uid === 0 && [0o444, 0o555].includes(file.mode & 0o7777));
      if (file.isDirectory()) {
        requireMatch((file.mode & 0o7777) === 0o555);
        walk(next, depth + 1);
      } else {
        requireMatch(file.isFile() && file.nlink === 1);
        rows.push({ path: next.slice(root.length + 1), mode: file.mode & 0o7777, sha256: digestFile(next) });
      }
    }
  }
  walk(root, 0);
  requireMatch(closureDigest(rows) === release.closureSha256);
  const entries = new Map(rows.map((row) => [row.path, row]));
  requireMatch(entries.get(RUNTIME_BUNDLE_FILE)?.sha256 === release.sha256);
  for (const name of ["node", "supervisor-node", "ocw-checkout"])
    requireMatch(entries.get(name)?.mode === 0o555);
  for (const name of ["package.json", RUNTIME_EXTERNAL_LOCK_FILE]) requireMatch(entries.has(name));
  // No parent package boundary or dependency set may influence module resolution.
  for (let p = dirname(root); ; p = dirname(p)) {
    for (const name of ["package.json", "node_modules"])
      requireMatch(lstatSync(join(p, name), { throwIfNoEntry: false }) === undefined);
    if (p === "/") break;
  }
  return entries;
}

function readProfile() {
  trustedPath(manifest, "file");
  const file = lstatSync(manifest);
  requireMatch(file.size > 0 && file.size <= 64 * 1024);
  const bytes = readFileSync(manifest);
  requireMatch(file.size === bytes.length);
  return { release: parseLinuxQualification(JSON.parse(bytes.toString("utf8"))), digest: hash(bytes) };
}

function readDomain(pid: number) {
  // sysfs and procfs are supplied by the independently managed unit. Unsupported
  // hosts can continue to use the ordinary daemon, without any provider.
  const prefix = `/proc/${pid}/attr`;
  const named = `${prefix}/selinux/current`;
  const file = lstatSync(named, { throwIfNoEntry: false }) ? named : `${prefix}/current`;
  return readFileSync(file, "utf8").replace(/\0?\n?$/u, "");
}
function readIdentity(pid: number) {
  const fields = readFileSync(`/proc/${pid}/stat`, "utf8");
  const tail = fields.slice(fields.lastIndexOf(")") + 2).split(" ");
  const start = tail[19];
  requireMatch(fields.startsWith(`${pid} (`) && start && /^[1-9]\d*$/.test(start));
  return { pid, start };
}
function systemUnit(pid: number) {
  const group = readFileSync(`/proc/${pid}/cgroup`, "utf8");
  const unit = /^0::\/system\.slice\/(ocw-runtime(?:-[a-z]+)?\.service)\n$/u.exec(group)?.[1];
  requireMatch(unit);
  return unit;
}
function enforcing() {
  return readFileSync(`${policy}/enforce`, "utf8").trim() === "1";
}
function approvedMounts() {
  const info = readFileSync("/proc/self/mountinfo", "utf8");
  for (const [mount, type] of [
    ["/proc", "proc"],
    [policy, "selinuxfs"],
  ] as const) {
    const lines = info.split("\n").filter((l) => l.split(" ")[4] === mount);
    requireMatch(lines.length === 1 && lines[0]?.includes(` - ${type} `));
  }
  return info;
}
function environment(root: string, home: string): NodeJS.ProcessEnv {
  return { HOME: root, PATH: "/usr/bin:/bin", OCW_HOME: home, OCW_RUNTIME_HOST: "service" };
}
function validateEnvironment(role: Role, root: string, home: string, unit: string) {
  const minimal = environment(root, home);
  const manager = role === "supervisor";
  for (const [k, v] of Object.entries(process.env)) {
    if (Object.hasOwn(minimal, k)) requireMatch(minimal[k] === v);
    else
      requireMatch(
        manager &&
          [
            "USER",
            "LOGNAME",
            "SHELL",
            "LANG",
            "INVOCATION_ID",
            "SYSTEMD_EXEC_PID",
            "JOURNAL_STREAM",
            "CREDENTIALS_DIRECTORY",
            "MEMORY_PRESSURE_WATCH",
            "MEMORY_PRESSURE_WRITE",
          ].includes(k),
      );
  }
  requireMatch(
    process.env.PATH === minimal.PATH &&
      process.env.HOME === root &&
      process.env.OCW_RUNTIME_HOST === "service",
  );
  if (manager) requireMatch(process.env.CREDENTIALS_DIRECTORY === `/run/credentials/${unit}`);
}
function readProcess(pid: number, scope: string, policySha256: string): ProcessEvidence {
  const identity = readIdentity(pid);
  const root = `/proc/${pid}`;
  const status = readFileSync(`${root}/status`, "utf8");
  const ids = /^Uid:[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)$/m.exec(status);
  const uid = Number(ids?.[1]);
  requireMatch(
    ids &&
      uid > 0 &&
      ids.slice(1).every((id) => Number(id) === uid) &&
      /^TracerPid:\s+0$/m.test(status) &&
      /^NoNewPrivs:\s+1$/m.test(status),
  );
  for (const caps of ["CapInh", "CapPrm", "CapEff", "CapAmb"])
    requireMatch(new RegExp(`^${caps}:\\s+0+$`, "m").test(status));
  const ppid = Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]);
  const args = readFileSync(`${root}/cmdline`, "utf8");
  requireMatch(args.endsWith("\0") && args.length < 16384);
  return {
    ...identity,
    uid,
    ppid,
    unit: systemUnit(pid),
    argv: args.slice(0, -1).split("\0"),
    domain: readDomain(pid),
    cwd: readlinkSync(`${root}/cwd`),
    exe: readlinkSync(`${root}/exe`),
    enforcing: enforcing(),
    policySha256,
    scope,
  };
}

// File-backed executable mappings must refer to the verified image or an
// exact, administrator-pinned loader. Executable anonymous memory is V8's JIT.
function libraryCheck(release: Qualification, files: ReadonlyMap<string, FileEntry>) {
  const root = `${directory(release)}/`;
  const loaded = new Map<string, string>();
  for (const lib of release.libraries) {
    trustedPath(lib.path, "file");
    const s = lstatSync(lib.path, { bigint: true });
    requireMatch(digestFile(lib.path) === lib.sha256);
    loaded.set(lib.path, `${s.dev}:${s.ino}:${s.ctimeNs}`);
  }
  return (pid: number) => {
    for (const line of readFileSync(`/proc/${pid}/maps`, "utf8").split("\n")) {
      if (!line) continue;
      const fields = /^\S+\s+(\S+)\s+\S+\s+([\da-f]+):([\da-f]+)\s+(\d+)\s*(.*)$/i.exec(line);
      requireMatch(fields);
      const [, permissions, major, minor, ino, path] = fields;
      if (!permissions?.includes("x") || !path || path === "[vdso]" || path === "[vsyscall]") continue;
      requireMatch(path.startsWith("/") && major && minor && ino);
      const s = lstatSync(path, { bigint: true });
      const maj = BigInt(`0x${major}`),
        min = BigInt(`0x${minor}`);
      const dev = (min & 255n) | ((maj & 4095n) << 8n) | ((min & ~255n) << 12n) | ((maj & ~4095n) << 32n);
      requireMatch(s.dev === dev && s.ino === BigInt(ino) && s.uid === 0n && s.isFile());
      if (path.startsWith(root)) requireMatch(files.has(path.slice(root.length)));
      else requireMatch(loaded.get(path) === `${s.dev}:${s.ino}:${s.ctimeNs}`);
    }
  };
}

export interface LinuxServiceLaunch extends ProtectedRelease {
  readonly role: Role;
  readonly command: ServiceOperation;
  readonly unit: string;
  readonly context: ServiceKeyContext;
  readonly supervisor: string;
  readonly node: string;
  readonly args: readonly string[];
  readonly policySha256: string;
  readonly childEnvironment: NodeJS.ProcessEnv;
  /** Only the supervisor can create this check for its one issued client. */
  bindChild(pid: number): () => boolean;
}

function inspect(role: Role, argv: readonly string[]): LinuxServiceLaunch {
  const { release, digest } = readProfile();
  const { context, installationId, generation, sha256, closureSha256, policySha256 } = release;
  const account = userInfo();
  requireMatch(
    account.uid === context.uid &&
      account.username === context.account &&
      process.geteuid?.() === account.uid,
  );
  const supervisor = executable(release, "supervisor");
  const node = executable(release, "client");
  const root = directory(release),
    home = join(account.homedir, ".ocw");
  const entry = join(root, RUNTIME_BUNDLE_FILE);
  const unit = systemUnit(process.pid);
  const args = Object.freeze([...argv]);
  const command = commandForUnit(unit, args, context);
  validateEnvironment(role, account.homedir, home, unit);
  requireMatch(
    process.execArgv.length === 1 && process.execArgv[0] === nodeFlag && process.argv[1] === entry,
  );
  const profile = serviceHostProfile({
    manager: context.manager,
    uid: account.uid,
    account: context.account,
    kind: "systemd-encrypted",
    isolation: "restricted-helper",
  });
  requireMatch(home === realpathSync.native(home) && enforcing());
  const mount = validateReleaseMount(approvedMounts(), root);
  const files = measure(release);
  const checkLoaded = libraryCheck(release, files);
  const self = readIdentity(process.pid);
  const leader = role === "supervisor" ? self : readIdentity(process.ppid);
  let client: Identity | undefined = role === "client" ? self : undefined;
  let invalid = false;
  const verify = () => {
    if (invalid) return false;
    try {
      requireMatch(readProfile().digest === digest && validateReleaseMount(approvedMounts(), root) === mount);
      const currentPolicy = hash(readFileSync(`${policy}/policy`));
      const scope = installation(home, profile);
      const match = (processId: Identity, as: Role, parent: number) => {
        const p = readProcess(processId.pid, scope, currentPolicy);
        requireMatch(approvedPeer(release, p, args, as, parent, processId) && p.unit === unit);
        checkLoaded(processId.pid);
        requireMatch(
          isDeepStrictEqual(processId, readIdentity(p.pid)) && readDomain(p.pid) === linuxDomains[as],
        );
      };
      match(leader, "supervisor", 1);
      if (client) match(client, "client", leader.pid);
      requireMatch(enforcing());
      return true;
    } catch {
      invalid = true;
      return false;
    }
  };
  requireMatch(verify());
  return Object.freeze({
    role,
    command,
    unit,
    home,
    entry,
    supervisor,
    node,
    context: Object.freeze(context),
    args,
    policySha256,
    sha256,
    closureSha256,
    generation,
    installationId,
    childEnvironment: Object.freeze(environment(account.homedir, home)),
    verify,
    bindChild(pid: number) {
      requireMatch(
        role === "supervisor" &&
          !client &&
          !invalid &&
          Number.isSafeInteger(pid) &&
          pid > 1 &&
          pid !== leader.pid,
      );
      client = readIdentity(pid);
      return verify;
    },
  });
}

/** This entry point deliberately takes no path, process id, flags or verifier.
 * A normal runtime cannot opt into protected custody. A damaged protected
 * installation cannot drop into the ordinary runtime or its updater. */
export function inspectLinuxServiceLaunch(argv: readonly string[]): LinuxServiceLaunch | null {
  if (process.platform !== "linux") return null;
  let label: string | undefined;
  try {
    label = readDomain(process.pid);
  } catch {
    /* SELinux is optional on ordinary hosts. */
  }
  try {
    if (label === linuxDomains.supervisor) return inspect("supervisor", argv);
    if (label === linuxDomains.client) return inspect("client", argv);
    if (
      label?.includes(":ocw_service_") ||
      [process.execPath, process.argv[1]].some((file) => file?.startsWith(`${base}/`))
    )
      throw failure();
    return null;
  } catch {
    throw failure();
  }
}

function privateDirectory(path: string, uid: number) {
  const info = lstatSync(path, { bigint: true });
  requireMatch(
    info.isDirectory() &&
      info.uid === BigInt(uid) &&
      (info.mode & 0o7777n) === 0o700n &&
      realpathSync.native(path) === path,
  );
  return `${info.dev}:${info.ino}`;
}

function systemCredential(release: LinuxServiceLaunch) {
  const area = `/run/credentials/${release.unit}`;
  const mounts = approvedMounts()
    .split("\n")
    .filter((line) => line.split(" ")[4] === area);
  requireMatch(mounts.length === 1 && mounts[0]?.split(" ")[5]?.split(",").includes("ro"));
  const path = join(area, `ocw-device-${release.context.reference}`);
  requireMatch(realpathSync.native(path) === path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const item = fstatSync(fd);
    requireMatch(
      item.isFile() &&
        item.nlink === 1 &&
        item.size === 32 &&
        (item.mode & 0o7777) === 0o400 &&
        (item.uid === 0 || item.uid === release.context.uid),
    );
    const secret = readFileSync(fd);
    if (secret.length !== 32) {
      secret.fill(0);
      throw failure();
    }
    return secret;
  } finally {
    closeSync(fd);
  }
}

/** The directory and credential are provisioned independently. A crash with
 * the lock or bootstrap marker held requires administrator recovery. Neither
 * an incomplete bootstrap nor loss of state can silently start a new store. */
export function supervisorCustody(release: LinuxServiceLaunch): LinuxDeviceCustody {
  const { context, home, installationId, command } = release;
  requireMatch(release.role === "supervisor" && release.verify());
  const parent = "/var/lib/ocw-runtime-private";
  trustedPath(parent, "directory");
  const folder = join(parent, installationId),
    stateDir = join(folder, "store");
  const inode = privateDirectory(folder, context.uid),
    store = privateDirectory(stateDir, context.uid);
  const marker = join(folder, "provisioned"),
    lock = join(folder, "transaction");
  const tag = hash(JSON.stringify([installationId, context, inode, store]));
  const live = () =>
    release.verify() &&
    privateDirectory(folder, context.uid) === inode &&
    privateDirectory(stateDir, context.uid) === store;
  let holding = false;
  let reserved = false;
  return {
    context,
    home,
    installationId,
    stateDir,
    credential() {
      requireMatch(holding && live());
      return systemCredential(release);
    },
    exclusive<T>(run: () => T): T {
      requireMatch(!holding && live());
      mkdirSync(lock, { mode: 0o700 });
      const acquired = privateDirectory(lock, context.uid);
      holding = true;
      try {
        requireMatch(live());
        if (command === "provision") {
          requireMatch(!reserved);
          writeFileSync(marker, tag, { flag: "wx", mode: 0o400 });
          reserved = true;
        }
        const file = lstatSync(marker);
        requireMatch(
          file.isFile() &&
            file.nlink === 1 &&
            file.uid === context.uid &&
            file.size === tag.length &&
            (file.mode & 0o7777) === 0o400 &&
            readFileSync(marker, "utf8") === tag,
        );
        return run();
      } finally {
        holding = false;
        requireMatch(privateDirectory(lock, context.uid) === acquired);
        rmdirSync(lock);
      }
    },
    check(operation) {
      return holding && allowedServiceOperation(command, operation) && live();
    },
  };
}
