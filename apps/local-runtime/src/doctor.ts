// `ocw-runtime doctor [--json]` (07.12, HSR-05, D-05, D-06, PD-12): one command that tells a server admin everything
// between this machine and a working Work Zone device, each check `ok | warn | fail` with one fix line. Every probe is
// injected (`DoctorDeps`); `createDoctorDeps` composes the real ones. The output is safe to paste into an issue: no
// device or workspace name, credentials or private paths. Only public health and version checks accompany
// the daemon's signed exchange. No credential or session state changes.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import {
  AccountPoolPreview,
  type AccountSourcePreview,
  CODEX_SANDBOX_UNAVAILABLE_MESSAGE,
  compatibilityOf,
  RUNTIME_COMPATIBILITY_MANIFEST,
  RUNTIME_ROUTES,
  RuntimeCompatibility,
  type RuntimeCompatibilityManifest,
  RuntimeDistManifest,
  type RuntimeId,
  RuntimeInfo,
  RuntimeUpdatesLevel,
  type RuntimeUpdatesLevelSource,
  runtimeAccountState,
  runtimeAccountStateText,
  runtimeCanStart,
} from "@ocw/contracts";
import { DeviceExchangeChallenge } from "@ocw/protocol";
import { z } from "zod";
import {
  APPARMOR_PROFILE_PATH,
  appArmorFixLine,
  aptInstallLine,
  browsersRoot,
  type InstalledBrowser,
  installedBrowser,
  missingLinuxLibraries,
  type OsRelease,
  readOsRelease,
} from "./browser/install.js";
import { CFT_VERSION, type CftPlatform, cftPlatformOf } from "./browser/pins.js";
import { detectClaudeCode } from "./claude/detect.js";
import { detectCodex } from "./codex/detect.js";
import {
  legacyDeviceSource,
  loadConfig,
  ProjectRegistry,
  type RuntimeConfig,
  resolveBrowser,
  resolveHostKind,
  resolveRuntimeUpdates,
  savedDeviceReference,
} from "./config.js";
import { controlSocketPath, serviceControlClient } from "./control-socket.js";
import { DeviceTokenRejectedError, signedExchange } from "./daemon.js";
import { verifyServiceKey } from "./device-key-store.js";
import { normalizeServerUrl } from "./enroll.js";
import { findExecutable } from "./exec-path.js";
import { isGitRepo } from "./git.js";
import { installedBundlePath, type RuntimeInstallInfo, readInstallInfo } from "./install-info.js";
import { readSelfUpdateMarker, type SelfUpdateMarker } from "./maintenance/self-update.js";
import { type PairingAuthority, resolvePairingAuthority } from "./pair.js";
import { CLONE_GIT_FIXED_RELEASES, gitVersionSupportsClone, MIN_CLONE_GIT_VERSION } from "./project-clone.js";
import {
  PROJECTS_ROOT_REFUSAL_SENTENCES,
  type ProjectsRootState,
  projectsRootStatus,
} from "./projects-root.js";
import { contain, redact } from "./sanitize.js";
import { ServiceDaemonStatus } from "./service/owner.js";
import type { ServiceEnvSummary, ServiceStatus } from "./service/types.js";

// ---------------------------------------------------------------- report (local only, never sent anywhere)

/** The checks, in the order they run and print (PD-12). Fixed: later plans and `--json` readers rely on it. */
import { folderIsolationGuidance, probeFolderIsolation } from "./local-folders/isolation.js";

export const DOCTOR_CHECK_IDS = [
  "node",
  "runtime",
  "pairing",
  "server",
  "daemon",
  "service",
  "claude-code",
  "codex",
  "runtimes",
  "browser",
  "git",
  "projects",
  "project-creation",
  "updates",
  "service-env",
] as const;
export const DoctorCheckId = z.enum(DOCTOR_CHECK_IDS);
export type DoctorCheckId = z.infer<typeof DoctorCheckId>;

export const DoctorStatus = z.enum(["ok", "warn", "fail"]);
export type DoctorStatus = z.infer<typeof DoctorStatus>;

export const DoctorCheck = z.strictObject({
  id: DoctorCheckId,
  status: DoctorStatus,
  /** What was found, one line. */
  summary: z.string(),
  /** What to run or do about it, one line; null when there is nothing to do (an ok may still name an option). */
  fix: z.string().nullable(),
});
export type DoctorCheck = z.infer<typeof DoctorCheck>;

export const DoctorReport = z.strictObject({
  /** The OS account whose sign-ins and files were checked (RESEARCH Pitfall 12). */
  account: z.string(),
  /** Retained for report readers. Private diagnostics omit machine names. */
  device: z.string().nullable(),
  checks: z.array(DoctorCheck),
  /** Private diagnostics omit the workspace host. */
  link: z.string().nullable(),
  counts: z.strictObject({
    ok: z.number().int().min(0),
    warn: z.number().int().min(0),
    fail: z.number().int().min(0),
  }),
  checkedAt: z.string(),
});
export type DoctorReport = z.infer<typeof DoctorReport>;

// ---------------------------------------------------------------- probes

/** The daemon's `status` answer over the control socket, as far as the doctor reads it (unknown keys ignored). */
export const DaemonStatusView = z.object({
  paired: z.boolean(),
  connected: z.boolean(),
  serverUrl: z.string().optional(),
  deviceName: z.string().optional(),
  runtimes: z.array(RuntimeInfo).default([]),
  projects: z.number().optional(),
  runtimeUpdates: z
    .object({
      localLevel: RuntimeUpdatesLevel,
      localLevelSource: z.enum(["env", "config"]).optional(),
      effectiveLevel: RuntimeUpdatesLevel.optional(),
      runtimes: z
        .array(z.object({ runtime: z.string(), installedCompatibility: z.string() }).loose())
        .default([]),
    })
    .loose()
    .optional(),
  /** 07.18.1 (D-12): what serves each runtime on this device, as the server told the daemon (absent before 07.18.1). */
  // Review clients IN-03: a value from a daemon of another build drops only the sources (as the desktop app does).
  accountSources: AccountPoolPreview.optional().catch(undefined),
  sessions: z.array(z.unknown()).default([]),
});
export type DaemonStatusView = z.infer<typeof DaemonStatusView>;

/** One registered project as the doctor sees it: the absolute path stays local and is only shown home-relative. */
export interface DoctorProject {
  name: string;
  path: string;
  exists: boolean;
  isGitRepo: boolean;
}

