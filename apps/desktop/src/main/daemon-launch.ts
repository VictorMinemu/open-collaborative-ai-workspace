// The packaged daemon uses the reviewed standalone runtime. Only development
// can use Electron's Node mode. The private identity pipe is single-use.

import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve, win32 } from "node:path";
import type { Duplex } from "node:stream";
import { z } from "zod";
import {
  type DesktopControl,
  type DesktopIdentity,
  sendDesktopLaunch,
} from "../../../local-runtime/src/desktop-identity.js";
import { standaloneDaemon } from "../../scripts/runtime-inputs.mjs";
import { AppUpdateHoldAnswer, type DaemonStatusPayload } from "../shared/ipc.js";
import type { DaemonSupervisor } from "./supervisor.js";

/** The shell cannot recover descriptor 3 from an adopted daemon. Offer
 * a separate native action only when its last verified report is idle. */
export function folderRestoreState(platform: NodeJS.Platform, report: DaemonStatusPayload | null) {
  if (platform !== "darwin" && platform !== "linux")
    return { enabled: false, message: "Local folders are unavailable on this platform." };
  if (!report?.paired || !report.connected || !report.appUpdate)
    return { enabled: false, message: "Reconnect this computer to restore local folders." };
  if (report.appUpdate.running !== 0 || report.appUpdate.state !== "idle")
    return { enabled: false, message: "Local folders are unavailable while work is running." };
  return { enabled: true, message: "Local folders need a new private connection." };
}

interface RestoreOptions {
  instanceId: string;
  supervisor: Pick<DaemonSupervisor, "instanceId" | "report" | "stopForHold">;
  allowed: () => boolean;
  hold: (drain: false) => Promise<unknown>;
  release: (holdId: string) => Promise<unknown>;
  launch: () => Promise<void>;
}

/** A deliberate action, separate from folder IPC. No intent or previous
 * consent is replayed. Only a fresh owner with a new pipe can accept a call. */
export async function restoreLocalFolders(opts: RestoreOptions): Promise<boolean> {
  const { instanceId, supervisor, allowed } = opts;
  const current = () => allowed() && supervisor.instanceId === instanceId;
  if (!current() || !folderRestoreState(process.platform, supervisor.report).enabled) return false;
  let owned: string | undefined;
  try {
    const receipt = AppUpdateHoldAnswer.parse(await opts.hold(false));
    if (!receipt.holdId || !z.uuid().safeParse(receipt.holdId).success) return false;
    owned = receipt.holdId;
    if (!current() || receipt.blocked || !receipt.held || receipt.state !== "held" || receipt.running !== 0)
      return false;
    if (!(await supervisor.stopForHold({ instanceId, holdId: owned }, allowed))) return false;
    owned = undefined;
    if (!allowed()) return false;
    await opts.launch();
    return true;
  } catch {
    return false;
  } finally {
    // Only release our own hold on the same instance. A lost receipt,
    // including another caller's hold, confers no release authority.
    if (owned) await opts.release(owned).catch(() => undefined);
  }
}

export interface LaunchContext {
  protectedLaunch?: boolean;
  isPackaged: boolean;
  /** `app.getAppPath()`: apps/desktop in dev. */
  appPath: string;
  /** `process.resourcesPath` in the packaged app. */
  resourcesPath: string;
  /** Electron binary (`process.execPath`). */
  execPath: string;
  env: NodeJS.ProcessEnv;
}

export interface DaemonCommand {
  command: string;
  args: string[];
  cwd: string;
  /** True when `command` is the Electron binary and must run in Node mode. */
  electronAsNode: boolean;
}

export function resolveDaemonCommand(ctx: LaunchContext): DaemonCommand {
  if (ctx.isPackaged) {
    // A protected start is tied to this process's installed archive. The
    // runtime also verifies the embedded inventory on every packaged start.
    const executable =
      process.platform === "darwin" ? "MacOS/OCW" : process.platform === "win32" ? "OCW.exe" : "ocw";
    if (
      ctx.protectedLaunch &&
      (ctx.appPath !== join(ctx.resourcesPath, "app.asar") ||
        ctx.execPath !== join(ctx.resourcesPath, "..", executable))
    )
      throw new Error("Standalone runtime refused");
    const { command, entry, cwd } = standaloneDaemon(ctx.resourcesPath);
    return { command, args: [entry, "run"], cwd, electronAsNode: false };
  }
  const entry =
    (ctx.protectedLaunch ? undefined : ctx.env.OCW_DAEMON_ENTRY) ??
    resolve(ctx.appPath, "..", "local-runtime", "bin", "ocw-runtime");
  const node = ctx.protectedLaunch ? undefined : ctx.env.OCW_DAEMON_NODE;
  return {
    command: node ?? ctx.execPath,
    args: [entry, "run"],
    cwd: dirname(dirname(entry)),
    electronAsNode: node === undefined,
  };
}

