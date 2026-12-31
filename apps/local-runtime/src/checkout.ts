import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { lstat, mkdtemp, realpath, rmdir, stat } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CheckoutArtifact, matchesCheckoutExecutable } from "@ocw/contracts";
import { clearLeftovers, LEASE_MARK, type LeaseRecords, parseLeftovers } from "./checkout-leftovers.js";
import type { StartSessionOptions } from "./runtime.js";

type Revision = { kind: "commit"; sha: string } | { kind: "unborn" } | { kind: "non_git" };

interface CheckoutOwner {
  readonly sessionId: string;
  readonly instance: symbol;
  current(): boolean;
  validate?(): Promise<void>;
}

interface Reservation {
  readonly tree: Tree;
  readonly generation: symbol;
  owner?: CheckoutOwner;
  /** It ended without proof that its helpers did: whoever wants the folder looks again. */
  retry?: () => Promise<void>;
}

/** Device-local only. The physical identity and path never enter a protocol frame. */
export interface CheckoutBinding {
  readonly revision: Revision;
  readonly physical: Readonly<Pick<Tree, "root" | "cwd" | "git">>;
  assertCurrent(): Promise<void>;
  withWrite<T>(effect: () => Promise<T>): Promise<T>;
  arm(onLoss: () => void, owner: CheckoutOwner): Promise<void>;
  spawn(launch: CheckoutLaunch): ChildProcessWithoutNullStreams;
  waitForWriter(): Promise<void>;
  checkSession(options: StartSessionOptions): void;
  release(): Promise<void>;
}

interface Tree {
  root: string;
  cwd: string;
  git: boolean;
  parents: Set<string>;
}

// Shared by both adapters and every daemon in this process, independent of profile or socket.
const owners = new Map<string, Reservation>();
// ADR-0111: sessions in a folder without Git. They share it and take no native claim.
const sharing = new Map<symbol, Tree>();
const run = promisify(execFile);
const unavailable = () => new Error("checkout_unavailable");

declare const __OCW_CHECKOUT_HELPERS__: unknown[];
declare const __OCW_CHECKOUT_SOURCE_SHA256__: string;
const basename = process.platform === "win32" ? "ocw-checkout.exe" : "ocw-checkout";
const Artifact = CheckoutArtifact.refine((m) => m.platform === process.platform && m.arch === process.arch);

/** Only a verified, fixed-name sibling of the loaded package can become a guard. */
export async function verifyCheckoutHelper(directory: string, metadata: unknown) {
  return checkedHelper(directory, metadata);
}

