// A native owner holds the local kernel lease and authenticates the peer
// before a command crosses its inherited pipes. These APIs never open TCP.
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LOCAL_CONTROL_ACTION_MS,
  LOCAL_CONTROL_PIPE_PREFIX,
  LOCAL_CONTROL_REPLY_BYTES,
  LOCAL_CONTROL_REQUEST_BYTES,
  localControlAddress,
} from "@ocw/contracts";
import { z } from "zod";

/** `step` is a fixed word, an error code, an exit code or a signal: never a path or another error's message. */
const unavailable = (step?: string) =>
  new Error(step ? `runtime control unavailable (${step})` : "runtime control unavailable");
const codeOf = (error: unknown) => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? code : "unknown";
};
const unsafe = () => new Error("untrusted runtime control endpoint");
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const windows = process.platform === "win32";
const helperName = windows ? "ocw-control.exe" : "ocw-control";
const timeout = 10_000;

export function controlSocketPath(home: string) {
  if (!isAbsolute(home) || resolve(home) !== home) throw unsafe();
  if (windows) checkWindowsHome(home);
  return localControlAddress(
    {
      platform: process.platform,
      installation: home,
      account: windows ? userInfo().username : String(process.getuid?.()),
    },
    sha256,
  );
}

function validPipe(path: string) {
  return (
    path.startsWith(LOCAL_CONTROL_PIPE_PREFIX) &&
    /^[a-f0-9]{64}$/.test(path.slice(LOCAL_CONTROL_PIPE_PREFIX.length))
  );
}

// macOS ships /var and /tmp as root-owned links into /private. Accept only
// these fixed OS aliases and never silently normalize application symlinks.
function canonical(path: string) {
  if (process.platform === "darwin" && /^\/(?:var|tmp)(?:\/|$)/.test(path)) {
    const first = path.slice(0, 4);
    const link = lstatSync(first);
    if (link.isSymbolicLink() && link.uid === 0 && realpathSync.native(first) === `/private${first}`)
      return `/private${path}`;
  }
  return path;
}
function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
}

function checkAncestors(parent: string) {
  const uid = BigInt(process.getuid!());
  for (let path = canonical(parent); ; path = dirname(path)) {
    const entry = lstatSync(path, { bigint: true });
    // Sticky system temporary directories protect entries owned by this user.
    if (
      !entry.isDirectory() ||
      (entry.uid !== uid && entry.uid !== 0n) ||
      ((entry.mode & 0o022n) !== 0n && !(entry.uid === 0n && (entry.mode & 0o1000n) !== 0n))
    )
      throw unsafe();
    if (path === dirname(path)) break;
  }
}
function dirInfo(directory: string, mode: bigint) {
  checkAncestors(dirname(directory));
  const dir = lstatSync(directory, { bigint: true });
  if (
    !dir.isDirectory() ||
    canonical(directory) !== realpathSync.native(directory) ||
    dir.uid !== BigInt(process.getuid!()) ||
    (dir.mode & 0o7777n) !== mode
  )
    throw unsafe();
  return dir;
}

export function unixControlHome(path: string) {
  if (
    windows ||
    !isAbsolute(path) ||
    resolve(path) !== path ||
    !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(basename(path)) ||
    Buffer.byteLength(path) > (process.platform === "darwin" ? 103 : 107)
  )
    throw unsafe();
  return dirInfo(dirname(path), 0o700n);
}

export function controlWitness(path: string, entry: BigIntStats) {
  return join(
    dirname(path),
    ".ocw-control-v1-" +
      BigInt.asUintN(64, entry.dev).toString(16) +
      "-" +
      BigInt.asUintN(64, entry.ino).toString(16),
  );
}

/** This account's private socket with exactly two names in the installation directory. */
function ownSocket(home: BigIntStats, socket: BigIntStats) {
  return (
    socket.isSocket() && socket.uid === home.uid && (socket.mode & 0o7777n) === 0o600n && socket.nlink === 2n
  );
}

