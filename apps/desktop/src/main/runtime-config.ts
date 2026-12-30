// The Local Runtime daemon's own config file (`<OCW_HOME>/runtime.json`) as far as the desktop app touches it: the
// device owner's Full access opt-in (ADR-0012, P-12), runtime updates level (07.11, D-02) and browser opt-in (07.13,
// D-10, PD-27) and projects folder (07.22, D-04: where members' new projects are created; the path stays on this
// computer). Only the main process writes it, from the Runtime menu (Full access and the browser after a native
// confirmation, the projects folder from a native folder chooser); the web origin and the preload API can
// never change it. The daemon picks the change up on the `reloadConfig` control request (no restart). No Electron
// imports (unit-tested).

import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DesktopRuntimeUpdatesLevel } from "../shared/ipc";
import { refusalReason } from "../shared/project-path";

const FILE = "runtime.json";

async function readObject(ocwHome: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(join(ocwHome, FILE), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`cannot read ${FILE}: ${(err as Error).message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${FILE} is not valid JSON; fix or remove it first`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${FILE} is not a JSON object; fix or remove it first`);
  }
  return value as Record<string, unknown>;
}

/** The opt-in as runtime.json says it (false when the file or the key is missing). */
export async function readDaemonFullAccess(ocwHome: string): Promise<boolean> {
  const config = await readObject(ocwHome);
  const fullAccess = config.fullAccess as { optIn?: unknown } | undefined;
  return fullAccess?.optIn === true;
}

/** Sets `fullAccess.optIn` atomically (temp file + rename, mode 0600), keeping every other key. */
export async function writeDaemonFullAccess(ocwHome: string, on: boolean): Promise<void> {
  await patchSection(ocwHome, "fullAccess", { optIn: on });
}

/** The device's runtime updates level as runtime.json says it (`automatic` when missing or unknown here). */
export async function readDaemonRuntimeUpdates(ocwHome: string): Promise<DesktopRuntimeUpdatesLevel> {
  const config = await readObject(ocwHome);
  const updates = config.runtimeUpdates as { level?: unknown } | undefined;
  const level = DesktopRuntimeUpdatesLevel.safeParse(updates?.level);
  return level.success ? level.data : "automatic";
}

/** Sets `runtimeUpdates.level` atomically (temp file + rename, mode 0600), keeping every other key. */
export async function writeDaemonRuntimeUpdates(
  ocwHome: string,
  level: DesktopRuntimeUpdatesLevel,
): Promise<void> {
  await patchSection(ocwHome, "runtimeUpdates", { level: DesktopRuntimeUpdatesLevel.parse(level) });
}

/** ADR-0203: the terminals opt-in as runtime.json says it (false unless it is exactly true). */
export async function readDaemonTerminal(ocwHome: string): Promise<boolean> {
  const config = await readObject(ocwHome);
  return (config.terminal as { optIn?: unknown } | undefined)?.optIn === true;
}

/** Sets `terminal.optIn` atomically (temp file + rename, mode 0600), keeping every other key. */
export async function writeDaemonTerminal(ocwHome: string, on: boolean): Promise<void> {
  await patchSection(ocwHome, "terminal", { optIn: on === true });
}

/** The browser opt-in as runtime.json says it (false when the file or the key is missing, or the value is not true). */
export async function readDaemonBrowser(ocwHome: string): Promise<boolean> {
  const config = await readObject(ocwHome);
  const browser = config.browser as { optIn?: unknown } | undefined;
  return browser?.optIn === true;
}

/** Sets `browser.optIn` atomically (temp file + rename, mode 0600), keeping `browser.sandbox` and every other key. */
export async function writeDaemonBrowser(ocwHome: string, on: boolean): Promise<void> {
  await patchSection(ocwHome, "browser", { optIn: on === true });
}

/** 07.22 (D-04): the projects folder as runtime.json says it (null when the file or the key is missing). */
export async function readDaemonProjectsRoot(ocwHome: string): Promise<string | null> {
  const config = await readObject(ocwHome);
  const projects = config.projects as { root?: unknown } | undefined;
  return typeof projects?.root === "string" && projects.root.trim() !== "" ? projects.root : null;
}

/**
 * 07.22 (D-04): sets `projects.root` atomically (temp file + rename, mode 0600), keeping `projects.maxPerTeam` and every
 * other key. The caller checks the folder first (`checkProjectsFolder`); the daemon checks it again before using it.
 */
export async function writeDaemonProjectsRoot(ocwHome: string, dir: string): Promise<void> {
  await patchSection(ocwHome, "projects", { root: dir });
}

export type ProjectsFolderCheck = { ok: true; root: string } | { ok: false; error: string };

const FOLDER_FORBIDDEN =
  "That folder cannot hold projects: pick a dedicated folder, not your home folder, a system folder, Tandem state or ~/Library.";

/**
 * 07.22 (D-04, T-07.22-05-01): whether a picked folder may be the projects folder, the daemon's rule
 * (`checkProjectsRoot` in the Local Runtime): not home, not containing it, not a system root, not OCW state or
 * ~/Library, before and after resolving symlinks; an existing folder this user can write to. Fixed sentences, no path.
 */
export async function checkProjectsFolder(
  picked: string,
  opts: { home?: string; forbidden?: string[] } = {},
): Promise<ProjectsFolderCheck> {
  const userHome = resolve(opts.home ?? homedir());
  const realHome = await realpath(userHome).catch(() => userHome);
  const forbidden = [join(userHome, ".ocw"), ...(opts.forbidden ?? []).map((f) => resolve(f))];
  const realForbidden = await Promise.all(forbidden.map((f) => realpath(f).catch(() => f)));
  const abs = resolve(picked);
  if (refusalReason(abs, userHome, forbidden) !== null) return { ok: false, error: FOLDER_FORBIDDEN };
  let real: string;
  try {
    real = await realpath(abs);
  } catch {
    return { ok: false, error: "That folder does not exist." };
  }
  if (refusalReason(real, realHome, realForbidden) !== null) return { ok: false, error: FOLDER_FORBIDDEN };
  if (!(await stat(real)).isDirectory()) {
    return { ok: false, error: "That path is not a folder: pick a folder for projects." };
  }
  const writable = await access(real, constants.W_OK | constants.X_OK).then(
    () => true,
    () => false,
  );
  if (!writable) {
    return { ok: false, error: "This computer cannot write to that folder: pick a folder you can write to." };
  }
  return { ok: true, root: real };
}

/** Merges `patch` into one object section of runtime.json; a malformed file is never overwritten. */
async function patchSection(
  ocwHome: string,
  section: "fullAccess" | "runtimeUpdates" | "browser" | "terminal" | "projects",
  patch: Record<string, unknown>,
): Promise<void> {
  await mkdir(ocwHome, { recursive: true, mode: 0o700 });
  const config = await readObject(ocwHome);
  const previous = config[section];
  const kept = typeof previous === "object" && previous !== null && !Array.isArray(previous) ? previous : {};
  const path = join(ocwHome, FILE);
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ ...config, [section]: { ...kept, ...patch } }, null, 2)}\n`, {
    mode: 0o600,
  });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}