// The adapter spawn callback is synchronous. Verify the bounded companion
// immediately before every launch, including after a long idle period.
function checkedHelper(directory: string, metadata: unknown) {
  try {
    const artifact = Artifact.parse(metadata);
    if (realpathSync(directory) !== directory) throw unavailable();
    const parent = lstatSync(directory);
    const executable = join(directory, basename);
    const entry = lstatSync(executable);
    if (!parent.isDirectory() || !entry.isFile() || entry.nlink !== 1 || entry.size !== artifact.bytes)
      throw unavailable();
    if (process.platform !== "win32") {
      const trusted = (uid: number) => uid === 0 || uid === process.getuid?.();
      if (
        !trusted(parent.uid) ||
        !trusted(entry.uid) ||
        (parent.mode & 0o022) !== 0 ||
        (entry.mode & 0o7222) !== 0 ||
        !(entry.mode & 0o100)
      )
        throw unavailable();
    }
    const fd = openSync(executable, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const held = fstatSync(fd);
      if (held.dev !== entry.dev || held.ino !== entry.ino || held.size !== artifact.bytes)
        throw unavailable();
      const bytes = readFileSync(fd);
      if (createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw unavailable();
      const prefix = `OCW_CHECKOUT_V1:${process.platform}:${process.arch}:`;
      const at = bytes.indexOf(prefix);
      const marker = bytes.subarray(at, at + prefix.length + 64).toString("ascii");
      const source =
        typeof __OCW_CHECKOUT_SOURCE_SHA256__ === "undefined"
          ? marker.slice(prefix.length)
          : __OCW_CHECKOUT_SOURCE_SHA256__;
      if (at < 0 || !matchesCheckoutExecutable(bytes, artifact, source)) throw unavailable();
      return { executable, marker };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw unavailable();
  }
}

let development: Promise<{ directory: string; artifact: CheckoutArtifact }> | undefined;
async function buildDevelopmentHelper() {
  if (!import.meta.url.endsWith("/src/checkout.ts")) throw unavailable();
  const directory = await realpath(await mkdtemp(join(tmpdir(), "ocw-native-")));
  // Source builds use the checked-in compiler script. This branch is unreachable in a package.
  process.once("exit", () => {
    try {
      unlinkSync(join(directory, basename));
      rmdirSync(directory);
    } catch {
      /* A failed build may have no output. */
    }
  });
  const script = fileURLToPath(new URL("../scripts/build-checkout.mjs", import.meta.url));
  const { stdout } = await run(process.execPath, [script, directory], { timeout: 30000, encoding: "utf8" });
  return { directory, artifact: Artifact.parse(JSON.parse(stdout)) };
}

async function selectedHelper() {
  if (typeof __OCW_CHECKOUT_HELPERS__ === "undefined") {
    development ??= buildDevelopmentHelper();
    const { directory, artifact } = await development;
    return { ...checkedHelper(directory, artifact), artifact };
  }
  const targets = __OCW_CHECKOUT_HELPERS__.filter((entry) => Artifact.safeParse(entry).success);
  if (targets.length !== 1) throw unavailable();
  return { ...checkedHelper(import.meta.dirname, targets[0]), artifact: targets[0] };
}

type Helper = Awaited<ReturnType<typeof selectedHelper>>;

function recordsOf(helper: Helper): LeaseRecords {
  const ask = async (verb: string, input: string) => {
    const child = run(helper.executable, [verb], {
      cwd: dirname(helper.executable),
      env: {},
      timeout: 10_000,
      encoding: "utf8",
      maxBuffer: 1 << 24,
      windowsHide: true,
    });
    child.child.stdin?.on("error", () => undefined);
    child.child.stdin?.end(input);
    return (await child).stdout;
  };
  return {
    list: async () => parseLeftovers(await ask("--leftovers", "")),
    discard: async (nonces) =>
      (await ask("--discard", nonces.map((n) => `${n}\0`).join(""))).split("\n").filter(Boolean),
  };
}

// Several sessions ask for their folders at once after a restart: one look serves them all.
let clearing: Promise<{ cleared: string[]; kept: string[] }> | undefined;
let doubtful: { until: number; kept: string[] } | undefined;
const DOUBT_MS = 5_000;
/** Clears the leases whose holder is gone (ADR-0210). */
function clearDeadLeases(helper: Helper) {
  if (!checkoutWriterSupported(process.platform, process.arch))
    return Promise.resolve({ cleared: [], kept: [] });
  if (doubtful && doubtful.until > Date.now()) return Promise.resolve({ cleared: [], kept: doubtful.kept });
  clearing ??= clearLeftovers(recordsOf(helper))
    .catch(() => ({ cleared: [], kept: [] }))
    .then((result) => {
      doubtful = result.kept.length > 0 ? { until: Date.now() + DOUBT_MS, kept: result.kept } : undefined;
      return result;
    })
    .finally(() => {
      clearing = undefined;
    });
  return clearing;
}

interface CheckoutLaunch {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

// Keep native authority out of serialized options. Each adapter retains only
// the binding passed at its own start, including on a later wake.
const bindings = new WeakMap<StartSessionOptions, CheckoutBinding>();
export function bindAdapter(options: StartSessionOptions, checkout?: CheckoutBinding): StartSessionOptions {
  if (bindings.has(options)) throw unavailable();
  if (checkout) {
    checkout.checkSession(options);
    bindings.set(options, checkout);
  }
  return options;
}

export function adapterCheckout(options: StartSessionOptions): CheckoutBinding | undefined {
  const binding = bindings.get(options);
  binding?.checkSession(options);
  return binding;
}

// The helper receives only a fixed verb on argv and no adapter environment.
// It publishes a second claim before asking for exec permission. Its private
// control channel never becomes the adapter's stdin, stdout or stderr.
function supervise(
  helper: Helper,
  offer: string,
  nonce: string,
  ownerNonce: string,
  launch: CheckoutLaunch,
  check: () => Promise<void>,
  finished: (confirmed: boolean) => void,
) {
  const command = launch.command === "node" ? process.execPath : launch.command;
  const fields = [command, ...launch.args].map((arg) => `A${arg}`);
  fields.push("E");
  for (const [name, value] of Object.entries(launch.env)) {
    if (value === undefined || name === LEASE_MARK) continue;
    if (!name || name.includes("=")) throw unavailable();
    fields.push(`V${name}=${value}`);
  }
  fields.push(`V${LEASE_MARK}=${nonce}`);
  if (launch.signal?.aborted || !isAbsolute(command) || fields.some((s) => s.includes("\0")))
    throw unavailable();
  const payload = Buffer.from(`${fields.join("\0")}\0`);
  if (payload.length > 1048576) throw unavailable();
  const size = Buffer.alloc(4);
  size.writeUInt32LE(payload.length);
  const verified = checkedHelper(dirname(helper.executable), helper.artifact);
  if (verified.marker !== helper.marker) throw unavailable();
  const child = spawn(verified.executable, ["--writer"], {
    cwd: dirname(helper.executable),
    env: {},
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: APART,
  });
  const control = child.stdio[3] as Duplex;
  let ready = false;
  let dispatched = false;
  let confirmed = false;
  let cancelled = false;
  const cancel = () => child.kill("SIGTERM");
  child.kill = (signal = "SIGTERM") => {
    if (control.destroyed || !control.writable) return false;
    cancelled = true;
    if (dispatched) control.write(signal === "SIGKILL" ? "K" : "T");
    else control.end();
    return true;
  };
  launch.signal?.addEventListener("abort", cancel, { once: true });
  child.once("close", () => {
    launch.signal?.removeEventListener("abort", cancel);
    finished(confirmed);
  });
  child.once("error", () => control.destroy());
  control.on("error", () => control.destroy());
  control.on("data", (bytes: Buffer) => {
    for (const message of bytes.toString("latin1")) {
      if (message === "Q" && ready && !confirmed) {
        confirmed = true;
        continue;
      }
      if (message !== "P" || ready) {
        control.destroy();
        return;
      }
      ready = true;
      void (async () => {
        // Reverify even a wake after package maintenance. A replaced sibling
        // or a stale owner cannot receive any adapter credentials.
        const actual = await selectedHelper();
        if (actual.executable !== helper.executable || actual.marker !== helper.marker) throw unavailable();
        await check();
        if (cancelled || !control.writable) return;
        dispatched = true;
        control.write(Buffer.concat([size, payload]));
      })().catch(() => control.end());
    }
  });
  control.write(`${offer}${ownerNonce}\0`);
  return child as ChildProcessWithoutNullStreams;
}

// Whoever ends the daemon's process group must not end what gives the folder back.
const APART = process.platform !== "win32";
/** How long a helper may take to answer, and then to leave by itself. */
const ANSWER_MS = 5_000;

async function claim(cwd: string, tree: Tree) {
  try {
    return await offerClaim(cwd, tree);
  } catch (error) {
    // Busy, or a record that nobody can read: both may be what a helper left when it was killed.
    if ((await clearDeadLeases(await selectedHelper())).cleared.length === 0) throw error;
    return offerClaim(cwd, tree);
  }
}

async function offerClaim(cwd: string, tree: Tree) {
  const helper = await selectedHelper();
  const child = spawn(helper.executable, [], {
    cwd: dirname(helper.executable),
    env: { SystemRoot: process.env.SystemRoot },
    windowsHide: true,
    detached: APART,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let closed = false,
    retiring = false;
  let lost: (() => void) | undefined;
  let report: ((result: string) => void) | undefined;
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => report?.(line));
  child.stdin.on("error", () => report?.("X"));
  child.on("error", () => report?.("X"));
  const done = new Promise<boolean>((resolve) =>
    child.once("close", (code, signal) => {
      closed = true;
      report?.("X");
      if (!retiring) lost?.();
      resolve(retiring && code === 0 && signal === null);
    }),
  );
  const exchange = (input: string) =>
    new Promise<string>((resolve) => {
      if (closed || retiring) {
        resolve("X");
        return;
      }
      const timer = setTimeout(() => {
        // The end of its pipe makes it give the folder back. Killed at once, it could not.
        child.stdin.end();
        setTimeout(() => child.kill("SIGKILL"), ANSWER_MS).unref();
        report?.("X");
      }, ANSWER_MS);
      report = (result) => {
        clearTimeout(timer);
        report = undefined;
        resolve(result);
      };
      child.stdin.write(input);
    });
  const release = async () => {
    if (!retiring && !closed) {
      retiring = true;
      child.stdin.end("R");
      const timeout = setTimeout(() => child.kill("SIGKILL"), ANSWER_MS);
      await done;
      clearTimeout(timeout);
    }
    return done;
  };
  const nonce = randomUUID().replaceAll("-", "");
  const offer = (generation: string) =>
    [cwd, tree.root, tree.cwd, tree.git ? "G" : "N", generation, ""].join("\0");
  const reply = await exchange(offer(nonce));
  if (reply !== helper.marker) {
    await release();
    if (reply === "B") throw new CheckoutBusy(false);
    throw unavailable();
  }
  let tail = Promise.resolve();
  function check(onLoss?: () => void) {
    const next = tail.then(async () => {
      if (onLoss) lost = onLoss;
      if ((await exchange(onLoss ? "D" : "P")) !== "Y") throw unavailable();
    });
    tail = next.catch(() => undefined);
    return next;
  }
  const generations = [nonce];
  return {
    check,
    release,
    /** Whether nothing of this lease is left behind, once its helpers have ended. */
    async cleared() {
      if ((await clearDeadLeases(helper)).kept.some((n) => generations.includes(n))) return false;
      return !(await recordsOf(helper).list()).some((r) => generations.includes(r.nonce));
    },
    launch: (
      options: CheckoutLaunch,
      current: () => Promise<void>,
      finished: (confirmed: boolean) => void,
    ) => {
      if (closed || retiring || !lost) throw unavailable();
      const writer = randomUUID().replaceAll("-", "");
      generations.push(writer);
      return supervise(helper, offer(writer), writer, nonce, options, current, finished);
    },
  };
}

async function identity(path: string): Promise<string> {
  const entry = await stat(path, { bigint: true });
  if (!entry.isDirectory() || entry.ino === 0n) throw unavailable();
  return `${entry.dev}:${entry.ino}`;
}

// A portable lock by itself cannot prove that every writer has exited.
export function checkoutWriterSupported(platform: NodeJS.Platform, arch: string) {
  return (platform === "darwin" || platform === "linux") && (arch === "arm64" || arch === "x64");
}

/** Exercise the exact verified binary and protocol before offering checkout on this socket.
 * A probe uses a disposable identity, never a project or an armed writer. */
export async function checkoutHelperAvailable(): Promise<boolean> {
  if (!checkoutWriterSupported(process.platform, process.arch)) return false;
  try {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), "ocw-probe-")));
    const id = await identity(cwd);
    try {
      const guard = await claim(cwd, { cwd: id, root: id, git: true, parents: new Set() });
      try {
        await guard.check();
      } finally {
        await guard.release();
      }
    } finally {
      if ((await realpath(cwd)) === cwd && (await identity(cwd)) === id) await rmdir(cwd);
    }
    return true;
  } catch {
    return false;
  }
}