/** Every fact the doctor needs, each one function so tests inject them (no real server, CLI or `~/.ocw`). */
export interface DoctorDeps {
  folderIsolation?: () => ReturnType<typeof probeFolderIsolation>;
  /** `process.versions.node`. */
  nodeVersion: () => string;
  /** The OS account running the doctor. */
  account: () => string;
  config: () => Promise<RuntimeConfig>;
  /** Read-only protected identity check. Never returns credentials or raw provider errors. */
  identity: (service: ServiceStatus | null) => Promise<ServiceIdentityState>;
  /** The install record; null in a development checkout. */
  installInfo: () => Promise<RuntimeInstallInfo | null>;
  /** sha256 of the installed bundle file; null when there is none. */
  bundleSha256: () => Promise<string | null>;
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** The daemon's status; null when no daemon answers on the control socket. */
  controlStatus: () => Promise<DaemonStatusView | null>;
  service: () => Promise<ServiceStatus>;
  serviceEnv: () => Promise<ServiceEnvSummary>;
  detectClaude: () => Promise<RuntimeInfo>;
  detectCodex: () => Promise<RuntimeInfo>;
  /** `git --version`'s version, or null when git is missing. */
  git: () => Promise<string | null>;
  projects: () => Promise<DoctorProject[]>;
  /** This device's runtime CLI updates level (07.11), used when no daemon answers. */
  updatesLevel: () => Promise<{ level: RuntimeUpdatesLevel; source: RuntimeUpdatesLevelSource }>;
  /** The OS home directory: paths under it print as `~/…`, others as `<outside home>`. */
  homeDir: () => string;
  now: () => Date;
  /** The 07.11 compatibility manifest used when no daemon reports one (default: the bundled copy). */
  compatibility?: () => RuntimeCompatibilityManifest;
  /**
   * 07.17.1 (D-07, PD-20): the self-update run marker (`<home>/runtime/self-update.json`), or null. It outlives the
   * daemon's exit; a marker while no daemon runs is an update that did not come back.
   */
  selfUpdateMarker: () => Promise<SelfUpdateMarker | null>;
  /** Review IN-02: this runtime's `OCW_HOME` (default `~/.ocw`), so the way back names the right directory. */
  ocwHome?: () => string;
  /** 07.13 (D-10, PD-18): the device owner's browser opt-in and sandbox mode (`resolveBrowser`). */
  browser: () => Promise<ReturnType<typeof resolveBrowser>>;
  /** This machine's Chrome for Testing platform; null when no build is pinned for it. */
  browserPlatform: () => CftPlatform | null;
  /** The pinned headless shell under `browsersRoot`, or null. */
  installedBrowser: () => Promise<InstalledBrowser | null>;
  /** Linux: the sonames `ldd` cannot find for the executable; empty elsewhere. */
  missingLibraries: (executable: string) => Promise<string[]>;
  /** Linux: `/etc/os-release`; null elsewhere. */
  osRelease: () => Promise<OsRelease | null>;
  /** Linux: the AppArmor profile line when user namespaces are restricted (Pitfall 4); null otherwise. */
  appArmorFix: (executable: string) => Promise<string | null>;
  /** Whether this daemon runs in a container (`/.dockerenv` or `/run/.containerenv`, PD-18). */
  inContainer: () => boolean;
  /** 07.22 (D-04): whether this device has a usable projects folder (`projectsRootStatus`); never its path. */
  projectsRoot: () => Promise<ProjectsRootState>;
}

// ---------------------------------------------------------------- the checks

/** Network calls give up after 5 s (a hung server is a finding, not a hang). */
const NETWORK_TIMEOUT_MS = 5_000;

type Finding = { status: DoctorStatus; summary: string; fix: string | null };

const ok = (summary: string, fix: string | null = null): Finding => ({ status: "ok", summary, fix });
const warn = (summary: string, fix: string): Finding => ({ status: "warn", summary, fix });
const fail = (summary: string, fix: string): Finding => ({ status: "fail", summary, fix });

/** One memoized probe call: each probe runs at most once per doctor run, whichever check asks first. */
function once<T>(fn: () => Promise<T> | T): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => {
    p ??= Promise.resolve().then(fn);
    return p;
  };
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

const short = (sha: string) => sha.slice(0, 12);

/** A POSIX account name, safe to print inside a shell command line. */
const ACCOUNT_RE = /^[a-z_][a-z0-9_-]*\$?$/;

const RUNTIME_LABEL: Readonly<Record<RuntimeId, string>> = { "claude-code": "Claude Code", codex: "Codex" };

// ---- headless sign-in lines (D-05, RESEARCH §5, Pitfall 12): one place, so SERVER.md (07.12-11) can quote them

/** Claude Code's sign-in over SSH, as `account` (with `sudo -u <account> -i ` when the service is a system unit). */
export function claudeSignInLine(account: string, prefix = ""): string {
  return (
    `Sign in as ${account}: \`${prefix}claude auth login\` (press c to copy the login URL, open it on any computer, ` +
    "paste the code back), or run `claude setup-token` on any computer and put CLAUDE_CODE_OAUTH_TOKEN=… in " +
    "~/.ocw/service.env (0600)"
  );
}

/** Codex's sign-in over SSH: the device-code login, or the localhost callback through an SSH port forward. */
export function codexSignInLine(account: string, prefix = ""): string {
  return (
    `Sign in as ${account}: \`${prefix}codex login --device-auth\` (enable device code login in your ChatGPT ` +
    `security settings first), or from your computer \`ssh -L 1455:localhost:1455 ${account}@<this server>\` and ` +
    `then \`${prefix}codex login\` on the server`
  );
}

/**
 * How a missing CLI gets there (ADR-0134): the runtime installs it once paired; by hand, SERVER.md rather than a
 * vendor URL that may change.
 */
export function runtimeInstallLine(runtime: RuntimeId, account: string): string {
  return `The runtime installs it by itself once paired. To do it now: \`ocw-runtime updates now ${runtime}\`, or by hand as ${account} (SERVER.md)`;
}

/** The account whose sign-ins count (the service's) and the prefix that runs a command as it. */
interface SignInAccount {
  account: string;
  prefix: string;
}

interface Context {
  deps: DoctorDeps;
  config: () => Promise<RuntimeConfig>;
  daemon: () => Promise<DaemonStatusView | null>;
  service: () => Promise<ServiceStatus>;
  serviceEnv: () => Promise<ServiceEnvSummary>;
  runtime: (id: RuntimeId) => Promise<RuntimeInfo>;
  /** 07.18.1 (D-12): the server's answer for this runtime, from a running daemon; undefined without one. */
  accountSource: (id: RuntimeId) => Promise<AccountSourcePreview | undefined>;
  compatibility: (id: RuntimeId, info: RuntimeInfo) => Promise<RuntimeCompatibility>;
  signIn: () => Promise<SignInAccount>;
  selfUpdateMarker: () => Promise<SelfUpdateMarker | null>;
}

