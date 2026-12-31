// Daemon configuration (~/.ocw/runtime.json), public device references and local projects.
// (~/.ocw/projects.json). Absolute project paths live ONLY in the registry on this device.

import { createHash, randomUUID } from "node:crypto";
import { constants, lstatSync, unlinkSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  DeviceHostKind,
  type DeviceProjectAnnouncement,
  RuntimeUpdatesLevel,
  type RuntimeUpdatesLevelSource,
} from "@ocw/contracts";
import { z } from "zod";
import { isGitRepo, repoInfo } from "./git.js";
import { installedBundlePath, installInfoPath } from "./install-info.js";
import { bundledFolderHelper } from "./local-folders/artifact.js";
import type { FolderHelper } from "./local-folders/native.js";
import { assertProjectClear, withFolderCatalog } from "./local-folders/roots.js";

export function ocwHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OCW_HOME ? resolve(env.OCW_HOME) : join(homedir(), ".ocw");
}

/**
 * 07.22 (D-04, D-19): the defaults of runtime.json's `projects` section. Defined here (not in projects-root.ts, which
 * re-exports them in `PROJECTS_DEFAULTS`) so the schema below never depends on a module that imports this one.
 */
export const PROJECTS_CONFIG_DEFAULTS = { maxPerTeam: 200, cloneMaxBytes: 1024 ** 3 } as const;
/** The largest clone a device accepts, whatever runtime.json says (8 GiB). */
const PROJECTS_CLONE_MAX_BYTES_CEILING = 8 * 1024 ** 3;