function inspectEndpoint(path: string) {
  const home = unixControlHome(path);
  const socket = lstatSync(path, { bigint: true });
  if (!ownSocket(home, socket)) throw unsafe();
  const witness = lstatSync(controlWitness(path, socket), { bigint: true, throwIfNoEntry: false });
  if (!witness || !same(socket, witness)) throw unsafe();
  return { home, socket };
}

const WITNESS_NAME = /^\.ocw-control-v1-[0-9a-f]{1,16}-[0-9a-f]{1,16}$/;

/**
 * ADR-0199: the second name of a socket left by a crash, when the system has numbered its disks again since. A device
 * number lasts for one mount, so only the number written in the name is old: both names must still be the same private
 * socket today, with no third name. An owner that is alive bound its socket on this mount, so it is never found here.
 */
function earlierWitness(path: string) {
  try {
    const home = unixControlHome(path);
    const socket = lstatSync(path, { bigint: true });
    const current = controlWitness(path, socket);
    if (!ownSocket(home, socket) || lstatSync(current, { throwIfNoEntry: false })) return null;
    const inode = current.slice(current.lastIndexOf("-"));
    for (const name of readdirSync(dirname(path))) {
      if (!WITNESS_NAME.test(name) || !name.endsWith(inode)) continue;
      const earlier = join(dirname(path), name);
      if (same(socket, lstatSync(earlier, { bigint: true }))) return { earlier, current };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Gives that leftover the name it would have today. Nothing is removed and nothing is trusted here: the native helper
 * then proves the pair, the lock and that nobody listens, exactly as for any other crash, and only it removes them.
 */
async function renameEarlierWitness(path: string) {
  if (windows || !earlierWitness(path) || !(await nobodyListens(path))) return false;
  const found = earlierWitness(path);
  if (!found) return false;
  try {
    renameSync(found.earlier, found.current);
    return true;
  } catch {
    return false;
  }
}

/** Connects without sending a byte. */
function nobodyListens(path: string) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ path });
    const end = (refused: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(refused);
    };
    const timer = setTimeout(end, 1000, false);
    socket.once("connect", () => end(false));
    socket.on("error", (error) => end(codeOf(error) === "ECONNREFUSED"));
  });
}

function endpointStillOwned(path: string, initial: ReturnType<typeof inspectEndpoint>) {
  try {
    const current = inspectEndpoint(path);
    return same(current.socket, initial.socket) && same(current.home, initial.home);
  } catch {
    return false;
  }
}

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const artifact = z.strictObject({
  platform: z.enum(["darwin", "linux", "win32"]),
  arch: z.enum(["x64", "arm64"]),
  basename: z.enum(["ocw-control", "ocw-control.exe"]),
  bytes: z.int().min(64).max(1048576),
  protocol: z.literal(1),
  sha256: hash,
});
const input = artifact.extend({
  sourceSha256: hash,
  license: z.literal("AGPL-3.0-only"),
  format: z.enum(["mach-o64", "elf64", "pe64"]),
  base64: z.string().max(1398104).pipe(z.base64()),
});
const payloadSchema = z.strictObject({
  version: z.literal(1),
  purpose: z.enum(["local", "service"]),
  sourceSha256: hash,
  targets: z.array(input).min(1).max(4),
});
declare const __OCW_CONTROL_PAYLOAD__: string;

function format(platform: string) {
  return platform === "darwin" ? "mach-o64" : platform === "linux" ? "elf64" : "pe64";
}
function matches(raw: Buffer, m: z.infer<typeof artifact>) {
  const arm = m.arch === "arm64";
  if (m.platform === "darwin")
    return (
      raw.readUInt32LE(0) === 0xfeedfacf &&
      raw.readUInt32LE(4) === (arm ? 0x0100000c : 0x01000007) &&
      raw.readUInt32LE(12) === 2
    );
  if (m.platform === "linux")
    return (
      raw.readUInt32LE(0) === 0x464c457f &&
      raw[4] === 2 &&
      raw[5] === 1 &&
      [2, 3].includes(raw.readUInt16LE(16)) &&
      raw.readUInt16LE(18) === (arm ? 183 : 62)
    );
  const pe = raw.readUInt32LE(60);
  return (
    raw.readUInt16LE(0) === 0x5a4d &&
    pe + 26 <= raw.length &&
    raw.readUInt32LE(pe) === 0x4550 &&
    raw.readUInt16LE(pe + 4) === (arm ? 0xaa64 : 0x8664) &&
    raw.readUInt16LE(pe + 24) === 0x20b
  );
}