function createContext(deps: DoctorDeps): Context {
  const daemon = once(deps.controlStatus);
  const service = once(deps.service);
  const detected: Record<RuntimeId, () => Promise<RuntimeInfo>> = {
    "claude-code": once(deps.detectClaude),
    codex: once(deps.detectCodex),
  };
  // A running daemon answers with the same facts the web sees; the detectors run only without one.
  const runtime = async (id: RuntimeId): Promise<RuntimeInfo> => {
    const status = await daemon().catch(() => null);
    if (!status) return detected[id]();
    return (
      status.runtimes.find((r) => r.id === id) ?? { id, installed: false, version: null, loggedIn: false }
    );
  };
  const accountSource = async (id: RuntimeId): Promise<AccountSourcePreview | undefined> =>
    (await daemon().catch(() => null))?.accountSources?.[id];
  const compatibility = async (id: RuntimeId, info: RuntimeInfo): Promise<RuntimeCompatibility> => {
    const status = await daemon().catch(() => null);
    const reported = status?.runtimeUpdates?.runtimes.find((r) => r.runtime === id)?.installedCompatibility;
    const parsed = RuntimeCompatibility.safeParse(reported);
    if (parsed.success) return parsed.data;
    return compatibilityOf(deps.compatibility?.() ?? RUNTIME_COMPATIBILITY_MANIFEST, id, info.version);
  };
  const signIn = once(async (): Promise<SignInAccount> => {
    const svc = await service().catch(() => null);
    if (svc?.installed && ACCOUNT_RE.test(svc.account)) {
      return {
        account: svc.account,
        prefix: svc.manager === "systemd-system" ? `sudo -u ${svc.account} -i ` : "",
      };
    }
    return { account: deps.account(), prefix: "" };
  });
  return {
    deps,
    config: once(deps.config),
    daemon,
    service,
    serviceEnv: once(deps.serviceEnv),
    runtime,
    accountSource,
    compatibility,
    signIn,
    selfUpdateMarker: once(deps.selfUpdateMarker),
  };
}

/** `~/…` under the home, `~` for the home itself, `<outside home>` for anything else (principle 7). */
export function displayPath(path: string, home: string): string {
  const h = home.length > 1 ? home.replace(/\/+$/, "") : home;
  if (!h || h === "/") return "<outside home>";
  if (path === h) return "~";
  if (path.startsWith(`${h}/`)) return `~/${path.slice(h.length + 1)}`;
  return "<outside home>";
}

/** A project name as a shell argument: bare when it is plain, single-quoted otherwise. */
function shellArg(name: string): string {
  return /^[A-Za-z0-9._@+-]+$/.test(name) ? name : `'${name.replace(/'/g, "'\\''")}'`;
}

function checkNode(ctx: Context): Finding {
  const version = ctx.deps.nodeVersion();
  const major = Number.parseInt(version.replace(/^v/, ""), 10);
  if (!Number.isFinite(major) || major < 24) {
    return fail(
      `Node ${version} is too old for the runtime`,
      "Install Node 24 or later, then re-run the install command from Settings › Devices",
    );
  }
  return ok(`Node ${version}`);
}

/**
 * 07.17.1 (PD-20): an update left its marker and no daemon answers: the new version did not come back. Names the
 * version and build it switched to and the way back (paths `~`-relative to this runtime's `OCW_HOME`, the previous
 * build's directory name). Review CR-01 / IN-02: `updates off` first, so nothing installs the broken build again while
 * the owner looks; the install command installs what the workspace serves, so it helps only once that is fixed.
 */
async function stuckUpdate(ctx: Context): Promise<Finding | null> {
  const marker = await ctx.selfUpdateMarker().catch(() => null);
  if (!marker) return null;
  const home = ctx.deps.homeDir();
  const ocw = displayPath(ctx.deps.ocwHome?.() ?? join(home, ".ocw"), home);
  return fail(
    `The runtime did not come back after updating to ${marker.to.version} (${short(marker.to.sha256)})`,
    `Run \`ocw-runtime updates off\`, then point ${ocw}/runtime/current back to versions/${short(marker.from.sha256)} ` +
      "and run `ocw-runtime service restart`; re-running the install command helps only once the workspace serves a fixed build",
  );
}