export const RuntimeConfigSchema = z.object({
  serverUrl: z.string().url().default("http://localhost:4000"),
  /** Historical location. Its presence triggers migration guidance and never authorizes a read. */
  deviceTokenPath: z.string().optional(),
  /** Opaque local handle only. The protected service provider owns the key, binding and generation. */
  deviceKeyRef: z.uuid().optional(),
  /** The tenant confirmed by the signed approval. Never infer it from a label. */
  organizationId: z.uuid().optional(),
  deviceName: z.string().optional(),
  /**
   * Phase 07.12 (D-06, PD-09): the paired device's id, written at pairing (typed code or device code) from the API's
   * answer; read by `setup` and `doctor` to say which device this is. Local only; absent before 07.12.
   */
  deviceId: z.uuid().optional(),
  /**
   * Phase 07.12 (D-06, PD-09): the workspace's web origin from the pairing answer, so `setup` and `doctor` can print
   * `<webUrl>/settings/devices` (sharing stays in the web). Local only; absent before 07.12 or from an older API.
   */
  webUrl: z.url().optional(),
  /**
   * Phase 07.12 (D-06, PD-09, RESEARCH Pitfall 3): whom this device was paired with, so a server admin sees who owns it
   * ("Paired with <organization> as <owner>"). Written at pairing, read by `setup` and `doctor`. Local only.
   */
  pairedWith: z
    .object({ organization: z.string().max(200), owner: z.string().max(200), at: z.string() })
    .optional(),
  /**
   * Runtimes run on the user's own CLI logins (Claude Pro/Max, ChatGPT). API keys in the
   * environment are stripped unless `useApiKey` is explicitly true (metered billing).
   */
  claude: z
    .object({ path: z.string().optional(), useApiKey: z.boolean().default(false) })
    .default({ useApiKey: false }),
  codex: z
    .object({ path: z.string().optional(), useApiKey: z.boolean().default(false) })
    .default({ useApiKey: false }),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  /**
   * ADR-0012 / P-12: the device owner's LOCAL Full access opt-in (default off). Set only on this device: the desktop
   * Runtime menu, `ocw-runtime full-access on|off`, or `OCW_ALLOW_FULL_ACCESS` for a headless daemon. Never by the
   * server or the web.
   */
  fullAccess: z.object({ optIn: z.boolean().default(false) }).default({ optIn: false }),
  /**
   * Phase 07.11 (D-02): this device's own runtime CLI updates level (default `automatic`). Set only on this device:
   * the desktop app's menu, `ocw-runtime updates automatic|notify|off`, or `OCW_RUNTIME_UPDATES` for a headless daemon.
   * It can only lower the organization's level (the effective level is the lower of the two), never raise it.
   */
  runtimeUpdates: z
    .object({ level: RuntimeUpdatesLevel.default("automatic") })
    .default({ level: "automatic" }),
  /**
   * Phase 07.16 (D-19): the device owner's LOCAL isolated-server mark (default off): bots that read outside content may
   * run Full access sessions here. Honoured by the server only for headless service daemons (`resolveHostKind`); set
   * only on this device (`ocw-runtime isolated-server on|off`, or `OCW_ISOLATED_SERVER`), never by the server or the web.
   */
  isolatedServer: z.object({ on: z.boolean().default(false) }).default({ on: false }),
  /**
   * Phase 07.13 (D-10): the device owner's LOCAL Work Zone browser opt-in (default off). Set only on this device: the
   * desktop tray, `ocw-runtime browser on|off`, or `OCW_ALLOW_BROWSER` for a headless daemon; never by the server or
   * the web. `sandbox` (PD-18): Chromium's sandbox is always on; `container` turns it off only when the daemon itself
   * runs in a container (`/.dockerenv` or `/run/.containerenv`), never as an automatic fallback (`OCW_BROWSER_SANDBOX`).
   */
  browser: z
    .object({ optIn: z.boolean().default(false), sandbox: z.enum(["on", "container"]).default("on") })
    .default({ optIn: false, sandbox: "on" }),
  /**
   * ADR-0203: the device owner's LOCAL terminals opt-in (default off). Set only on this device: the desktop Runtime
   * menu, `ocw-runtime terminal on|off`, or `OCW_ALLOW_TERMINAL` for a headless daemon; never by the server or the web.
   */
  terminal: z.object({ optIn: z.boolean().default(false) }).default({ optIn: false }),
  /**
   * 07.22 D-04: the device's managed root for member-created projects; device-only, never sent. Set only on this
   * device (`ocw-runtime projects-root <dir>|off`, `setup --projects-root`, the desktop Runtime menu, or
   * `OCW_PROJECTS_ROOT`); `resolveProjectsRoot` decides (a desktop host defaults to `~/OCW Projects`, a service host
   * without a root creates nothing). `maxPerTeam` (D-19) caps the folders per team; `cloneMaxBytes` caps one clone.
   */
  projects: z
    .object({
      root: z.string().max(4096).optional(),
      maxPerTeam: z.number().int().min(1).max(10_000).default(PROJECTS_CONFIG_DEFAULTS.maxPerTeam),
      cloneMaxBytes: z
        .number()
        .int()
        .min(1)
        .max(PROJECTS_CLONE_MAX_BYTES_CEILING)
        .default(PROJECTS_CONFIG_DEFAULTS.cloneMaxBytes),
    })
    .default({ ...PROJECTS_CONFIG_DEFAULTS }),
});
export type RuntimeConfig = z.infer<typeof RuntimeConfigSchema>;

/** Where the effective Full access opt-in comes from: the environment wins over runtime.json. */
export type FullAccessSource = "env" | "config";

/**
 * The effective opt-in. `OCW_ALLOW_FULL_ACCESS` = "1"/"true" → on, "0"/"false" → off (headless servers, or to force
 * it off whatever the file says); any other value is ignored and runtime.json decides.
 */
export function resolveFullAccess(
  config: Pick<RuntimeConfig, "fullAccess">,
  env: NodeJS.ProcessEnv = process.env,
): { optIn: boolean; source: FullAccessSource } {
  const raw = env.OCW_ALLOW_FULL_ACCESS?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return { optIn: true, source: "env" };
  if (raw === "0" || raw === "false") return { optIn: false, source: "env" };
  return { optIn: config.fullAccess?.optIn === true, source: "config" };
}

/**
 * Phase 07.11 (D-02): the device's runtime updates level. `OCW_RUNTIME_UPDATES` = `automatic` | `notify` | `off` wins
 * (headless servers); any other value is ignored and runtime.json decides (default `automatic`).
 */
export function resolveRuntimeUpdates(
  config: Partial<Pick<RuntimeConfig, "runtimeUpdates">>,
  env: NodeJS.ProcessEnv = process.env,
): { level: RuntimeUpdatesLevel; source: RuntimeUpdatesLevelSource } {
  const fromEnv = RuntimeUpdatesLevel.safeParse(env.OCW_RUNTIME_UPDATES?.trim().toLowerCase());
  if (fromEnv.success) return { level: fromEnv.data, source: "env" };
  return { level: config.runtimeUpdates?.level ?? "automatic", source: "config" };
}

