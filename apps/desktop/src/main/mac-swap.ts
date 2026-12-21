// The macOS swap (07.13.1, D-05), run by the detached helper (`mac-swap-helper.ts`, standalone Node) that the app
// starts on its way out. It reads only its argv, validated again here: it waits (bounded) for the app's pid and, when
// one is given, its daemon's pid to exit, renames the installed `OCW.app` to `.OCW.app.old-<ts>` and the staged
// bundle to `OCW.app` (one volume, so both are atomic renames), renames the old bundle back if the second rename fails
// (rollback), removes the old bundle and the staging folder only after success, writes `update-result.json` (outcome,
// version, reason, time; never a path) for the next start and relaunches with `/usr/bin/open` when asked. It prints
// nothing, spawns no shell and listens on nothing. No Electron imports: the helper bundle must run without Electron's
// main-process modules (unit-tested).

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { chmod, lstat, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { z } from "zod";
import { UNSIGNED_RELEASE_BUILD } from "./build-flags.ts";
import { PRODUCTION_RELEASE_POLICY } from "./release-policy.ts";
// Only a stable `x.y.z` (D-02) or a Staging build's `x.y.z-staging.N` (ADR-0109): the version also names the staging
// folder, so nothing else may reach a path.
import { UPDATE_VERSION } from "./update-channel.ts";

export const APP_NAME = "OCW.app";
export const RESULT_FILE = "update-result.json";
export const stagingDirName = (version: string) => `.ocw-update-${version}`;

export const BUNDLE_ID = "dev.ocw.desktop";

// A publisher decision is compiled into the app and its standalone helper.
// A feed, the helper's argv and a local setting cannot provide this value.
export function approvedMacTeam(): string | undefined {
  return PRODUCTION_RELEASE_POLICY.macTeam ?? undefined;
}

/** ADR-0105: an unsigned release build accepts an ad-hoc seal instead of a Developer ID team. Compiled in like the
 * team; a symbol, so no feed, argv or setting can spell it. */
export const UNSIGNED_PUBLISHER: unique symbol = Symbol("unsigned release build");
export type MacPublisher = string | typeof UNSIGNED_PUBLISHER | undefined;

/** The publisher this build accepts: the ad-hoc seal in an unsigned release build, else the approved team. */
export function approvedMacPublisher(): MacPublisher {
  return UNSIGNED_RELEASE_BUILD ? UNSIGNED_PUBLISHER : approvedMacTeam();
}

export type RunTool = (
  cmd: string,
  args: readonly string[],
  opts: { timeoutMs: number },
) => Promise<{ stdout: string }>;

export const runTool: RunTool = (cmd, args, { timeoutMs }) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args],
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) reject(new Error("Mac verification failed"));
        else resolve({ stdout: cmd === "/usr/bin/codesign" && args.includes("--display") ? stderr : stdout });
      },
    );
  });

export type AssessmentFailure =
  | "wrong_publisher"
  | "wrong_bundle"
  | "wrong_version"
  | "seal_invalid"
  | "ticket_invalid"
  | "assessment_failed"
  | "quarantine_invalid";
export class MacAssessmentError extends Error {
  readonly code: AssessmentFailure;
  constructor(code: AssessmentFailure) {
    super("Mac verification failed");
    this.code = code;
  }
}

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const seal = /^[0-9a-f]{64}$/;
const bindingFormat = /^[0-9a-f]{64}\.[0-9a-f]{64}$/;

/** Shared by extraction and both last-use checks. The preview-only call
 * validates the development seal and identity but can never yield a binding.
 * An unsigned release build (ADR-0105) binds the ad-hoc seal's code directory
 * hash instead of a Developer ID team, ticket, assessment and quarantine. */