// Preserve the local profile, platform locations, CLI search and explicit
// runtime policy. No ambient loader flags, inspector settings, credentials,
// control endpoints or app update instructions cross this boundary.
const INHERIT = new Set([
  "HOME",
  "USER",
  "USERNAME",
  "LOGNAME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SystemRoot",
  "SYSTEMROOT",
  "WINDIR",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "ComSpec",
  "SystemDrive",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "TZ",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "NO_COLOR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_STATE_HOME",
  "APPIMAGE",
  "APPDIR",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "OCW_HOME",
  "OCW_LOG_LEVEL",
  "OCW_PROJECTS_ROOT",
  "OCW_ALLOW_FULL_ACCESS",
  "OCW_ALLOW_BROWSER",
  "OCW_ALLOW_TERMINAL",
  "OCW_BROWSER_SANDBOX",
  "OCW_BROWSERS_DIR",
  "OCW_RUNTIME_UPDATES",
]);
const DEVELOPMENT = new Set(["OCW_RUNTIME_FAKE", "OCW_RUNTIME_FAKE_CLI", "OCW_RUNTIME_FAKE_DELAY_MS"]);

/** Common user tool locations; apps launched from Finder get a minimal PATH. */
export function augmentPath(path: string | undefined, home = homedir()): string {
  const parts = (path ?? "/usr/bin:/bin:/usr/sbin:/sbin").split(delimiter).filter(Boolean);
  for (const extra of [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]) {
    if (!parts.includes(extra)) parts.push(extra);
  }
  return parts.join(delimiter);
}

/** A plain semver (`0.5.0`, `0.5.0-rc.1`), bounded like `DeviceInfo.appVersion`; anything else is not reported. */
const APP_VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function buildDaemonEnv(
  base: NodeJS.ProcessEnv,
  opts: {
    token?: null;
    apiUrl: string | null;
    electronAsNode: boolean;
    home?: string;
    /** `app.getVersion()`: the daemon reports it as `DeviceInfo.appVersion` (07.13, D-18, PD-21). */
    appVersion?: string;
  },
): NodeJS.ProcessEnv {
  // Node propagates its own coverage path even with a fresh child environment
  // unless the caller supplies this explicit, omitted-at-spawn value.
  const env: NodeJS.ProcessEnv = { NODE_V8_COVERAGE: undefined };
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (INHERIT.has(k) || (opts.electronAsNode && DEVELOPMENT.has(k))) env[k] = v;
  }
  env.PATH = augmentPath(base.PATH ?? base.Path, opts.home);
  if (opts.electronAsNode) env.ELECTRON_RUN_AS_NODE = "1";
  if (opts.apiUrl) env.OCW_SERVER_URL = opts.apiUrl;
  // This marker only demands the private handshake. It grants no authority itself.
  env.OCW_DESKTOP_SUPERVISED = "2";
  // 07.16 PD-18: tells the daemon it runs under the desktop app (an inherited value is replaced); the server honours
  // the isolated-server mark only for headless services.
  env.OCW_RUNTIME_HOST = "desktop";
  // An inherited value is always dropped above: only this app's own version is reported.
  if (opts.appVersion && opts.appVersion.length <= 64 && APP_VERSION.test(opts.appVersion)) {
    env.OCW_APP_VERSION = opts.appVersion;
  }
  return env;
}

/**
 * The daemon's descriptors: its log on 1 and 2, the folder channel on 3 (paired only) and the one-shot handoff on 4.
 * Both channels are two-way. Windows opens the child's end of a plain "pipe" for synchronous I/O, where the daemon's
 * pending read blocks the challenge it must write first; "overlapped" is the same as "pipe" everywhere else.
 */
export function daemonStdio(log: number | "ignore", paired: boolean): ("ignore" | "overlapped" | number)[] {
  return ["ignore", log, log, paired ? "overlapped" : "ignore", "overlapped"];
}

export function prepareDesktopLaunch(identity: DesktopIdentity | null, control?: DesktopControl) {
  const folderSecret = identity ? randomBytes(32).toString("hex") : null;
  let pending: { identity: DesktopIdentity | null; control: DesktopControl | undefined } | undefined = {
    identity,
    control,
  };
  return {
    folderSecret,
    async transfer(pipe: Duplex, childPid: number) {
      if (pending === undefined) {
        pipe.destroy();
        throw new Error("Desktop handoff refused");
      }
      const current = pending;
      pending = undefined;
      await sendDesktopLaunch(pipe, childPid, current.identity, folderSecret, current.control);
    },
  };
}

/**
 * Review WR-03: the folder an update replaces (the NSIS installer kills every process under it; the macOS swap renames
 * and removes the bundle; the AppImage mount goes with the old app). Null unpackaged or outside an app bundle.
 */
export function installRoot(ctx: {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  execPath: string;
  env: NodeJS.ProcessEnv;
}): string | null {
  if (!ctx.isPackaged) return null;
  switch (ctx.platform) {
    case "darwin":
      return /^(\/.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(ctx.execPath)?.[1] ?? null;
    case "win32":
      return win32.dirname(ctx.execPath);
    case "linux":
      return ctx.env.APPIMAGE && ctx.env.APPDIR ? ctx.env.APPDIR : dirname(ctx.execPath);
    default:
      return null;
  }
}

/**
 * Review WR-03: Windows' fallback stop when the daemon did not stop itself in time: `taskkill` from System32 over the
 * daemon's whole process tree (its CLIs and browser children included), with a fixed argv and never a shell.
 */
export function killTreeCommand(
  pid: number,
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } | null {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  const systemRoot = env.SystemRoot && win32.isAbsolute(env.SystemRoot) ? env.SystemRoot : "C:\\Windows";
  return {
    command: win32.join(systemRoot, "System32", "taskkill.exe"),
    args: ["/PID", String(pid), "/T", "/F"],
  };
}

export function ocwHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.OCW_HOME ? resolve(env.OCW_HOME) : join(homedir(), ".ocw");
}