/** Where the effective isolated-server mark comes from: the environment wins over runtime.json. */
export type IsolatedServerSource = "env" | "config";

/**
 * Phase 07.16 (D-19): the effective isolated-server mark. `OCW_ISOLATED_SERVER` = "1"/"true" → on, "0"/"false" → off;
 * any other value is ignored and runtime.json decides (default off). Like `resolveFullAccess`.
 */
export function resolveIsolatedServer(
  config: Partial<Pick<RuntimeConfig, "isolatedServer">>,
  env: NodeJS.ProcessEnv = process.env,
): { on: boolean; source: IsolatedServerSource } {
  const raw = env.OCW_ISOLATED_SERVER?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return { on: true, source: "env" };
  if (raw === "0" || raw === "false") return { on: false, source: "env" };
  return { on: config.isolatedServer?.on === true, source: "config" };
}

/** ADR-0203: `OCW_ALLOW_TERMINAL` = "1"/"true" → on, "0"/"false" → off; else runtime.json, off by default. */
export function resolveTerminal(
  config: { terminal?: { optIn?: boolean } | undefined },
  env: NodeJS.ProcessEnv = process.env,
): { optIn: boolean; source: BrowserOptInSource } {
  const raw = env.OCW_ALLOW_TERMINAL?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return { optIn: true, source: "env" };
  if (raw === "0" || raw === "false") return { optIn: false, source: "env" };
  return config.terminal?.optIn === true
    ? { optIn: true, source: "config" }
    : { optIn: false, source: "default" };
}

/** Where the effective browser opt-in comes from: the environment, runtime.json, or nothing (off, the default). */
export type BrowserOptInSource = "env" | "config" | "default";
export type BrowserSandboxMode = "on" | "container";

/**
 * Phase 07.13 (D-10, PD-18, PD-27): the effective browser opt-in and sandbox mode. `OCW_ALLOW_BROWSER` = "1"/"true" →
 * on, "0"/"false" → off; any other value is ignored and runtime.json decides (`config` when it says on; off is the
 * default, so an absent or false value reads `default`). `OCW_BROWSER_SANDBOX` = `on` | `container` wins over the
 * file's `browser.sandbox`; any other value is ignored (the sandbox stays on).
 */
export function resolveBrowser(
  config: { browser?: { optIn?: boolean; sandbox?: BrowserSandboxMode } | undefined },
  env: NodeJS.ProcessEnv = process.env,
): { optIn: boolean; source: BrowserOptInSource; sandbox: BrowserSandboxMode } {
  const rawSandbox = env.OCW_BROWSER_SANDBOX?.trim().toLowerCase();
  const sandbox: BrowserSandboxMode =
    rawSandbox === "on" || rawSandbox === "container"
      ? rawSandbox
      : config.browser?.sandbox === "container"
        ? "container"
        : "on";
  const raw = env.OCW_ALLOW_BROWSER?.trim().toLowerCase();
  if (raw === "1" || raw === "true") return { optIn: true, source: "env", sandbox };
  if (raw === "0" || raw === "false") return { optIn: false, source: "env", sandbox };
  return config.browser?.optIn === true
    ? { optIn: true, source: "config", sandbox }
    : { optIn: false, source: "default", sandbox };
}

/**
 * Phase 07.16 (PD-18): how this daemon runs. `OCW_RUNTIME_HOST` = `desktop` | `service` decides (the desktop app's
 * launcher sets `desktop`; the systemd and launchd units set `service`); otherwise `service` when `install.sh`'s record
 * (`<home>/runtime/install.json`) exists and `entry` (the running script) is the installed bundle; otherwise unknown
 * (null). Both paths are compared on this device only: only the answer is reported to the server.
 */