async function checkRuntime(ctx: Context): Promise<Finding> {
  const info = await ctx.deps.installInfo();
  if (!info) return ok("development checkout (no installed bundle to compare)");
  const installedSha = (await ctx.deps.bundleSha256()) ?? info.sha256;
  const config = await ctx.config();
  let served: { version: string; sha256: string } | null = null;
  try {
    const res = await ctx.deps.fetch(`${trimSlash(config.serverUrl)}${RUNTIME_ROUTES.version}`, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    if (res.ok) {
      const parsed = z
        .object({ version: RuntimeDistManifest.shape.version, sha256: RuntimeDistManifest.shape.sha256 })
        .safeParse(await res.json().catch(() => null));
      if (parsed.success) served = parsed.data;
    } else {
      await res.body?.cancel();
    }
  } catch {
    served = null;
  }
  const installed = `ocw-runtime ${info.version} (${short(installedSha)})`;
  if (!served) {
    return warn(
      `${installed}; could not compare with the server`,
      "Fix the server check below, then re-run `ocw-runtime doctor`",
    );
  }
  if (served.sha256 !== installedSha) {
    // 07.17.1 (PD-20): an installed service updates itself from the browser.
    const svc = await ctx.service().catch(() => null);
    return warn(
      `${installed} differs from the server's ${served.version.split("-")[0]} (${short(served.sha256)})`,
      svc?.installed
        ? "Update it from Settings › Devices (Runtime › Update), or re-run the install command"
        : "re-run the install command from Settings › Devices, then `ocw-runtime service restart` when no session runs",
    );
  }
  return ok(`${installed} matches the server`);
}

export type ServiceIdentityState =
  | "valid"
  | "unpaired"
  | "legacy"
  | "unidentified"
  | "locked"
  | "lost"
  | "unavailable"
  | "wrong_origin"
  | "mismatch"
  | "revoked"
  | "unreachable";

type IdentityOptions = {
  home: string;
  serverUrl: string;
  env: NodeJS.ProcessEnv;
  account: string;
  uid: number;
  manager?: ServiceStatus["manager"];
  authority?: PairingAuthority;
  signal?: AbortSignal;
  expected?: { deviceId: string; organizationId: string; deviceKeyRef?: string };
};

/** No state changes and no privileged response data at this boundary. An existing
 * registration always selects its own origin and supervisor, including on a failed probe. */
export async function probeServiceIdentity(options: IdentityOptions): Promise<ServiceIdentityState> {
  try {
    const { home, serverUrl, env, account, uid, manager } = options;
    const { config, recordedServer } = await savedDeviceReference(home);
    const { deviceKeyRef: reference, deviceId, organizationId } = config;
    const expected = options.expected;
    if (
      expected &&
      (deviceId !== expected.deviceId ||
        organizationId !== expected.organizationId ||
        reference !== expected.deviceKeyRef)
    )
      return "mismatch";
    const url = new URL(serverUrl);
    if (
      url.username ||
      url.password ||
      url.hash ||
      url.search ||
      !DeviceExchangeChallenge.shape.origin.safeParse(url.origin).success
    )
      return "wrong_origin";
    if (
      (reference || deviceId) &&
      (!recordedServer || normalizeServerUrl(recordedServer) !== normalizeServerUrl(serverUrl))
    )
      return "wrong_origin";
    if (!reference) {
      if (deviceId) return "legacy";
      if (organizationId || config.pairedWith || (await legacyDeviceSource(home, config, env)) !== "absent")
        return "unidentified";
      return "unpaired";
    }
    if (!deviceId || !organizationId) return "mismatch";
    const authority =
      options.authority ?? (await resolvePairingAuthority({ home, origin: url.origin, reference }));
    if (!authority) return "unavailable";
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(NETWORK_TIMEOUT_MS)])
      : AbortSignal.timeout(NETWORK_TIMEOUT_MS);
    let reason: ServiceIdentityState = "unavailable";
    try {
      const result = await verifyServiceKey(
        authority,
        { origin: url.origin, reference, deviceId, organizationId, account, uid, manager },
        async (keys) => {
          try {
            await signedExchange(config, keys, signal);
          } catch (err) {
            if (err instanceof DeviceTokenRejectedError)
              reason = err.status === 401 || err.status === 403 ? "revoked" : "unreachable";
            else if (signal.aborted || err instanceof TypeError) reason = "unreachable";
            else if (!(err instanceof Error && err.message === "Protected device key unavailable"))
              reason = "mismatch";
            throw err;
          }
        },
      );
      if (result !== "valid") return result;
      const latest = await savedDeviceReference(home);
      if (signal.aborted) return "unreachable";
      if (
        latest.recordedServer !== recordedServer ||
        latest.config.deviceKeyRef !== reference ||
        latest.config.deviceId !== deviceId ||
        latest.config.organizationId !== organizationId
      )
        return "mismatch";
      return "valid";
    } catch {
      return reason;
    }
  } catch {
    return "unavailable";
  }
}

export function identityFinding(state: ServiceIdentityState): Finding {
  switch (state) {
    case "valid":
      return ok("Paired with a verified protected device key.");
    case "unpaired":
      return fail("Not paired.", "To request owner approval, run `ocw-runtime setup`.");
    case "legacy":
      // ADR-0104 transition mode: a v0.6.8 token keeps working while the workspace accepts legacy devices.
      return warn(
        "Legacy transition mode: paired with a device token, no protected key.",
        "It works only while the workspace accepts legacy devices. Update the runtime and restart the service: it binds its own signed key on start. Otherwise run `ocw-runtime enroll --upgrade` and approve it in Settings › Devices.",
      );
    case "unidentified":
      return fail(
        "Legacy registration has no stable device ID.",
        "Ask the owner to retire the old registration before authorizing a new identity.",
      );
    case "revoked":
      return fail(
        "Device identity revoked or refused.",
        "Confirm revocation in Settings › Devices. A revoked device requires a new identity in a fresh profile.",
      );
    case "unreachable":
      return warn("Could not verify the device.", "Check the network and the workspace, then retry.");
    case "locked":
      return fail(
        "Device key store locked.",
        "Unlock the protected store for the service account and retry.",
      );
    case "lost":
      return fail(
        "The supervisor confirmed a lost key.",
        "Run `ocw-runtime enroll --replace-lost-key` and approve the replacement in Settings › Devices.",
      );
    case "wrong_origin":
      return fail("Workspace mismatch.", "Use the original workspace and service profile.");
    case "mismatch":
      return fail("Service identity mismatch.", "Check the saved identity, service account and workspace.");
    case "unavailable":
      return fail(
        "Protected storage unavailable.",
        "Restore access to the protected service signer and retry.",
      );
  }
}

async function checkPairing(ctx: Context): Promise<Finding> {
  const service = await ctx.service().catch(() => null);
  return identityFinding(await ctx.deps.identity(service));
}