async function marker(dir: string): Promise<boolean> {
  try {
    return await isGitMarker(dir);
  } catch {
    throw unavailable();
  }
}

/** Whether `dir/.git` makes `dir` a repository. Claude Code's sandbox leaves empty placeholders such as `.git/hooks`
 * and `.git/config` in a folder that never had Git. Git requires HEAD in every Git directory (`is_git_directory`), so
 * only a `.git` directory without HEAD is a plain folder. Everything else counts as a repository and lets Git decide,
 * so a broken, symlinked or `commondir` layout fails closed instead of admitting a second writer. */
export async function isGitMarker(dir: string): Promise<boolean> {
  const path = join(dir, ".git");
  let entry: Awaited<ReturnType<typeof lstat>>;
  try {
    entry = await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (entry.isFile()) return true;
  if (!entry.isDirectory()) throw new Error("git marker is neither a file nor a directory");
  try {
    await lstat(join(path, "HEAD"));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// A worktree has its own root even when it shares Git metadata with another tree.
// For ordinary directories, track physical parents so overlapping registrations conflict.
async function locate(path: string): Promise<Tree> {
  try {
    let dir = await realpath(path);
    // Registrations are already canonical. A link introduced later points outside that decision.
    if (relative(path, dir) !== "") throw unavailable();
    const cwd = await identity(dir);
    let root = cwd;
    let git = false;
    const parents = new Set<string>();
    for (;;) {
      if (!git && (await marker(dir))) {
        root = await identity(dir);
        git = true;
        parents.clear();
      }
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
      parents.add(await identity(dir));
    }
    return { cwd, root, git, parents };
  } catch {
    throw unavailable();
  }
}

// Read-only plumbing. Never let the launcher's repository selection, hooks, lazy fetches,
// credentials, a remote URL or Git's diagnostic text participate in checkout admission.
async function inspect(cwd: string, args: string[]): Promise<string | null> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  try {
    const { stdout } = await run("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd,
      timeout: 5000,
      maxBuffer: 65536,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: devNull,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
      },
    });
    return stdout.replace(/\r?\n$/, "");
  } catch (error) {
    if ((error as { code?: number }).code === 1) return null;
    throw unavailable();
  }
}