export async function resolveHostKind(p: {
  env: NodeJS.ProcessEnv;
  home: string;
  entry: string | undefined;
}): Promise<DeviceHostKind | null> {
  const fromEnv = DeviceHostKind.safeParse(p.env.OCW_RUNTIME_HOST?.trim().toLowerCase());
  if (fromEnv.success) return fromEnv.data;
  if (!p.entry) return null;
  try {
    await stat(installInfoPath(p.home));
  } catch {
    return null;
  }
  const real = (path: string) => realpath(path).catch(() => resolve(path));
  const [entry, bundle] = await Promise.all([real(p.entry), real(installedBundlePath(p.home))]);
  return entry === bundle ? "service" : null;
}

export function fullAccessOptIn(
  config: Pick<RuntimeConfig, "fullAccess">,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return resolveFullAccess(config, env).optIn;
}

/**
 * Writes `fullAccess.optIn` into `<home>/runtime.json` (atomic, 0600), keeping every other key. A malformed file is
 * never overwritten (the error is surfaced). Only local callers use this (CLI, tests); the desktop app has its own
 * writer for the same file. A running daemon picks the change up on `reloadConfig`.
 */
export async function setFullAccessOptIn(home: string, on: boolean): Promise<void> {
  await patchRuntimeJsonSection(home, "fullAccess", { optIn: on });
}

/**
 * Phase 07.11 (D-02): writes `runtimeUpdates.level` into `<home>/runtime.json` (atomic, 0600), keeping every other key,
 * exactly like `setFullAccessOptIn`. Local callers only (CLI, tests; the desktop app has its own writer). A running
 * daemon applies it on the value-less `reloadConfig`; `OCW_RUNTIME_UPDATES` still wins.
 */
export async function setRuntimeUpdatesLevel(home: string, level: RuntimeUpdatesLevel): Promise<void> {
  await patchRuntimeJsonSection(home, "runtimeUpdates", { level: RuntimeUpdatesLevel.parse(level) });
}

/**
 * Phase 07.16 (D-19): writes `isolatedServer.on` into `<home>/runtime.json` (atomic, 0600), keeping every other key,
 * exactly like `setFullAccessOptIn`. Local callers only (the CLI, tests). A running daemon applies it on the value-less
 * `reloadConfig`; `OCW_ISOLATED_SERVER` still wins.
 */
export async function setIsolatedServer(home: string, on: boolean): Promise<void> {
  await patchRuntimeJsonSection(home, "isolatedServer", { on });
}

/**
 * Phase 07.13 (D-10, PD-27): writes `browser.optIn` into `<home>/runtime.json` (atomic, 0600), keeping every other key
 * (the sandbox mode included), exactly like `setFullAccessOptIn`. Local callers only (the CLI, tests; the desktop app
 * has its own writer). A running daemon applies it on the value-less `reloadConfig`; `OCW_ALLOW_BROWSER` still wins.
 */
export async function setBrowserOptIn(home: string, on: boolean): Promise<void> {
  await patchRuntimeJsonSection(home, "browser", { optIn: on });
}

export async function setTerminalOptIn(home: string, on: boolean): Promise<void> {
  await patchRuntimeJsonSection(home, "terminal", { optIn: on });
}

/**
 * Merges `patch` into one object section of runtime.json (atomic, 0600); a malformed file is never overwritten. A key
 * patched to `undefined` is removed (JSON has no undefined). Local callers only: this module's setters and
 * `setProjectsRoot` (projects-root.ts).
 */
export async function patchRuntimeJsonSection(
  home: string,
  section: "fullAccess" | "runtimeUpdates" | "isolatedServer" | "browser" | "terminal" | "projects",
  patch: Record<string, unknown>,
): Promise<void> {
  await ensureOcwHome(home);
  const file = join(home, "runtime.json");
  const raw = (await readJson(file)) ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("cannot update runtime.json: it is not a JSON object");
  }
  const current = raw as Record<string, unknown>;
  const previous = current[section];
  const kept = typeof previous === "object" && previous !== null && !Array.isArray(previous) ? previous : {};
  await writeJsonAtomic(file, { ...current, [section]: { ...kept, ...patch } });
}

async function readJson(path: string): Promise<unknown | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`cannot read ${basename(path)}: ${(err as Error).message}`);
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

export async function ensureOcwHome(home: string): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700).catch(() => undefined);
}