export async function assessMacApp(
  app: string,
  version: string,
  run: RunTool,
  team: MacPublisher,
  previewOnly = false,
): Promise<string | null> {
  async function read(code: AssessmentFailure, tool: string, args: string[], timeoutMs = 120_000) {
    try {
      return (await run(tool, args, { timeoutMs })).stdout.trim();
    } catch {
      throw new MacAssessmentError(code);
    }
  }
  const codesign = "/usr/bin/codesign";
  const strict = ["--verify", "--strict", "--all-architectures"];
  await read("seal_invalid", codesign, [...strict, "--deep", app]);
  for (const [name, expected, reason] of [
    ["CFBundleIdentifier", BUNDLE_ID, "wrong_bundle"],
    ["CFBundleShortVersionString", version, "wrong_version"],
  ] as const) {
    const actual = await read(
      reason,
      "/usr/bin/plutil",
      ["-extract", name, "raw", "-o", "-", join(app, "Contents", "Info.plist")],
      30_000,
    );
    if (actual !== expected) throw new MacAssessmentError(reason);
  }
  if (previewOnly) return null;
  if (team === UNSIGNED_PUBLISHER) {
    const details = await read("seal_invalid", codesign, ["--display", "--verbose=4", app]);
    const hash = /^CDHash=([a-f0-9]{40})$/m.exec(details)?.[1];
    if (!hash) throw new MacAssessmentError("seal_invalid");
    return sha256(JSON.stringify([BUNDLE_ID, version, "unsigned", hash]));
  }
  if (!team || !/^[A-Z0-9]{10}$/.test(team)) throw new MacAssessmentError("wrong_publisher");

  // Apple's Developer ID Application chain (TN3127), also required on both
  // publisher-owned native resources excluded from builder's signing pass.
  const requirement =
    "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists " +
    "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists " +
    `and certificate leaf[subject.OU] = "${team}"`;
  const daemon = join(app, "Contents", "Resources", "daemon");
  for (const [path, identifier] of [
    [app, BUNDLE_ID],
    [join(daemon, "ocw-checkout"), "dev.ocw.runtime.checkout"],
    [join(daemon, "ocw-folders"), "dev.ocw.runtime.folders"],
  ] as const) {
    await read("wrong_publisher", codesign, [
      ...strict,
      `-R=${requirement} and identifier "${identifier}"`,
      path,
    ]);
  }
  const details = await read("wrong_publisher", codesign, ["--display", "--verbose=4", app]);
  const hash = /^CDHash=([a-f0-9]{40})$/m.exec(details)?.[1];
  if (
    !hash ||
    !details.split(/\r?\n/).includes(`TeamIdentifier=${team}`) ||
    !/^Authority=Developer ID Application: .+$/m.test(details) ||
    !/^Timestamp=\S/m.test(details) ||
    !/^CodeDirectory .*flags=.*\bruntime\b/m.test(details)
  )
    throw new MacAssessmentError("wrong_publisher");
  await read("ticket_invalid", "/usr/bin/xcrun", ["stapler", "validate", app]);
  await read("assessment_failed", "/usr/sbin/spctl", ["--assess", "--type", "execute", app]);
  // Require the quarantine marker throughout delivery. Never clear it or
  // propagate its provenance in argv, errors or update-result.json.
  const quarantine = await read(
    "quarantine_invalid",
    "/usr/bin/xattr",
    ["-p", "com.apple.quarantine", app],
    30_000,
  );
  if (!/^[0-9a-f]{4,8};[0-9a-f]{1,16};[^;\r\n]{0,256};[0-9a-z-]{0,128}$/i.test(quarantine))
    throw new MacAssessmentError("quarantine_invalid");
  return sha256(JSON.stringify([BUNDLE_ID, version, team, hash, quarantine]));
}

/** Track the installation and private stage across process exit. The old
 * directory retains its device and inode when the first rename succeeds. */
export function swapBinding(installed: string, staged: string, approved: string) {
  if (!seal.test(approved)) throw new HelperArgsError();
  const stage = dirname(staged);
  const original = bundleIdentity(installed);
  const proposed = bundleIdentity(staged);
  const meta = lstatSync(stage, { bigint: true });
  if (
    !meta.isDirectory() ||
    (process.platform !== "win32" &&
      ((meta.mode & 0o7777n) !== 0o700n || meta.uid !== BigInt(process.getuid?.() ?? -1)))
  )
    throw new HelperArgsError();
  return `${original}.${sha256(JSON.stringify([original, proposed, approved]))}`;
}