async function snapshot(cwd: string, tree: Tree): Promise<Revision> {
  if (!tree.git) return { kind: "non_git" };
  const top = await inspect(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top || (await identity(top)) !== tree.root) throw unavailable();
  const sha = await inspect(cwd, ["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  if (sha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return { kind: "commit", sha };
  const ref = await inspect(cwd, ["symbolic-ref", "-q", "HEAD"]);
  if (
    sha === null &&
    ref?.startsWith("refs/heads/") &&
    (await inspect(cwd, ["show-ref", "--verify", "--quiet", ref])) === null
  )
    return { kind: "unborn" };
  throw unavailable();
}

/** Only a refused physical claim produces this error. Never classify adapter messages as contention. */
export class CheckoutBusy extends Error {
  constructor(readonly committed: boolean) {
    super("checkout_busy");
  }
}

/** A conflict grants no writer access. Only read immutable Git facts, and fail closed on registration drift. */
async function contention(cwd: string, tree: Tree): Promise<CheckoutBusy> {
  const revision = await snapshot(cwd, tree);
  const now = await locate(cwd);
  if (now.cwd !== tree.cwd || now.root !== tree.root || now.git !== tree.git) throw unavailable();
  return new CheckoutBusy(revision.kind === "commit");
}

// Allocation changes repository-wide metadata. The daemon holds this short, separate
// claim on the common Git directory and reserves the chosen working tree independently.
const allocations = new Map<string, Promise<void>>();
export async function withCheckoutAllocation<T>(
  directory: string,
  effect: (check: () => Promise<void>) => Promise<T>,
): Promise<T> {
  if ((await realpath(directory)) !== directory) throw unavailable();
  const key = await identity(directory);
  const previous = allocations.get(key);
  const finished = Promise.withResolvers<void>();
  allocations.set(key, finished.promise);
  let guard: Awaited<ReturnType<typeof claim>> | undefined;
  try {
    await previous;
    // Other processes use the very same physical identity. Never infer ownership from a timeout.
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        guard = await claim(directory, { cwd: key, root: key, git: true, parents: new Set() });
        break;
      } catch (error) {
        if (!(error instanceof CheckoutBusy) || Date.now() >= deadline) throw unavailable();
        await delay(40);
      }
    }
    const check = () => guard!.check();
    await check();
    const result = await effect(check);
    await check();
    return result;
  } finally {
    try {
      await guard?.release();
    } finally {
      if (allocations.get(key) === finished.promise) allocations.delete(key);
      finished.resolve();
    }
  }
}