export function verifyControlPayload(payload: unknown) {
  const value = payloadSchema.safeParse(payload);
  if (!value.success) throw unavailable();
  const { purpose, targets, sourceSha256 } = value.data;
  const required =
    purpose === "service"
      ? ["darwin/arm64", "darwin/x64", "linux/arm64", "linux/x64"]
      : [`${process.platform}/${process.arch}`];
  if (targets.length !== required.length) throw unavailable();
  for (const [i, t] of targets.entries()) {
    const bytes = Buffer.from(t.base64, "base64");
    const tag = `OCW_CONTROL_V1:${t.platform}:${t.arch}:${sourceSha256}`;
    if (
      `${t.platform}/${t.arch}` !== required[i] ||
      t.sourceSha256 !== sourceSha256 ||
      t.format !== format(t.platform) ||
      t.basename !== (t.platform === "win32" ? "ocw-control.exe" : "ocw-control") ||
      bytes.length !== t.bytes ||
      bytes.toString("base64") !== t.base64 ||
      sha256(bytes) !== t.sha256 ||
      !matches(bytes, t) ||
      !bytes.includes(tag)
    )
      throw unavailable();
  }
  const target = targets.find((t) => t.platform === process.platform && t.arch === process.arch);
  if (!target) throw unavailable();
  return target;
}

interface Helper {
  path: string;
  tag: string;
  expected: string;
  entry: BigIntStats;
  parent: BigIntStats;
}
let cached: Helper | undefined;
function checkedFile(path: string, parent: BigIntStats, entry: BigIntStats, expected: string) {
  if (
    !same(parent, lstatSync(dirname(path), { bigint: true })) ||
    !same(entry, lstatSync(path, { bigint: true })) ||
    entry.nlink !== 1n ||
    !entry.isFile() ||
    entry.size > 1048576n ||
    (!windows && (entry.uid !== BigInt(process.getuid!()) || (entry.mode & 0o7777n) !== 0o500n))
  )
    throw unsafe();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!same(entry, fstatSync(fd, { bigint: true })) || sha256(readFileSync(fd)) !== expected)
      throw unsafe();
  } finally {
    closeSync(fd);
  }
}

// Keeping the source compiler out of line lets both packaged builds omit
// it entirely when esbuild substitutes a literal for the payload.
function developmentControl(directory: string, path: string, sourceUrl: string) {
  if (!sourceUrl.endsWith("/src/singleton.ts")) throw unavailable();
  const script = fileURLToPath(new URL("../scripts/build-control.mjs", sourceUrl));
  const compilerEnv: NodeJS.ProcessEnv = windows
    ? Object.fromEntries(
        [
          "SystemRoot",
          "PATH",
          "INCLUDE",
          "LIB",
          "LIBPATH",
          "TEMP",
          "TMP",
          "WindowsSdkDir",
          "VCToolsInstallDir",
        ].map((key) => [key, process.env[key]]),
      )
    : { PATH: "/usr/bin:/bin", TMPDIR: tmpdir() };
  // The development daemon runs inside Electron's Node mode. Its executable
  // must run this compiler as Node too, with only the fixed compiler environment.
  if (process.versions.electron) compilerEnv.ELECTRON_RUN_AS_NODE = "1";
  const metadata = artifact.parse(
    JSON.parse(
      execFileSync(process.execPath, [script, directory], {
        encoding: "utf8",
        timeout: 30000,
        env: compilerEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }),
    ),
  );
  const source = fileURLToPath(new URL("../native/control/main.c", sourceUrl));
  const sourceSha256 = sha256(readFileSync(source));
  return verifyControlPayload({
    version: 1,
    purpose: "local",
    sourceSha256,
    targets: [
      {
        ...metadata,
        sourceSha256,
        license: "AGPL-3.0-only",
        format: format(process.platform),
        base64: readFileSync(path).toString("base64"),
      },
    ],
  });
}