function bundleIdentity(bundle: string) {
  const ids = [dirname(bundle), bundle].map((path) => {
    const st = lstatSync(path, { bigint: true });
    if (!st.isDirectory() || !st.ino || realpathSync(path) !== path) throw new HelperArgsError();
    return [st.dev.toString(), st.ino.toString()];
  });
  return sha256(JSON.stringify(ids));
}

async function requireVacant(path: string) {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new HelperArgsError();
}

/** The last swap's outcome, read (and deleted) at the next start. Strict, and no field can hold a path. */
export const SwapResult = z.strictObject({
  outcome: z.enum(["installed", "failed"]),
  version: z.string().regex(UPDATE_VERSION),
  reason: z.enum(["app_still_running", "swap_failed", "rollback_failed", "install_failed"]).optional(),
  at: z.iso.datetime(),
});
export type SwapResult = z.infer<typeof SwapResult>;
type FailReason = NonNullable<SwapResult["reason"]>;

export interface HelperArgs {
  appPid: number;
  /** null: no daemon to wait for (already stopped, paused or external). */
  daemonPid: number | null;
  installedApp: string;
  stagedApp: string;
  resultFile: string;
  version: string;
  relaunch: boolean;
  binding: string;
}

const PID = /^\d{1,10}$/;
const MAX_PID = 2_147_483_647;

class HelperArgsError extends Error {
  constructor() {
    super("invalid swap helper arguments");
    this.name = "HelperArgsError";
  }
}

const cleanAbsolute = (p: string) => isAbsolute(p) && normalize(p) === p && !p.endsWith("/");

function pid(value: string | undefined, min: number): number {
  if (value === undefined || !PID.test(value)) throw new HelperArgsError();
  const n = Number(value);
  if (n < min || n > MAX_PID) throw new HelperArgsError();
  return n;
}

/**
 * `[appPid, daemonPid, installedApp, stagedApp, resultFile, version, relaunch, binding]`. The staged app must be
 * `<installedApp's folder>/.ocw-update-<version>/OCW.app`; `daemonPid` `0` means there is no daemon to wait for.
 * Throws a fixed error (never naming a path) on anything else.
 */
export function parseHelperArgs(argv: readonly string[]): HelperArgs {
  if (argv.length !== 8) throw new HelperArgsError();
  const [appPidArg, daemonPidArg, installedApp, stagedApp, resultFile, version, relaunch, binding] = argv;
  if (!binding || !bindingFormat.test(binding)) throw new HelperArgsError();
  const appPid = pid(appPidArg, 1);
  const daemon = pid(daemonPidArg, 0);
  if (version === undefined || !UPDATE_VERSION.test(version)) throw new HelperArgsError();
  if (installedApp === undefined || !cleanAbsolute(installedApp) || basename(installedApp) !== APP_NAME) {
    throw new HelperArgsError();
  }
  if (stagedApp !== join(dirname(installedApp), stagingDirName(version), APP_NAME))
    throw new HelperArgsError();
  if (resultFile === undefined || !cleanAbsolute(resultFile) || basename(resultFile) !== RESULT_FILE) {
    throw new HelperArgsError();
  }
  if (relaunch !== "0" && relaunch !== "1") throw new HelperArgsError();
  return {
    appPid,
    daemonPid: daemon === 0 ? null : daemon,
    installedApp,
    stagedApp,
    resultFile,
    version,
    relaunch: relaunch === "1",
    binding,
  };
}

/**
 * Whether a process exists. Only a pid ≥ 1 is ever signalled: `kill(0, …)` and negative pids address process groups
 * (pid 0 is the caller's own group, always alive), so they answer false without a signal. EPERM means it exists.
 */