export async function loadConfig(home: string, env: NodeJS.ProcessEnv = process.env): Promise<RuntimeConfig> {
  const raw = (await readJson(join(home, "runtime.json"))) ?? {};
  const merged = { ...(raw as Record<string, unknown>) };
  if (env.OCW_SERVER_URL) merged.serverUrl = env.OCW_SERVER_URL;
  if (env.OCW_LOG_LEVEL) merged.logLevel = env.OCW_LOG_LEVEL;
  return RuntimeConfigSchema.parse(merged);
}

/** Read the saved public coordinates without applying environment overrides, creating a home,
 * or opening a bearer file. A corrupt or redirected registration must never become a fresh one. */
export async function savedDeviceReference(home: string) {
  const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
  const absent = () => ({ config: RuntimeConfigSchema.parse({}), recordedServer: undefined });
  const dir = await lstat(home).catch((error) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!dir) return absent();
  const uid = process.getuid?.();
  if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || (dir.mode & 0o022) !== 0)))
    throw new Error("Unsafe runtime home");
  const fd = await open(
    join(home, "runtime.json"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error) => {
    if (missing(error)) return null;
    throw error;
  });
  if (!fd) return absent();
  try {
    const s = await fd.stat();
    if (
      !s.isFile() ||
      s.nlink !== 1 ||
      s.size > 1024 * 1024 ||
      (uid !== undefined && (s.uid !== uid || (s.mode & 0o022) !== 0))
    )
      throw new Error("Unsafe runtime settings");
    const raw: unknown = JSON.parse(await fd.readFile("utf8"));
    const config = RuntimeConfigSchema.parse(raw);
    const recordedServer = z.object({ serverUrl: z.url().optional() }).parse(raw).serverUrl;
    return { config, recordedServer };
  } finally {
    await fd.close();
  }
}

/** Merely detecting a legacy source must never read its value or follow its path. */
export async function legacyDeviceSource(home: string, config: RuntimeConfig, env: NodeJS.ProcessEnv) {
  if (
    env.OCW_DEVICE_TOKEN !== undefined ||
    env.OCW_DEVICE_TOKEN_FILE !== undefined ||
    config.deviceTokenPath !== undefined
  )
    return "external";
  try {
    const file = await lstat(join(home, "device-token"));
    return file.isFile() && file.nlink === 1 ? "managed" : "external";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
}

/** The marker contains only a digest. Neither a path nor the legacy secret can be supplied
 * by the marker. A changed, shared or externally configured file is the owner's responsibility. */
const pendingRetirement = "device-token.retirement";
type PublicBinding = Pick<RuntimeConfig, "deviceId" | "deviceKeyRef" | "organizationId" | "serverUrl">;

function managedFileIdentity(home: string) {
  const file = lstatSync(join(home, "device-token"), { bigint: true });
  const uid = process.getuid?.();
  if (
    !file.isFile() ||
    file.nlink !== 1n ||
    uid === undefined ||
    file.uid !== BigInt(uid) ||
    (file.mode & 0o077n) !== 0n
  )
    return null;
  return [file.dev, file.ino, file.ctimeNs, file.mtimeNs, file.size, file.uid].join("/");
}
function retirementDigest(profile: PublicBinding, identity: string) {
  const { serverUrl, deviceId, organizationId, deviceKeyRef } = profile;
  if (!deviceId || !organizationId || !deviceKeyRef) return null;
  return createHash("sha256")
    .update(JSON.stringify([serverUrl, deviceId, organizationId, deviceKeyRef, identity]))
    .digest();
}

/** Capture metadata before owner approval. Stage cleanup only for the same registration after
 * signed enrollment has completed. A failed or interrupted upgrade leaves the file untouched. */
export async function captureLegacyToken(
  home: string,
  saved: Awaited<ReturnType<typeof savedDeviceReference>>,
  env: NodeJS.ProcessEnv,
) {
  const old = saved.config;
  const source = await legacyDeviceSource(home, old, env);
  const identity = source === "managed" ? managedFileIdentity(home) : null;
  return async (next: PublicBinding): Promise<"external" | "absent" | "pending"> => {
    if (source === "absent") return "absent";
    if (
      !identity ||
      !old.deviceId ||
      old.deviceKeyRef ||
      !saved.recordedServer ||
      old.deviceId !== next.deviceId ||
      (old.organizationId && old.organizationId !== next.organizationId) ||
      new URL(saved.recordedServer).href.replace(/\/$/, "") !== next.serverUrl
    )
      return "external";
    try {
      const { config } = await savedDeviceReference(home);
      const digest = retirementDigest(next, identity);
      if (
        !digest ||
        !retirementDigest(config, identity)?.equals(digest) ||
        identity !== managedFileIdentity(home)
      )
        return "external";
      const marker = await open(join(home, pendingRetirement), "wx", 0o600);
      try {
        await marker.writeFile(digest);
        await marker.sync();
      } finally {
        await marker.close();
      }
      return "pending";
    } catch {
      return "external";
    }
  };
}

/** Called only by onReady after signed welcome and any negotiated resume. Check the saved
 * binding, current socket and exact file again, with no await between final checks and unlink. */
export async function retireLegacyToken(home: string, profile: PublicBinding, connected: () => boolean) {
  const path = join(home, pendingRetirement);
  const marker = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    () => null,
  );
  if (!marker) return;
  try {
    const info = await marker.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size !== 32 ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o077) !== 0
    )
      return;
    const expected = await marker.readFile();
    const { config, recordedServer } = await savedDeviceReference(home);
    if (!recordedServer || config.deviceTokenPath !== undefined) return;
    const identity = managedFileIdentity(home);
    if (
      !identity ||
      !retirementDigest(config, identity)?.equals(expected) ||
      !retirementDigest(profile, identity)?.equals(expected) ||
      !connected()
    )
      return;
    const current = lstatSync(path);
    if (current.dev !== info.dev || current.ino !== info.ino) return;
    unlinkSync(join(home, "device-token"));
    unlinkSync(path);
  } finally {
    await marker.close();
  }
}