function nativeHelper() {
  try {
    if (!cached) {
      const reviewed =
        typeof __OCW_CONTROL_PAYLOAD__ === "undefined"
          ? null
          : verifyControlPayload(JSON.parse(__OCW_CONTROL_PAYLOAD__));
      const directory = mkdtempSync(join(realpathSync.native(tmpdir()), "ocw-control-"));
      const parent = windows ? lstatSync(directory, { bigint: true }) : dirInfo(directory, 0o700n);
      const path = join(directory, helperName);
      let target: z.infer<typeof input>;
      if (typeof __OCW_CONTROL_PAYLOAD__ === "undefined") {
        try {
          target = developmentControl(directory, path, import.meta.url);
        } catch {
          // Remove only our still-empty build directory on a failed compile.
          if (same(parent, lstatSync(directory, { bigint: true }))) rmdirSync(directory);
          throw unavailable();
        }
      } else {
        if (!reviewed) throw unavailable();
        target = reviewed;
        writeFileSync(path, Buffer.from(target.base64, "base64"), { mode: 0o500, flag: "wx" });
      }
      const entry = lstatSync(path, { bigint: true });
      const tag = `OCW_CONTROL_V1:${process.platform}:${process.arch}:${target.sourceSha256}`;
      const expected = target.sha256;
      process.once("exit", () => {
        try {
          checkedFile(path, parent, entry, expected);
          unlinkSync(path);
          rmdirSync(directory);
        } catch {
          /* Keep any changed or occupied entry intact. */
        }
      });
      cached = { path, tag, expected, parent, entry };
    }
    const { path, parent, entry, expected } = cached;
    if (!windows) dirInfo(dirname(path), 0o700n);
    checkedFile(path, parent, entry, expected);
    return cached;
  } catch {
    throw unavailable("helper not ready");
  }
}

function launch(mode: "owner" | "client", path: string, fd?: number) {
  if (windows && !validPipe(path)) throw unsafe();
  const helper = nativeHelper();
  const child = spawn(helper.path, [mode, windows ? path : basename(path)], {
    windowsHide: true,
    cwd: dirname(helper.path),
    stdio: ["pipe", "pipe", "ignore", fd ?? "ignore"],
    env: windows ? { SystemRoot: process.env.SystemRoot } : {},
  });
  if (!child.stdin || !child.stdout) {
    child.on("error", () => {});
    child.kill();
    throw unavailable("helper did not start");
  }
  return { child, tag: helper.tag, input: child.stdin, output: child.stdout };
}

type Command = (body: Buffer, signal: AbortSignal) => Promise<unknown>;
interface Owner {
  listen(handler: Command, lifetime?: "connection"): Promise<void>;
  close(): Promise<void>;
}

interface ScopedOwner {
  owner: Owner;
  lost: AbortSignal;
  path: string;
  claimed: boolean;
  starting: boolean;
  closed: boolean;
}
const launchScope = new AsyncLocalStorage<ScopedOwner>();

function checkWindowsHome(home: string) {
  const info = lstatSync(home, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || realpathSync.native(home).toLowerCase() !== home.toLowerCase()))
    throw unsafe();
}