export async function reserveCheckout(cwd: string): Promise<CheckoutBinding> {
  const tree = await locate(cwd);
  if (!tree.git) return shareCheckout(cwd, tree);
  for (const active of [...owners.values()])
    if (active.retry && active.tree.root === tree.root) await active.retry();
  // The conflict check and insertion are synchronous. A contender cannot interleave
  // while the owner checks Git or waits for its adapter to start. A shared folder
  // that contains this repository, or that became it, still holds sessions.
  for (const active of [...[...owners.values()].map((o) => o.tree), ...sharing.values()]) {
    if (
      active.root === tree.root ||
      active.cwd === tree.cwd ||
      ((!active.git || !tree.git) && (tree.parents.has(active.root) || active.parents.has(tree.root)))
    )
      throw await contention(cwd, tree);
  }
  // This object is the generation identity. Keep the same owner from arm through
  // cleanup, including while a replacement socket or an idle adapter is absent.
  const generation = Symbol();
  const entry: Reservation = { tree, generation };
  owners.set(tree.root, entry);
  let retired = false;
  let unresolved = false;
  let writes = 0;
  let lease: Awaited<ReturnType<typeof claim>> | undefined;
  let cleanup: Promise<void> | undefined;
  let writer: Promise<void> | undefined;
  let onLoss: (() => void) | undefined;
  let identity: Pick<CheckoutOwner, "instance" | "sessionId"> | undefined;
  const matching = () => {
    const active = owners.get(tree.root);
    return (
      active === entry &&
      active.generation === generation &&
      active.owner?.instance === identity?.instance &&
      active.owner?.sessionId === identity?.sessionId
    );
  };
  const release = async () => {
    retired = true;
    if (writes || writer || !matching()) return;
    cleanup ??= (async () => {
      if (lease && !(await lease.release())) unresolved = true;
      // An unconfirmed close never authorizes another writer. The native
      // record protects other daemons even when this process exits.
      if (unresolved && lease && (await lease.cleared().catch(() => false))) unresolved = false;
      if (!matching()) return;
      if (!unresolved) owners.delete(tree.root);
      else {
        cleanup = undefined;
        entry.retry = release;
      }
    })();
    return cleanup;
  };
  const assertOwned = () => {
    if (retired || unresolved || !matching() || (entry.owner && !entry.owner.current())) throw unavailable();
  };
  const assertCurrent = async () => {
    assertOwned();
    const owner = entry.owner;
    try {
      await owner?.validate?.();
      const current = await locate(cwd);
      if (!lease || current.cwd !== tree.cwd || current.root !== tree.root || current.git !== tree.git)
        throw unavailable();
      await lease.check();
      if (owner !== entry.owner) throw unavailable();
      assertOwned();
    } catch {
      throw unavailable();
    }
  };
  // Stopping the adapter can race a transfer. A successor must wait until the old
  // writer has either landed the file or removed its private temporary file.
  const withWrite = async <T>(effect: () => Promise<T>): Promise<T> => {
    await assertCurrent();
    assertOwned();
    writes++;
    try {
      return await effect();
    } finally {
      writes--;
      if (retired) await release();
    }
  };
  try {
    const guard = await claim(cwd, tree);
    lease = guard;
    const revision = await snapshot(cwd, tree);
    await assertCurrent();
    const physical = { root: tree.root, cwd: tree.cwd, git: tree.git };
    const arm = async (lost: () => void, owner: CheckoutOwner) => {
      assertOwned();
      if (
        !checkoutWriterSupported(process.platform, process.arch) ||
        entry.owner ||
        !owner.sessionId ||
        !owner.current()
      )
        throw unavailable();
      onLoss = lost;
      identity = { sessionId: owner.sessionId, instance: owner.instance };
      entry.owner = Object.freeze({ ...owner });
      await guard.check(() => {
        unresolved = true;
        if (!retired && matching()) lost();
      });
      assertOwned();
    };
    const checkSession = (options: StartSessionOptions) => {
      assertOwned();
      if (
        !entry.owner ||
        entry.owner.sessionId !== options.sessionId ||
        options.cwd !== cwd ||
        options.folderIsolation
      )
        throw unavailable();
    };
    const waitForWriter = async () => {
      if (writer) {
        // A timeout only refuses this wake. It never releases a generation.
        const deadline = Promise.withResolvers<void>();
        const timer = setTimeout(() => deadline.reject(unavailable()), 5000);
        try {
          await Promise.race([writer, deadline.promise]);
        } finally {
          clearTimeout(timer);
        }
      }
      await assertCurrent();
    };
    const startWriter = (options: CheckoutLaunch) => {
      assertOwned();
      if (
        !entry.owner ||
        writer ||
        options.cwd !== cwd ||
        !checkoutWriterSupported(process.platform, process.arch)
      )
        throw unavailable();
      const done = Promise.withResolvers<void>();
      const child = guard.launch(options, assertCurrent, (confirmed) => {
        if (writer !== done.promise) return;
        writer = undefined;
        if (!confirmed) {
          unresolved = true;
          if (!retired && matching()) onLoss?.();
        }
        done.resolve();
        if (retired) void release();
      });
      writer = done.promise;
      return child;
    };
    return {
      revision,
      physical,
      assertCurrent,
      withWrite,
      arm,
      spawn: startWriter,
      checkSession,
      waitForWriter,
      release,
    };
  } catch (err) {
    await release();
    if (err instanceof CheckoutBusy) throw await contention(cwd, tree);
    throw unavailable();
  }
}