/** Clear obsolete inputs before starting any child. Only setup examines migration markers. */
export function discardLegacyDeviceEnvironment(env: NodeJS.ProcessEnv): void {
  delete env.OCW_DEVICE_TOKEN;
  delete env.OCW_DEVICE_TOKEN_FILE;
}

export function deviceName(config: RuntimeConfig): string {
  return config.deviceName ?? hostname().replace(/\.local$/, "");
}

export function toWebSocketUrl(serverUrl: string): string {
  const u = new URL(serverUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : u.protocol === "http:" ? "ws:" : u.protocol;
  u.pathname = `${u.pathname.replace(/\/$/, "")}/runtime/ws`;
  u.search = "";
  u.hash = "";
  return u.toString();
}

// -----------------------------------------------------------------------------------------------
// Project registry
// -----------------------------------------------------------------------------------------------

export const LocalProjectSchema = z.object({
  /** Identity of a private directory the daemon allocated. A replaced inode is never adopted. */
  scratch: z.object({ id: z.uuid(), device: z.string(), inode: z.string() }).optional(),
  localId: z.string(),
  path: z.string(), // absolute, device-local only
  name: z.string(),
  gitRemote: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  /** False when the folder is in no git repository (registered as it is). Absent on entries written before it. */
  git: z.boolean().optional(),
  addedAt: z.string(),
  /**
   * 07.22 (D-07): the server's creation id when this device created the folder for a `project.create` command; a
   * redelivered command finds it here and is answered again instead of creating a second folder. Absent otherwise.
   */
  creationId: z.string().optional(),
  /** 07.22 (D-04): the team (unit id) the folder was created for; its team folder is `teamFolders[unitId]`. */
  unitId: z.string().optional(),
  /** ADR-0128: a folder its owner chose, until the server says the creation made a project of it (`confirm`). */
  unconfirmed: z.literal(true).optional(),
});
export type LocalProject = z.infer<typeof LocalProjectSchema>;

const RegistryFileSchema = z.object({
  projects: z.array(LocalProjectSchema).default([]),
  /**
   * 07.22 (D-04): unit id → the folder under the managed root holding that team's projects, allocated once from the
   * team's name and kept when the team is renamed (a rename never moves folders).
   */
  teamFolders: z.record(z.string(), z.string()).default({}),
});

export class ProjectRegistry {
  private projects: LocalProject[] = [];
  private teamFolderMap: Record<string, string> = {};
  private readonly file: string;

  constructor(
    private readonly home: string,
    private readonly folderHelper?: FolderHelper,
  ) {
    this.file = join(home, "projects.json");
  }

  async load(): Promise<void> {
    const raw = await readJson(this.file);
    const parsed = raw === undefined ? undefined : RegistryFileSchema.parse(raw);
    // A v0.6.8 entry can name its folder through a symbolic link, and a session binds only a canonical folder
    // (`checkout-binding.ts`). Each folder is taken by its real path here, before any session can start; a missing
    // or unreadable one keeps its entry as it was. The next save persists the real path.
    this.projects = await Promise.all(
      (parsed?.projects ?? []).map(async (p) => {
        if (p.scratch) return p;
        const real = await realpath(p.path).catch(() => p.path);
        return real === p.path ? p : { ...p, path: real };
      }),
    );
    this.teamFolderMap = parsed?.teamFolders ?? {};
  }

  list(): LocalProject[] {
    return [...this.projects];
  }

  get(localId: string): LocalProject | undefined {
    return this.projects.find((p) => p.localId === localId);
  }

  /** 07.22 (D-07): the folder this device created for the server's creation `creationId`, if any. */
  findByCreationId(creationId: string): LocalProject | undefined {
    return this.projects.find((p) => p.creationId === creationId);
  }

  /** 07.22 (D-04): the team folder allocated for `unitId`, if any. */
  teamFolder(unitId: string): string | undefined {
    return Object.hasOwn(this.teamFolderMap, unitId) ? this.teamFolderMap[unitId] : undefined;
  }

  /** 07.22 (D-04): every allocated team folder name. */
  teamFolderNames(): string[] {
    return Object.values(this.teamFolderMap);
  }

  /** 07.22 (D-04): records `unitId`'s team folder once (an allocated one never changes). */
  async setTeamFolder(unitId: string, folder: string): Promise<void> {
    if (this.teamFolder(unitId) !== undefined) throw new Error("team folder already allocated");
    this.teamFolderMap = { ...this.teamFolderMap, [unitId]: folder };
    await this.save();
  }

  /** What the server is allowed to see: no paths. */
  toSynced(): DeviceProjectAnnouncement[] {
    return this.projects
      .filter((p) => !p.scratch)
      .map(({ localId, name, gitRemote, defaultBranch, git, unconfirmed }) => ({
        localId,
        name,
        gitRemote,
        defaultBranch,
        ...(git === undefined ? {} : { git }),
        ...(unconfirmed ? { unconfirmed } : {}),
      }));
  }

  /** ADR-0128: the server knows these projects: a chosen folder among them is a project like any other from now on. */
  async confirm(localIds: ReadonlySet<string>): Promise<void> {
    const confirmed = this.projects.filter((p) => p.unconfirmed && localIds.has(p.localId));
    if (confirmed.length === 0) return;
    for (const p of confirmed) delete p.unconfirmed;
    await this.save();
  }

  /**
   * Quick 261119-ngw: re-detects whether each project is in a git repository, with the same check an isolated worktree
   * makes, so the server learns it for entries written before the flag and for folders whose git changed since they
   * were added (it decides a bot session's worktree from it). A folder that is gone keeps its flag. Saves on a change;
   * true when something changed.
   */
  async refreshGit(): Promise<boolean> {
    let changed = false;
    for (const p of this.projects) {
      if (p.scratch) continue;
      if (
        !(await stat(p.path).then(
          (s) => s.isDirectory(),
          () => false,
        ))
      )
        continue;
      const git = await isGitRepo(p.path);
      if (p.git !== git) {
        p.git = git;
        changed = true;
      }
    }
    if (changed) await this.save();
    return changed;
  }

  /**
   * Registers a folder (idempotent by its real path). 07.22: `origin` marks a folder this device created for a server
   * creation (`creationId`) of a team (`unitId`), or a folder its owner chose for one (ADR-0128: `chosen`), which must
   * still be at exactly `path`. A chosen folder the server never confirmed is free to be chosen or added again.
   */
  async add(
    path: string,
    name?: string,
    origin?: { creationId: string; unitId?: string; chosen?: true },
  ): Promise<LocalProject> {
    const abs = await realpath(resolve(path)).catch(() => {
      throw new Error("path does not exist");
    });
    // Checked against the project rule at this very path: a link swapped in since then leads somewhere unchecked.
    if (origin?.chosen && abs !== path) throw new Error("path changed");
    if (!(await stat(abs)).isDirectory()) throw new Error("path is not a directory");
    const helper = this.folderHelper ?? (await bundledFolderHelper());
    return withFolderCatalog(this.home, helper, async () => {
      await assertProjectClear(this.home, abs);
      const existing = this.projects.find((p) => p.path === abs);
      if (existing && !existing.unconfirmed) return existing;
      if (existing) {
        // The earlier creation failed or was never answered. This one takes the entry, under its own name.
        existing.name = name?.trim() || basename(abs);
        if (origin?.chosen) existing.creationId = origin.creationId;
        else {
          delete existing.creationId;
          delete existing.unconfirmed;
        }
        await this.save();
        return existing;
      }
      const info = (await isGitRepo(abs)) ? await repoInfo(abs) : null;
      const project: LocalProject = {
        localId: `lp_${randomUUID()}`,
        path: abs,
        name: name?.trim() || basename(abs),
        gitRemote: info?.remote ?? null,
        defaultBranch: info?.defaultBranch ?? null,
        // A folder without git is a valid project (the Work Zone works without it); nothing is created in it.
        git: info !== null,
        addedAt: new Date().toISOString(),
        ...(origin ? { creationId: origin.creationId } : {}),
        ...(origin?.unitId ? { unitId: origin.unitId } : {}),
        ...(origin?.chosen ? { unconfirmed: true as const } : {}),
      };
      await assertProjectClear(this.home, abs);
      this.projects.push(project);
      await this.save();
      return project;
    });
  }

  /**
   * Phase 07.12 (D-07): the project `ref` names, as `remove-project` takes it. In order: an exact `localId`; a directory
   * (`ref` contains `/` or starts with `.` or `~`; `~/` expands against the user's home) matched by its real path, or by
   * the plain resolved path when the directory no longer exists; else a name that exactly one project has. An ambiguous
   * name or no match throws, listing the candidates (or every registered project) by name and id.
   */
  async resolveRef(ref: string, opts: { cwd?: string; userHome?: string } = {}): Promise<LocalProject> {
    const byId = this.get(ref);
    if (byId) return byId;
    const label = (p: LocalProject) => `${p.name} (${p.localId})`;
    const noMatch = () =>
      new Error(
        this.projects.length === 0
          ? `no registered project matches "${ref}"; none are registered`
          : `no registered project matches "${ref}"; registered: ${this.projects.map(label).join(", ")}`,
      );
    if (ref.includes("/") || ref.startsWith(".") || ref.startsWith("~")) {
      const expanded =
        ref === "~" || ref.startsWith("~/") ? join(opts.userHome ?? homedir(), ref.slice(1)) : ref;
      const abs = resolve(opts.cwd ?? process.cwd(), expanded);
      const real = await realpath(abs).catch(() => abs);
      const match = this.projects.find((p) => p.path === real) ?? this.projects.find((p) => p.path === abs);
      if (match) return match;
      throw noMatch();
    }
    const named = this.projects.filter((p) => p.name === ref);
    if (named.length === 1 && named[0]) return named[0];
    if (named.length > 1)
      throw new Error(`ambiguous: ${named.map(label).join(", ")}; use the id or the directory`);
    throw noMatch();
  }

  /** The registry write is the commit point of a temporary-folder operation, serialised on the project chain. */
  async saveScratch(localId: string, project: LocalProject | null): Promise<void> {
    const current = this.get(localId);
    if (current && !current.scratch) throw new Error("not a temporary folder");
    const next = this.projects.filter((p) => p.localId !== localId);
    if (project) next.push(project);
    await writeJsonAtomic(this.file, { projects: next, teamFolders: this.teamFolderMap });
    this.projects = next;
  }

  async remove(localId: string): Promise<boolean> {
    if (this.get(localId)?.scratch) return false;
    const before = this.projects.length;
    this.projects = this.projects.filter((p) => p.localId !== localId);
    if (this.projects.length === before) return false;
    await this.save();
    return true;
  }

  private async save(): Promise<void> {
    await writeJsonAtomic(this.file, { projects: this.projects, teamFolders: this.teamFolderMap });
  }
}