async function checkServer(ctx: Context): Promise<Finding> {
  const config = await ctx.config();
  try {
    const res = await ctx.deps.fetch(`${trimSlash(config.serverUrl)}/health`, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
    await res.body?.cancel();
    return res.ok
      ? ok("The workspace is reachable.")
      : fail("The workspace is not healthy.", "Ask the workspace administrator to check the server.");
  } catch {
    return fail(
      "The workspace is unreachable.",
      "Check the workspace address and the network from this machine.",
    );
  }
}

async function checkDaemon(ctx: Context): Promise<Finding> {
  const status = await ctx.daemon();
  if (!status) {
    const stuck = await stuckUpdate(ctx);
    if (stuck) return stuck;
    const svc = await ctx.service().catch(() => null);
    if (svc?.installed) {
      return fail(
        "The runtime is not running although its service is installed",
        "not running: `ocw-runtime service status`, then `ocw-runtime service logs`",
      );
    }
    return warn(
      "The runtime is not running",
      "not running: `ocw-runtime run` or `ocw-runtime service install`",
    );
  }
  if (!status.connected) {
    return status.paired
      ? warn(
          "The runtime is running but not connected to the server",
          "`ocw-runtime service logs` says why; the pairing and server checks above usually do too",
        )
      : warn(
          "The runtime is running but not paired",
          "run `ocw-runtime setup`, then `ocw-runtime service restart`",
        );
  }
  return ok(`The runtime is running and connected (${plural(status.sessions.length, "session")} running)`);
}

const SERVICE_LABEL: Readonly<Record<ServiceStatus["manager"], string>> = {
  "systemd-user": "systemd user service",
  "systemd-system": "systemd system service",
  launchd: "LaunchAgent",
  none: "service",
};

async function checkService(ctx: Context): Promise<Finding> {
  const s = await ctx.service();
  const label = SERVICE_LABEL[s.manager];
  if (!s.installed) {
    if (s.manager === "none") {
      return warn(
        `No service manager on this machine${s.reason ? ` (${s.reason})` : ""}`,
        "run `ocw-runtime run` under your own supervisor (Docker restart policy, tmux, supervisord)",
      );
    }
    return warn(
      `The ${label} is not installed`,
      "`ocw-runtime service install` so the runtime starts at boot and restarts on failure",
    );
  }
  if (s.active !== true && !(await ctx.daemon().catch(() => null))) {
    const stuck = await stuckUpdate(ctx);
    if (stuck) return stuck;
  }
  if (s.nodePathExists === false) {
    return fail(
      `The ${label} names a Node binary that no longer exists`,
      "the service's Node was removed (an nvm upgrade?): re-run `ocw-runtime service install`",
    );
  }
  if (s.bundlePathExists === false) {
    return fail(
      `The ${label} names a runtime bundle that no longer exists`,
      "re-run the install command from Settings › Devices, then `ocw-runtime service install`",
    );
  }
  if (s.active === false) {
    return fail(
      `The ${label} is installed but not running`,
      "`ocw-runtime service restart`, then `ocw-runtime service logs` if it stops again",
    );
  }
  if (s.linger === false && ACCOUNT_RE.test(s.account)) {
    return warn(
      `The ${label} runs only while ${s.account} is logged in`,
      `\`sudo loginctl enable-linger ${s.account}\` so it runs without a login session`,
    );
  }
  if (s.outdated === true) {
    // A unit from before 07.16-05 lacks OCW_RUNTIME_HOST=service; `service install` rewrites it (idempotent).
    return warn(
      `The ${label} was written by an older runtime`,
      s.manager === "systemd-system"
        ? "run `ocw-runtime service install --system` once and the root lines it prints, when no session runs"
        : "run `ocw-runtime service install` once to rewrite it (it restarts the runtime only when no session runs)",
    );
  }
  const where = s.unitPath ? ` (${s.unitPath})` : "";
  const probe = await ctx.deps.folderIsolation?.();
  const folders = probe?.ready
    ? ` Folder isolation qualified for ${probe.runtimes.join(", ")}.`
    : probe
      ? ` ${folderIsolationGuidance(probe.reason)}`
      : "";
  return ok(`The ${label} is ${s.active ? "active" : "installed"} as ${s.account}${where}${folders}`);
}

async function hasEnvClaudeToken(ctx: Context): Promise<boolean> {
  const env = await ctx.serviceEnv().catch(() => null);
  return env?.status === "loaded" && env.keys.includes("CLAUDE_CODE_OAUTH_TOKEN");
}

async function checkCodingRuntime(ctx: Context, id: RuntimeId): Promise<Finding> {
  const label = RUNTIME_LABEL[id];
  const info = await ctx.runtime(id);
  const { account, prefix } = await ctx.signIn();
  if (!info.installed)
    return warn(`${label} is not installed for ${account}`, runtimeInstallLine(id, account));
  if (info.unavailable)
    return fail(
      CODEX_SANDBOX_UNAVAILABLE_MESSAGE,
      "Check Linux user namespaces and the Codex sandbox as the runtime account. See docs/SERVER.md.",
    );
  const version = info.version ?? "(unknown version)";
  const compat = await ctx.compatibility(id, info);
  if (compat === "broken") {
    return fail(
      `${label} ${version} is a known-broken release for the Work Zone`,
      `Update it: \`ocw-runtime updates now ${id}\`, or update it yourself as ${account}`,
    );
  }
  const signInLine =
    id === "claude-code" ? claudeSignInLine(account, prefix) : codexSignInLine(account, prefix);
  // 07.18.1 (D-12, D-13): the same rule as every device surface; the pool serving this runtime needs no sign-in here.
  const state = runtimeAccountState(info, await ctx.accountSource(id));
  if (state === "update_needed") {
    return warn(
      `${label} ${version}: ${runtimeAccountStateText(state)}`,
      "Install the latest Tandem for this device (the install command in Settings › Devices), then restart the runtime",
    );
  }
  // Review clients IN-04: no pool account is ready and the policy allows no fallback: a start would be refused, even
  // with the device's own login signed in.
  if (state === "no_account") {
    return warn(
      `${label} ${version}: ${runtimeAccountStateText(state)}`,
      "An admin adds or reconnects an account in Settings › Account pool, or allows the device's own login as fallback",
    );
  }
  if (!info.loggedIn && state !== "pool") {
    // RESEARCH A2: `claude auth status` may not count the env token, so a set token is a warn, never a fail.
    if (id === "claude-code" && (await hasEnvClaudeToken(ctx))) {
      return warn(
        `${label} ${version}: CLAUDE_CODE_OAUTH_TOKEN is set in ~/.ocw/service.env (not verifiable without a request)`,
        `If a session fails to sign in: ${signInLine}`,
      );
    }
    return warn(`${label} ${version} is installed but not signed in as ${account}`, signInLine);
  }
  if (compat === "unsupported") {
    return warn(
      `${label} ${version} is older than supported`,
      `Update it: \`ocw-runtime updates now ${id}\`, or update it yourself as ${account}`,
    );
  }
  if (state === "pool") return ok(`${label} ${version}, ${runtimeAccountStateText(state)}`);
  return ok(`${label} ${version}, signed in as ${account}`);
}

async function checkRuntimes(ctx: Context): Promise<Finding> {
  const ready: string[] = [];
  let claudeByEnvToken = false;
  let sandboxBlocked = false;
  for (const id of ["claude-code", "codex"] as const) {
    const info = await ctx.runtime(id);
    if (info.unavailable) sandboxBlocked = true;
    if (!info.installed || (await ctx.compatibility(id, info)) === "broken") continue;
    // 07.18.1 (D-12): a runtime the org pool serves here is ready without a sign-in on this device. Review clients
    // IN-04: and one the server says nothing can serve (no account ready, or only an update away) is not, signed in
    // or not (`runtimeCanStart`: the pool or the device's own login).
    if (runtimeCanStart(runtimeAccountState(info, await ctx.accountSource(id)))) {
      ready.push(RUNTIME_LABEL[id]);
    } else if (id === "claude-code" && (await hasEnvClaudeToken(ctx))) claudeByEnvToken = true;
  }
  if (ready.length > 0) return ok(`Ready for Work Zone sessions: ${ready.join(", ")}`);
  const { account } = await ctx.signIn();
  if (claudeByEnvToken) {
    return warn(
      "No runtime is confirmed signed in; Claude Code may run on CLAUDE_CODE_OAUTH_TOKEN",
      "Start a session from the web to confirm, or sign in as shown under claude-code",
    );
  }
  if (sandboxBlocked) return fail("No coding runtime is ready", "See the Codex sandbox check above.");
  return fail(
    "No coding runtime is installed and signed in",
    `Install and sign in to Claude Code or Codex as ${account} (see the two checks above)`,
  );
}

/**
 * 07.13 (D-06, D-10, PD-18, Pitfall 4): the Work Zone browser on this device. Off is fine (it is the default); on, the
 * pinned build installs on first use (a warning until then); installed, every condition that keeps it from starting is
 * a fail with the one line the owner runs (an apt line built from `ldd`'s missing sonames, the AppArmor profile, the
 * sandbox mode). The runtime never runs these lines itself (P5).
 */
async function checkBrowser(ctx: Context): Promise<Finding> {
  const state = await ctx.deps.browser();
  if (!state.optIn) {
    return {
      status: "ok",
      summary:
        state.source === "env"
          ? "Browser: off on this device (OCW_ALLOW_BROWSER)"
          : "Browser: off on this device",
      fix:
        state.source === "env"
          ? "OCW_ALLOW_BROWSER=0 in the runtime's environment keeps it off"
          : "To let Work Zone sessions use a browser here: `ocw-runtime browser on`",
    };
  }
  if (!ctx.deps.browserPlatform()) {
    return fail(
      `There is no Chrome for Testing build for this machine (${process.platform} ${process.arch})`,
      "The Work Zone browser runs on macOS, Windows x64 and Linux x64 or arm64: `ocw-runtime browser off`",
    );
  }
  const inContainer = ctx.deps.inContainer();
  if (state.sandbox === "container" && !inContainer) {
    return fail(
      "browser.sandbox is `container`, but this runtime is not running in a container, so the browser will not start",
      "Remove `sandbox` from the `browser` section of ~/.ocw/runtime.json (and OCW_BROWSER_SANDBOX from the environment): Chromium's sandbox stays on outside a container",
    );
  }
  const installed = await ctx.deps.installedBrowser();
  if (!installed) {
    return warn(
      `Browser: on; Chrome for Testing ${CFT_VERSION} installs on first use (about 100 MB)`,
      "To fetch it now: `ocw-runtime browser install`",
    );
  }
  const missing = await ctx.deps.missingLibraries(installed.executable);
  if (missing.length > 0) {
    const apt = aptInstallLine(missing, await ctx.deps.osRelease());
    return fail(
      `Chrome for Testing ${installed.version} is missing ${missing.length === 1 ? "a Linux library" : `${missing.length} Linux libraries`}: ${missing.join(", ")}`,
      apt ?? `Install the packages that provide ${missing.join(", ")} with your package manager`,
    );
  }
  if (state.sandbox === "on") {
    const appArmor = await ctx.deps.appArmorFix(installed.executable);
    if (appArmor) {
      return fail(
        "Ubuntu's AppArmor restricts unprivileged user namespaces, so Chromium's sandbox cannot start",
        appArmor,
      );
    }
  }
  if (state.sandbox === "container") {
    return warn(
      `Browser: on · Chrome for Testing ${installed.version}; Chromium sandbox off inside this container (browser.sandbox: container)`,
      "Keep this container dedicated to the runtime; outside a container the sandbox is always on",
    );
  }
  return ok(`Browser: on · Chrome for Testing ${installed.version}`);
}

async function checkGit(ctx: Context): Promise<Finding> {
  const version = await ctx.deps.git();
  if (!version) {
    return fail(
      "git is not installed",
      "Install git with your package manager (apt, dnf, brew), then re-run `ocw-runtime doctor`",
    );
  }
  // 07.22-13 (Pitfall 6) and the 07.22 fix-ups (07.22-CLONE-GIT-VERSION.md): copying a repository from the web needs
  // a git with the CVE-2026-111760 fix; creating an empty project does not, so an older git stays ok and names the
  // update.
  if (gitVersionSupportsClone(`git version ${version}`)) return ok(`git ${version} · Git copies: available`);
  const newest = MIN_CLONE_GIT_VERSION.join(".");
  const lines = CLONE_GIT_FIXED_RELEASES.slice(0, -1).map((v) => v.join("."));
  return ok(
    `git ${version} · Git copies are off: git ${newest} or newer is needed`,
    `Update git to ${newest} or newer (or ${lines.slice(0, -1).join(", ")} or ${lines.at(-1)} on those lines), then restart the runtime, to let members copy repositories`,
  );
}

async function checkProjects(ctx: Context): Promise<Finding> {
  const projects = await ctx.deps.projects();
  if (projects.length === 0) {
    return warn("No repository is registered", "Register a repository: `ocw-runtime add-project <dir>`");
  }
  const home = ctx.deps.homeDir();
  const shown = (p: DoctorProject) => `${p.name} (${displayPath(p.path, home)})`;
  // A project without git is valid (the Work Zone works without it): only a missing directory fails.
  const bad = projects.filter((p) => !p.exists);
  const first = bad[0];
  if (first) {
    return fail(
      bad.map((p) => `${shown(p)} is missing`).join("; "),
      `${first.name}: the directory is gone; restore it, or \`ocw-runtime remove-project ${shellArg(first.name)}\``,
    );
  }
  const listed = (p: DoctorProject) =>
    p.isGitRepo ? shown(p) : `${p.name} (${displayPath(p.path, home)}, no git)`;
  return ok(`${projects.length} registered: ${projects.map(listed).join(", ")}`);
}

const PROJECTS_ROOT_COMMAND = "`ocw-runtime projects-root <dir>`";

/**
 * 07.22 (D-04, D-12, T-07.22-05-02): whether members can create project folders here from the web. Only the state is
 * printed, never the folder (the operator knows it; this output may be pasted into a support channel).
 */
async function checkProjectCreation(ctx: Context): Promise<Finding> {
  const s = await ctx.deps.projectsRoot();
  if (s.state === "set_up") {
    return ok(
      s.source === "env" ? "Project creation: set up (set by OCW_PROJECTS_ROOT)" : "Project creation: set up",
    );
  }
  if (s.state === "off") {
    return warn(
      `Project creation is off: run ${PROJECTS_ROOT_COMMAND}`,
      "Members create project folders on this device from the web once it has a projects folder (see SERVER.md)",
    );
  }
  const fix =
    s.source === "env"
      ? "Fix OCW_PROJECTS_ROOT in the runtime's environment (or ~/.ocw/service.env), then restart it"
      : s.source === "desktop-default"
        ? `Choose a folder in the desktop app › Runtime › Projects folder…, or run ${PROJECTS_ROOT_COMMAND}`
        : `Pick another folder with ${PROJECTS_ROOT_COMMAND}, or turn creation off with \`ocw-runtime projects-root off\``;
  return warn(PROJECTS_ROOT_REFUSAL_SENTENCES[s.reason], fix);
}

async function checkUpdates(ctx: Context): Promise<Finding> {
  const status = await ctx.daemon().catch(() => null);
  let level: RuntimeUpdatesLevel;
  let orgLowered = false;
  let note = "";
  if (status && !status.runtimeUpdates) {
    // The daemon that answers is the one that would update the CLIs. When it runs no maintenance (a fake runtime,
    // or a runtime older than 07.11) nothing is updated, whatever this shell's OCW_RUNTIME_UPDATES says.
    return warn(
      "The running runtime does not manage CLI updates",
      "Restart it from this install so it applies the updates level: `ocw-runtime service restart` (or restart `ocw-runtime run` under your supervisor)",
    );
  }
  if (status?.runtimeUpdates) {
    const { localLevel, localLevelSource, effectiveLevel } = status.runtimeUpdates;
    level = effectiveLevel ?? localLevel;
    orgLowered = level !== localLevel;
    if (orgLowered) note = ` (this device says ${localLevel}; the organization lowers it)`;
    else if (localLevelSource === "env") note = " (from OCW_RUNTIME_UPDATES)";
  } else {
    const local = await ctx.deps.updatesLevel();
    level = local.level;
    if (local.source === "env") note = " (from OCW_RUNTIME_UPDATES)";
  }
  if (level === "off") {
    return warn(
      `Runtime CLI updates are off${note}`,
      orgLowered
        ? "Your organization turned them off; ask a workspace admin"
        : note
          ? "Remove OCW_RUNTIME_UPDATES=off from the runtime's environment (or ~/.ocw/service.env), then restart it"
          : "`ocw-runtime updates automatic` (or `notify`) so Claude Code and Codex stay supported",
    );
  }
  return ok(`Runtime CLI updates: ${level}${note}`);
}

async function checkServiceEnv(ctx: Context): Promise<Finding> {
  const s = await ctx.serviceEnv();
  switch (s.status) {
    case "absent":
      return ok("not used (~/.ocw/service.env does not exist)");
    case "refused_mode":
      return fail(
        "~/.ocw/service.env is readable by other users, so the runtime refuses it",
        "chmod 600 ~/.ocw/service.env",
      );
    case "refused_owner": {
      const { account } = await ctx.signIn();
      return fail(
        `~/.ocw/service.env is not owned by ${account}, so the runtime refuses it`,
        `As root: \`chown ${account} ~/.ocw/service.env\`, then \`chmod 600 ~/.ocw/service.env\``,
      );
    }
    case "loaded": {
      // Names only, never values (D-12).
      const keys = s.keys.length > 0 ? s.keys.join(", ") : "no variables";
      if (s.invalidLines > 0) {
        return warn(
          `loaded ${keys}; ${plural(s.invalidLines, "invalid line")} skipped`,
          "Each line must be NAME=value or a # comment; fix or remove the others in ~/.ocw/service.env",
        );
      }
      return ok(`loaded: ${keys}`);
    }
  }
}

type CheckFn = (ctx: Context) => Finding | Promise<Finding>;

const CHECKS: ReadonlyArray<readonly [DoctorCheckId, CheckFn]> = [
  ["node", checkNode],
  ["runtime", checkRuntime],
  ["pairing", checkPairing],
  ["server", checkServer],
  ["daemon", checkDaemon],
  ["service", checkService],
  ["claude-code", (ctx) => checkCodingRuntime(ctx, "claude-code")],
  ["codex", (ctx) => checkCodingRuntime(ctx, "codex")],
  ["runtimes", checkRuntimes],
  ["browser", checkBrowser],
  ["git", checkGit],
  ["projects", checkProjects],
  ["project-creation", checkProjectCreation],
  ["updates", checkUpdates],
  ["service-env", checkServiceEnv],
];

/** Runs every check in order. A probe that throws becomes its check's `fail`; the doctor itself never throws. */
export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const ctx = createContext(deps);
  const checks: DoctorCheck[] = [];
  for (const [id, fn] of CHECKS) {
    let finding: Finding;
    try {
      finding = await fn(ctx);
    } catch {
      finding = fail(
        "Could not run this check.",
        "Re-run `ocw-runtime doctor`. Contact the administrator if it persists.",
      );
    }
    checks.push({ id, ...finding });
  }
  const counts = { ok: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.status] += 1;

  // Every string of the report goes through the same rule here, so the text and the JSON are equally safe (T-05-01/02).
  const home = attempt(() => deps.homeDir(), "");
  const safe = (text: string) => safeLine(text, home);
  return {
    account: safe(attempt(() => deps.account(), "unknown")),
    device: null,
    checks: checks.map((c) => ({ ...c, summary: safe(c.summary), fix: c.fix === null ? null : safe(c.fix) })),
    link: null,
    counts,
    checkedAt: attempt(() => deps.now(), new Date()).toISOString(),
  };
}