export function isProcessAlive(target: number): boolean {
  if (!Number.isSafeInteger(target) || target < 1) return false;
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

export interface SwapDeps {
  isAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  openApp?: (app: string) => void;
  now?: () => number;
  rename?: (from: string, to: string) => Promise<void>;
  assess?: (app: string, version: string) => Promise<string | null>;
}

const POLL_MS = 200;
const APP_WAIT_MS = 60_000;
const DAEMON_WAIT_MS = 30_000;

const defaultOpen = (app: string) => {
  const child = spawn("/usr/bin/open", [app], { detached: true, stdio: "ignore" });
  child.once("error", () => undefined);
  child.unref();
};

/** Swaps the bundle once the app (and its daemon) exited; never throws, always writes a result when it can. */
export async function runSwap(args: HelperArgs, deps: SwapDeps = {}): Promise<SwapResult> {
  const isAlive = deps.isAlive ?? isProcessAlive;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const openApp = deps.openApp ?? defaultOpen;
  const now = deps.now ?? Date.now;
  const move = deps.rename ?? rename;

  const waitGone = async (target: number, boundMs: number): Promise<boolean> => {
    for (let polls = Math.ceil(boundMs / POLL_MS); isAlive(target); polls -= 1) {
      if (polls <= 0) return false;
      await sleep(POLL_MS);
    }
    return true;
  };

  const finish = async (outcome: SwapResult["outcome"], reason?: FailReason): Promise<SwapResult> => {
    const result: SwapResult = SwapResult.parse({
      outcome,
      version: args.version,
      ...(reason ? { reason } : {}),
      at: new Date(now()).toISOString(),
    });
    const tmp = `${args.resultFile}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(result)}\n`, { mode: 0o600 });
      await chmod(tmp, 0o600);
      await move(tmp, args.resultFile);
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
    return result;
  };
  const original = (path: string) => {
    try {
      return args.binding.startsWith(`${bundleIdentity(path)}.`);
    } catch {
      return false;
    }
  };
  const relaunch = (installed = false) => {
    if (!args.relaunch || (!installed && !original(args.installedApp))) return;
    try {
      openApp(args.installedApp);
    } catch {
      // nothing to report to: the result file already says what happened
    }
  };

  // A running app cannot be replaced, and `open` would only bring it to the front: wait for it first.
  if (!(await waitGone(args.appPid, APP_WAIT_MS))) return finish("failed", "app_still_running");
  if (args.daemonPid !== null && !(await waitGone(args.daemonPid, DAEMON_WAIT_MS))) {
    const out = await finish("failed", "app_still_running");
    relaunch();
    return out;
  }

  const parent = dirname(args.installedApp);
  const old = join(parent, `.OCW.app.old-${now()}`);
  const assess =
    deps.assess ?? ((app, version) => assessMacApp(app, version, runTool, approvedMacPublisher()));
  const check = async (prior: string, destination: string) => {
    const approved = await assess(args.stagedApp, args.version);
    await requireVacant(destination);
    if (!approved || swapBinding(prior, args.stagedApp, approved) !== args.binding)
      throw new HelperArgsError();
  };
  try {
    await check(args.installedApp, old);
    await move(args.installedApp, old);
  } catch {
    const out = await finish("failed", "swap_failed");
    relaunch();
    return out;
  }
  try {
    await check(old, args.installedApp);
    await move(args.stagedApp, args.installedApp);
  } catch {
    // rollback: the original bundle goes back to its path
    try {
      await requireVacant(args.installedApp);
      if (!original(old)) throw new HelperArgsError();
      await move(old, args.installedApp);
    } catch {
      const out = await finish("failed", "rollback_failed");
      // Review WR-04: no OCW.app is left; the old bundle, hidden under its dot name, is the only working copy. It is
      // opened where it is (relaunch asked or not), so the person keeps an app and reads the notice.
      if (original(old)) {
        try {
          openApp(old);
        } catch {
          // the result file already says what happened
        }
      }
      return out;
    }
    const out = await finish("failed", "swap_failed");
    relaunch();
    return out;
  }
  if (original(old)) await rm(old, { recursive: true, force: true }).catch(() => undefined);
  await rm(dirname(args.stagedApp), { recursive: true, force: true }).catch(() => undefined);
  const out = await finish("installed");
  relaunch(true);
  return out;
}