/** ADR-0186: a session that can only read. It holds no writer lease, and nothing can be written through its binding. */
export async function readerCheckout(cwd: string): Promise<CheckoutBinding> {
  return shareCheckout(cwd, await locate(cwd), true);
}

/** ADR-0111: a folder without Git admits any number of sessions at once, as before 0.7. No native
 * claim is taken, so sessions in it never refuse each other. It still refuses a live Git writer it
 * overlaps, and a Git writer refuses it. Setting up Git in place keeps the same physical folder. */
async function shareCheckout(cwd: string, tree: Tree, reader = false): Promise<CheckoutBinding> {
  // A reader is no party to who writes: it neither waits for a session nor makes one wait.
  const holders = reader ? new Map<symbol, Tree>() : sharing;
  if (!reader)
    for (const { tree: active } of owners.values()) {
      if (
        active.root === tree.root ||
        active.cwd === tree.cwd ||
        tree.parents.has(active.root) ||
        active.parents.has(tree.root)
      )
        throw await contention(cwd, tree);
    }
  const key = Symbol();
  holders.set(key, tree);
  let retired = false;
  let writes = 0;
  let owner: CheckoutOwner | undefined;
  const assertOwned = () => {
    if (retired || holders.get(key) !== tree || (owner && !owner.current())) throw unavailable();
  };
  const assertCurrent = async () => {
    assertOwned();
    const held = owner;
    try {
      await held?.validate?.();
      const now = await locate(cwd);
      if (now.cwd !== tree.cwd || now.root !== tree.root || held !== owner) throw unavailable();
      assertOwned();
    } catch {
      throw unavailable();
    }
  };
  const release = async () => {
    retired = true;
    if (!writes) holders.delete(key);
  };
  return {
    revision: { kind: "non_git" },
    physical: { root: tree.root, cwd: tree.cwd, git: tree.git },
    assertCurrent,
    async withWrite(effect) {
      if (reader) throw unavailable();
      await assertCurrent();
      writes++;
      try {
        return await effect();
      } finally {
        writes--;
        if (retired) await release();
      }
    },
    async arm(_lost, next) {
      assertOwned();
      if (
        !checkoutWriterSupported(process.platform, process.arch) ||
        owner ||
        !next.sessionId ||
        !next.current()
      )
        throw unavailable();
      owner = Object.freeze({ ...next });
    },
    spawn(launch) {
      assertOwned();
      if (!owner || launch.cwd !== cwd || launch.signal?.aborted) throw unavailable();
      const command = launch.command === "node" ? process.execPath : launch.command;
      return spawn(command, [...launch.args], {
        cwd,
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(launch.signal ? { signal: launch.signal } : {}),
      });
    },
    waitForWriter: assertCurrent,
    checkSession(options) {
      assertOwned();
      if (!owner || owner.sessionId !== options.sessionId || options.cwd !== cwd || options.folderIsolation)
        throw unavailable();
    },
    release,
  };
}