function attempt<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------- safe output (D-05, principle 7)

const DEVICE_TOKEN_PLACEHOLDER = "[REDACTED:device-token]";
/** A raw device token (`ocwd_…`), whichever token it is: redact() does not know this prefix. */
const DEVICE_TOKEN_RE = /\bocwd_[A-Za-z0-9_-]{8,}/g;
/**
 * An absolute POSIX path: a `/` followed by a path character, at the start or after a separator. A URL's `//host` and
 * its path never match (the `/` after a scheme's `:` is followed by another `/`; a URL path follows a host character).
 */
const ABSOLUTE_PATH_RE = /(^|[\s"'`(=:,[<{])(\/[A-Za-z0-9._~@+%-][^\s"'`()<>,;\]}]*)/g;
/** Fixed system paths that say nothing about this host (the system unit's documented location). */
const PUBLIC_ABSOLUTE_PATHS: ReadonlySet<string> = new Set([
  "/etc/systemd/system/ocw-runtime.service",
  // 07.13 (Pitfall 4): the AppArmor profile the browser check's fix line writes.
  APPARMOR_PROFILE_PATH,
]);

/**
 * One line made safe to paste: secrets redacted (`redact()` plus device tokens), paths under `home` shown as `~/…`
 * (`contain()`), any other absolute path replaced with `<outside home>`; URLs with a scheme are kept. Idempotent.
 */
export function safeLine(text: string, home: string): string {
  const redacted = redact(text).replace(DEVICE_TOKEN_RE, DEVICE_TOKEN_PLACEHOLDER);
  const contained = contain(redacted, [], home);
  return contained.replace(ABSOLUTE_PATH_RE, (match, lead: string, path: string) =>
    PUBLIC_ABSOLUTE_PATHS.has(path) ? match : `${lead}<outside home>`,
  );
}

// ---------------------------------------------------------------- production probes

/** The control socket answers within 3 s or the daemon counts as not answering. */
const CONTROL_TIMEOUT_MS = 3_000;
const GIT_TIMEOUT_MS = 5_000;

/** The probes the service module (07.12-04) and the service.env reader (07.12-03) provide; 08 passes them in. */
export interface DoctorServiceProbes {
  service: () => Promise<ServiceStatus>;
  serviceEnv: () => Promise<ServiceEnvSummary>;
}

async function sha256File(path: string): Promise<string | null> {
  try {
    if (!(await stat(path)).isFile()) return null;
  } catch {
    return null;
  }
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

async function readDaemonStatus(home: string): Promise<DaemonStatusView | null> {
  let answer: { ok: boolean; result?: unknown; error?: string };
  try {
    answer = await serviceControlClient(home)(controlSocketPath(home), { cmd: "status" }, CONTROL_TIMEOUT_MS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw err;
  }
  // A display default must never turn an incomplete service status into an idle one.
  const status = DaemonStatusView.safeParse(answer.result);
  if (!answer.ok || !ServiceDaemonStatus.safeParse(answer.result).success || !status.success)
    throw new Error("Cannot verify runtime status");
  return status.data;
}

function gitVersion(env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["--version"], { timeout: GIT_TIMEOUT_MS, env, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(/git version (\S+)/.exec(String(stdout))?.[1] ?? "(unknown version)");
    });
  });
}

function osAccount(env: NodeJS.ProcessEnv): string {
  try {
    return userInfo().username;
  } catch {
    return env.USER ?? env.LOGNAME ?? "unknown";
  }
}

/**
 * The real probes over `<home>` (the OCW home): runtime.json, the protected reference, the install record, the
 * control socket (3 s), the CLIs at their `findExecutable` paths (a service's PATH may miss `~/.local/bin`), git, the
 * project registry and the 07.11 level. `service` and `serviceEnv` come from 08's wiring; any other probe may be
 * overridden (tests inject the detectors and `fetch`).
 */
export function createDoctorDeps(
  home: string,
  probes: DoctorServiceProbes & Partial<DoctorDeps>,
  env: NodeJS.ProcessEnv = process.env,
): DoctorDeps {
  const config = once(() => loadConfig(home, env));
  const base: DoctorDeps = {
    nodeVersion: () => process.versions.node,
    account: () => osAccount(env),
    config,
    identity: async (service) => {
      const account = osAccount(env);
      if (service?.installed && service.account !== account) return "mismatch";
      return probeServiceIdentity({
        home,
        env,
        serverUrl: (await config()).serverUrl,
        account,
        uid: process.getuid?.() ?? -1,
        ...(service?.installed ? { manager: service.manager } : {}),
      });
    },
    installInfo: () => readInstallInfo(home),
    bundleSha256: () => sha256File(installedBundlePath(home)),
    fetch: (input, init) => fetch(input, init),
    controlStatus: () => readDaemonStatus(home),
    service: probes.service,
    serviceEnv: probes.serviceEnv,
    folderIsolation: () => probeFolderIsolation(home),
    detectClaude: async () => {
      const c = await config();
      const claudePath = c.claude.path ?? findExecutable("claude", env);
      return detectClaudeCode({ ...(claudePath ? { claudePath } : {}), env, useApiKey: c.claude.useApiKey });
    },
    detectCodex: async () => {
      const c = await config();
      const codexPath = c.codex.path ?? findExecutable("codex", env);
      return detectCodex({ ...(codexPath ? { codexPath } : {}), useApiKey: c.codex.useApiKey });
    },
    git: () => gitVersion(env),
    projects: async () => {
      const registry = new ProjectRegistry(home);
      await registry.load();
      return Promise.all(
        registry.list().map(async (p): Promise<DoctorProject> => {
          const exists = await stat(p.path).then(
            (s) => s.isDirectory(),
            () => false,
          );
          return { name: p.name, path: p.path, exists, isGitRepo: exists && (await isGitRepo(p.path)) };
        }),
      );
    },
    updatesLevel: async () => resolveRuntimeUpdates(await config(), env),
    homeDir: () => homedir(),
    now: () => new Date(),
    selfUpdateMarker: () => readSelfUpdateMarker(home),
    ocwHome: () => home,
    browser: async () => resolveBrowser(await config(), env),
    browserPlatform: () => cftPlatformOf(process.platform, process.arch),
    installedBrowser: () => installedBrowser(browsersRoot({ ...env, OCW_HOME: home })),
    missingLibraries: async (exe) => (process.platform === "linux" ? missingLinuxLibraries(exe) : []),
    osRelease: async () => (process.platform === "linux" ? readOsRelease() : null),
    appArmorFix: async (exe) => (process.platform === "linux" ? appArmorFixLine(exe) : null),
    inContainer: () => existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
    projectsRoot: async () =>
      projectsRootStatus({
        config: await config(),
        env,
        host: await resolveHostKind({ env, home, entry: process.argv[1] }),
        home: probes.homeDir?.() ?? homedir(),
        ocwHome: home,
      }),
  };
  return { ...base, ...probes };
}

// ---------------------------------------------------------------- output

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The human report: a header naming the account and device, one line per check, its fix indented, the link, counts. */
export function formatDoctorText(report: DoctorReport): string {
  const lines = [`ocw-runtime doctor · account ${report.account}`, ""];
  const idWidth = Math.max(...DOCTOR_CHECK_IDS.map((id) => id.length));
  for (const c of report.checks) {
    lines.push(`  ${c.status.padEnd(4)}  ${c.id.padEnd(idWidth)}  ${c.summary}`);
    if (c.fix) lines.push(`        ${" ".repeat(idWidth)}  → ${c.fix}`);
  }
  lines.push("");
  lines.push(
    report.link
      ? `Share this device with members and teams in Settings › Devices: ${report.link}`
      : "Share this device with members and teams in your workspace's Settings › Devices",
  );
  lines.push(`${plural(report.counts.warn, "warning")}, ${plural(report.counts.fail, "failure")}`);
  return `${lines.join("\n")}\n`;
}

/** `ocw-runtime doctor --json`: the report itself, already safe. */
export function formatDoctorJson(report: DoctorReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/** 1 when any check fails, else 0 (warnings do not fail the command). */
export function doctorExitCode(report: DoctorReport): 0 | 1 {
  return report.checks.some((c) => c.status === "fail") ? 1 : 0;
}