// Only the installation directory itself may be missing on a first run. Its
// inode is the lease anchor. A losing launcher never creates children here,
// follows a redirect, adjusts mode, or opens the device's configuration.
function prepareHome(home: string) {
  try {
    if (!lstatSync(home, { throwIfNoEntry: false })) {
      const parent = dirname(home);
      if (windows) checkWindowsHome(parent);
      else {
        checkAncestors(parent);
        if (canonical(parent) !== realpathSync.native(parent)) throw unsafe();
      }
      try {
        mkdirSync(home, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    if (windows) checkWindowsHome(home);
  } catch {
    throw unsafe();
  }
}

/** The real CLI enters here before the first config load or Daemon.create.
 * A private worker has no installation context. Only the initial server can
 * consume this lease, and it keeps it until Daemon.stop reaches its last step.
 */
export async function withInstallationOwner(home: string, initialize: (lost: AbortSignal) => Promise<void>) {
  if (launchScope.getStore()) throw unavailable();
  const path = controlSocketPath(home);
  prepareHome(home);
  const lost = new AbortController();
  const owner = await acquireControlOwner(path, () => lost.abort());
  const scope: ScopedOwner = {
    path,
    owner,
    lost: lost.signal,
    claimed: false,
    starting: true,
    closed: false,
  };
  let running = false;
  try {
    await launchScope.run(scope, () => initialize(lost.signal));
    if (!scope.claimed || scope.closed || lost.signal.aborted) throw unavailable();
    running = true;
  } finally {
    scope.starting = false;
    if (!running) await owner.close();
  }
}

export async function claimControlOwner(path: string): Promise<Owner> {
  const scope = launchScope.getStore();
  if (!scope) return acquireControlOwner(path);
  if (scope.claimed || !scope.starting || scope.path !== path) throw unavailable();
  scope.claimed = true;
  return {
    listen: scope.owner.listen,
    async close() {
      scope.closed = true;
      if (!scope.starting) await scope.owner.close();
    },
  };
}

export interface InstallationLease {
  readonly home: string;
  readonly path: string;
  readonly lost: AbortSignal;
  check(): void;
  listen: Owner["listen"];
  close(): Promise<void>;
}

/** Direct construction and the CLI must claim the same kernel owner before
 * touching runtime state. A listener borrows this lease until daemon shutdown. */
export async function reserveInstallation(home: string): Promise<InstallationLease> {
  const path = controlSocketPath(home);
  const scope = launchScope.getStore();
  const failure = new AbortController();
  if (!scope) prepareHome(home);
  const owner = scope
    ? await claimControlOwner(path)
    : await acquireControlOwner(path, () => failure.abort());
  const lost = scope?.lost ?? failure.signal;
  try {
    const root = lstatSync(home, { bigint: true });
    let closing: Promise<void> | undefined;
    const check = () => {
      if (closing || lost.aborted || !same(root, lstatSync(home, { bigint: true }))) throw unavailable();
    };
    check();
    return Object.freeze({
      home,
      path,
      lost,
      check,
      listen: owner.listen,
      close() {
        closing ??= owner.close();
        return closing;
      },
    });
  } catch {
    await owner.close();
    throw unavailable();
  }
}

/** Missing is the only safe offline case. Invalid entries and unverified
 * owners have distinct outcomes and must not enable offline mutations. */
export function assertControlPresent(path: string) {
  if (windows) return;
  try {
    inspectEndpoint(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw Object.assign(new Error("runtime is not running"), { code: "ENOENT" });
    throw new Error("runtime unreachable");
  }
}

export function assertIsolatedWorker() {
  if (windows || launchScope.getStore()) throw unavailable();
}

/** The helper's one refusal, before it owns anything: another owner has the lock, or it does not trust the endpoint. */
const REFUSED = "helper exited: 1";
/**
 * The kernel can keep the lock of an owner that has just left for some milliseconds, so one refusal does not prove that
 * somebody owns the installation. Each try asks for the same exclusive lock again and takes it from nobody.
 */
const RETRY_DELAYS_MS = [50, 150, 300];

/**
 * Whether a refusal can only be another owner's lock: nothing is at the endpoint, or a proper one is. Something else
 * there never becomes right by waiting. On Windows the refusal does not say which it was, so it is final.
 */
function ownedByAnother(path: string, error: unknown) {
  if (windows || (error as Error).message !== unavailable(REFUSED).message) return false;
  try {
    inspectEndpoint(path);
    return true;
  } catch (found) {
    return codeOf(found) === "ENOENT";
  }
}

async function acquireControlOwner(path: string, onLoss?: () => void): Promise<Owner> {
  for (const delay of RETRY_DELAYS_MS) {
    try {
      return await tryControlOwner(path, onLoss);
    } catch (error) {
      // Only after the helper refused, and at most once: the renamed pair is no longer an earlier one.
      if ((error as Error).message === unavailable(REFUSED).message && (await renameEarlierWitness(path)))
        continue;
      if (!ownedByAnother(path, error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return tryControlOwner(path, onLoss);
}

async function tryControlOwner(path: string, onLoss?: () => void): Promise<Owner> {
  let fd: number | undefined;
  let acquired = false,
    retiring = false,
    serving = false,
    closed = false;
  let initial: ReturnType<typeof inspectEndpoint> | undefined;
  let home: BigIntStats | undefined;
  // The first thing that went wrong. Everything after it is only its consequence.
  let step: string | undefined;
  const release = () => {
    if (fd !== undefined) {
      closeSync(fd);
      fd = undefined;
    }
  };
  try {
    if (!windows) {
      home = unixControlHome(path);
      fd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      if (!same(home, fstatSync(fd, { bigint: true }))) throw unsafe();
    }
    const { child, tag, input, output } = launch("owner", path, fd);
    const ready = Promise.withResolvers<void>();
    const listening = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<void>();
    // The broker supplies an opaque connection id. Keep a stable signal for
    // both proof frames, and cancel it even between in-flight commands.
    const clients = new Map<string, AbortController>();
    const active = new Set<string>();
    const sent = new Set<string>();
    const drained = Promise.withResolvers<void>();
    let command: Command | undefined;
    let connectionLifetime = false;
    let partial: Buffer = Buffer.alloc(0);
    let jobs = 0;
    let failing = false;
    const fail = (why: string) => {
      if (failing) return;
      failing = true;
      step ??= why;
      if (!acquired) ready.reject(unavailable());
      else if (command) listening.reject(unavailable(step));
      for (const controller of clients.values()) controller.abort();
      clients.clear();
      active.clear();
      if (acquired && !retiring) onLoss?.();
      child.kill();
    };
    const terminate = (code: number | null, signal: NodeJS.Signals | null) => {
      if (!closed) {
        closed = true;
        fail(`helper exited: ${signal ?? code ?? "unknown"}`);
        exited.resolve();
      }
    };
    child.once("close", terminate);
    child.on("error", (error) => fail(`helper did not start: ${codeOf(error)}`));
    input.on("error", (error) => fail(`helper input: ${codeOf(error)}`));
    output.on("error", (error) => fail(`helper output: ${codeOf(error)}`));
    const close = async () => {
      if (!retiring) {
        retiring = true;
        for (const controller of clients.values()) controller.abort();
        clients.clear();
        active.clear();
        // The last response may be the shutdown acknowledgement. Wait for
        // clients to consume queued replies before retiring the broker.
        if (sent.size && !closed) {
          const deadline = setTimeout(drained.resolve, 500);
          await drained.promise;
          clearTimeout(deadline);
        }
        if (!closed && !input.destroyed) input.end("Q\n");
      }
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      try {
        await exited.promise;
      } finally {
        clearTimeout(timer);
        release();
      }
    };
    const send = (id: string, body: unknown) => {
      if (retiring || closed || failing) return;
      let data = JSON.stringify(body);
      const full = input.writableLength > LOCAL_CONTROL_REPLY_BYTES * 2;
      if (full || Buffer.byteLength(data) > LOCAL_CONTROL_REPLY_BYTES)
        data = JSON.stringify({
          id: (body as { id?: unknown })?.id,
          ok: false,
          error: full ? "runtime busy" : "response too large",
        });
      sent.add(id);
      input.write(`${id} ${data}\n`);
    };
    function frame(line: Buffer) {
      if (!acquired) {
        if (line.toString() !== tag || (home && !same(home, unixControlHome(path)))) throw unsafe();
        acquired = true;
        ready.resolve();
        return;
      }
      if (!command || (retiring && !serving)) return;
      if (!serving) {
        if (line.toString() !== "READY") throw unsafe();
        if (home) {
          initial = inspectEndpoint(path);
          if (!same(initial.home, home)) throw unsafe();
        }
        serving = true;
        listening.resolve();
        return;
      }
      const offset = line.indexOf(32);
      if (offset < 1 || offset > 20) throw unsafe();
      const id = line.toString("ascii", 0, offset);
      if (!/^[1-9][0-9]*$/.test(id)) throw unsafe();
      const body = line.subarray(offset + 1);
      if (body.length === 0) {
        sent.delete(id);
        if (retiring && !sent.size) drained.resolve();
        clients.get(id)?.abort();
        clients.delete(id);
        active.delete(id);
        return;
      }
      if (retiring) return;
      sent.delete(id);
      if (body.length > LOCAL_CONTROL_REQUEST_BYTES || active.has(id)) throw unsafe();
      if (initial && !endpointStillOwned(path, initial)) throw unsafe();
      if (jobs >= 24) {
        send(id, { ok: false, error: "runtime busy" });
        return;
      }
      const controller = clients.get(id) ?? new AbortController();
      clients.set(id, controller);
      active.add(id);
      jobs++;
      void command(body, controller.signal)
        .then((response) => {
          if (!controller.signal.aborted) send(id, response);
        })
        .catch(() => {
          if (!controller.signal.aborted) send(id, { ok: false, error: "invalid request" });
        })
        .finally(() => {
          active.delete(id);
          if (!connectionLifetime) clients.delete(id);
          jobs--;
        });
    }
    output.on("data", (chunk: Buffer) => {
      try {
        let bytes = partial.length ? Buffer.concat([partial, chunk]) : chunk;
        let end = bytes.indexOf(10);
        while (end !== -1) {
          frame(bytes.subarray(0, end));
          bytes = bytes.subarray(end + 1);
          end = bytes.indexOf(10);
        }
        if (bytes.length > LOCAL_CONTROL_REQUEST_BYTES + 24) throw unsafe();
        partial = bytes;
      } catch {
        fail("unexpected helper answer");
      }
    });
    const wait = async (promise: Promise<void>) => {
      const timer = setTimeout(() => fail("helper gave no answer in time"), timeout);
      try {
        await promise;
      } finally {
        clearTimeout(timer);
      }
    };
    try {
      await wait(ready.promise);
    } catch {
      await close();
      throw unavailable(step);
    }
    return {
      close,
      async listen(handler, lifetime) {
        if (command || retiring || closed || failing) throw unavailable(step);
        command = handler;
        connectionLifetime = lifetime === "connection";
        input.write("L\n");
        await wait(listening.promise);
      },
    };
  } catch (error) {
    release();
    // A step of ours keeps its words. Anything else is the installation directory: its own checks or the system's code.
    if (error instanceof Error && error.message.startsWith(unavailable().message)) throw error;
    throw unavailable(`installation directory: ${codeOf(error)}`);
  }
}

const Answer = z.strictObject({
  id: z.union([z.string(), z.number()]).optional(),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
});

export function controlClientExitError(code: number | null) {
  if (code === 2) return Object.assign(new Error("runtime is not running"), { code: "ENOENT" });
  return new Error("runtime closed the connection");
}

function disconnected(err: unknown) {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ECONNREFUSED")
    return Object.assign(new Error("runtime is not running"), { code });
  return new Error("runtime unreachable");
}

/** All three clients use one bounded exchange. The Windows helper relays only
 * through the handle whose logon ACL it just checked. Unix rechecks the same
 * endpoint generation on connect, before sending any bytes, and on reply. */
export async function exchangeControl(
  path: string,
  request: { id?: number | string },
  timeoutMs: number,
  signal?: AbortSignal,
  maximum = LOCAL_CONTROL_REPLY_BYTES,
) {
  return exchangeControlFrames<z.infer<typeof Answer>>(
    path,
    {
      first: JSON.stringify(request),
      read(bytes) {
        const answer = Answer.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
        if (answer.id !== request.id) throw unsafe();
        return { answer };
      },
    },
    timeoutMs,
    signal,
    maximum,
  );
}

interface Exchange<T> {
  first: string;
  proofDeadline?: number;
  read: (bytes: Buffer) => { next: string } | { answer: T };
}

/** Keep both rounds on the verified connection under one overall budget. */
export async function exchangeControlFrames<T extends object>(
  path: string,
  exchange: Exchange<T>,
  timeoutMs: number,
  signal?: AbortSignal,
  maximum = LOCAL_CONTROL_REPLY_BYTES,
) {
  if (signal?.aborted) throw new Error("cancelled");
  const line = exchange.first;
  if (Buffer.byteLength(line) > LOCAL_CONTROL_REQUEST_BYTES || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw unavailable();
  let initial: ReturnType<typeof inspectEndpoint> | undefined;
  if (!windows) {
    try {
      initial = inspectEndpoint(path);
    } catch (err) {
      // ADR-0199: a leftover from before the disks were renumbered is a runtime that is not running, like any other.
      if (earlierWitness(path) && (await nobodyListens(path))) throw disconnected({ code: "ECONNREFUSED" });
      throw disconnected(err);
    }
  }
  return new Promise<T>((resolve, reject) => {
    let stop = () => {};
    let write: ((line: string) => void) | undefined;
    let proofTimer: NodeJS.Timeout | undefined;
    let advanced = false;
    let done = false;
    const finish = (err?: Error, answer?: T) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(proofTimer);
      signal?.removeEventListener("abort", cancel);
      stop();
      if (!err && answer) resolve(answer);
      else reject(err ?? unavailable());
    };
    const cancel = () => finish(new Error("cancelled"));
    const expired = () => finish(new Error("runtime did not answer"));
    const timer = setTimeout(expired, Math.min(timeoutMs, LOCAL_CONTROL_ACTION_MS));
    if (exchange.proofDeadline !== undefined)
      proofTimer = setTimeout(expired, Math.max(1, exchange.proofDeadline - Date.now()));
    signal?.addEventListener("abort", cancel, { once: true });
    const closed = () => finish(new Error("runtime closed the connection"));
    const error = (e: unknown) => finish(disconnected(e));
    let bytes: Buffer = Buffer.alloc(0);
    const read = (buf: Buffer) => {
      if (done) return;
      const limit = proofTimer && !advanced ? 4096 : LOCAL_CONTROL_REPLY_BYTES;
      if (bytes.length + buf.length > Math.min(maximum, limit) + 1)
        return finish(new Error("response too large"));
      bytes = bytes.length ? Buffer.concat([bytes, buf]) : buf;
      const end = bytes.indexOf(10);
      if (end < 0) return;
      try {
        if (end !== bytes.length - 1 || (initial && !endpointStillOwned(path, initial))) throw unsafe();
        const result = exchange.read(bytes.subarray(0, end));
        bytes = Buffer.alloc(0);
        if ("answer" in result) return finish(undefined, result.answer);
        if (
          done ||
          advanced ||
          !write ||
          Buffer.byteLength(result.next) > LOCAL_CONTROL_REQUEST_BYTES ||
          (initial && !endpointStillOwned(path, initial))
        )
          throw unsafe();
        advanced = true;
        clearTimeout(proofTimer);
        write(result.next);
      } catch {
        finish(new Error("malformed response from runtime"));
      }
    };
    try {
      if (windows) {
        const { child, input, output, tag } = launch("client", path);
        stop = () => {
          input.destroy();
          child.kill();
        };
        child.once("error", error);
        input.once("error", error);
        output.once("error", error);
        // Wait for the verified handle before writing. An absent pipe then
        // reaches the dedicated exit without racing a write to a closed child.
        const marker = Buffer.from(`${tag}\n`);
        let offset = 0;
        output.on("data", (chunk: Buffer) => {
          if (offset === marker.length) return read(chunk);
          if (!marker.subarray(offset, offset + chunk.length).equals(chunk)) return finish(unsafe());
          offset += chunk.length;
          if (offset === marker.length && !done) {
            write = (line) => input.write(`${line}\n`);
            write(line);
          }
        });
        child.once("close", (code) => finish(controlClientExitError(code)));
      } else {
        const socket = createConnection({ path });
        stop = () => {
          socket.destroy();
        };
        socket.once("connect", () => {
          if (done || !initial || !endpointStillOwned(path, initial)) return finish(unsafe());
          write = (line) => socket.write(`${line}\n`);
          write(line);
        });
        socket.on("data", read);
        socket.once("error", error);
        socket.once("close", closed);
      }
    } catch (e) {
      error(e);
    }
  });
}
