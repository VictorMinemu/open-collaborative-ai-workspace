// 07.22 (D-04, D-19, principle 7): where this device creates the project folders members ask for from the web. The
// managed root is configured on the device only (runtime.json `projects.root`, `OCW_PROJECTS_ROOT`, the install flag,
// the desktop default or its Runtime menu) and checked here with the one refusal rule of `add-project`
// (`projectDirRefusal`). The absolute path never leaves the device: the server only ever learns "set up / not set up"
// (announced by the daemon), and nothing here logs or prints it. No network, no Electron.

import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { DeviceHostKind } from "@ocw/contracts";
import { PROJECTS_CONFIG_DEFAULTS, patchRuntimeJsonSection, type RuntimeConfig } from "./config.js";
import { projectDirRefusal } from "./project-dir.js";

/** The project folder defaults: per-team cap (D-19), clone size cap, and the two default folder names. */
export const PROJECTS_DEFAULTS = {
  ...PROJECTS_CONFIG_DEFAULTS,
  /** A desktop host's root when none is configured: `~/OCW Projects`. */
  desktopFolderName: "OCW Projects",
  /** What `setup --yes` stores on a service install without `--projects-root`: `~/ocw-projects`. */
  serviceYesFolderName: "ocw-projects",
} as const;

/** Where the effective root comes from: the environment, runtime.json, the desktop default, or nowhere. */
export type ProjectsRootSource = "env" | "config" | "desktop-default" | "none";

export interface ResolvedProjectsRoot {
  /** Absolute; null when this device creates no projects. Device-local only. */
  root: string | null;
  source: ProjectsRootSource;
}

/** `~` and `~/…` against the user's home, then absolute against the current directory. */
function absolutePath(dir: string, home: string): string {
  const d = dir.trim();
  if (d === "~") return home;
  if (d.startsWith("~/")) return join(home, d.slice(2));
  return resolve(d);
}

/**
 * The effective root: `OCW_PROJECTS_ROOT` wins; then runtime.json's `projects.root`; then a desktop host's
 * `<home>/OCW Projects`; a service or unknown host without one has none (project creation is not announced).
 */
export function resolveProjectsRoot(p: {
  config: { projects?: Partial<Pick<RuntimeConfig["projects"], "root">> | undefined };
  env: NodeJS.ProcessEnv;
  host: DeviceHostKind | null;
  home: string;
}): ResolvedProjectsRoot {
  const fromEnv = p.env.OCW_PROJECTS_ROOT?.trim();
  if (fromEnv) return { root: absolutePath(fromEnv, p.home), source: "env" };
  const fromConfig = p.config.projects?.root?.trim();
  if (fromConfig) return { root: absolutePath(fromConfig, p.home), source: "config" };
  if (p.host === "desktop") {
    return { root: join(p.home, PROJECTS_DEFAULTS.desktopFolderName), source: "desktop-default" };
  }
  return { root: null, source: "none" };
}

/** Why a folder cannot be the projects root, as a fixed code. */
export type ProjectsRootRefusal = "forbidden" | "not_directory" | "not_writable" | "missing";

/** The fixed sentence for each refusal; none names a path (they may be pasted into support channels). */
export const PROJECTS_ROOT_REFUSAL_SENTENCES: Readonly<Record<ProjectsRootRefusal, string>> = {
  forbidden:
    "That folder cannot hold projects: pick a dedicated folder, not your home folder, a system folder, Tandem state or ~/Library.",
  not_directory: "That path is not a folder: pick a folder for projects.",
  not_writable: "This device cannot write to that folder: pick a folder its user can write to.",
  missing: "That folder does not exist, and neither does the folder that would hold it.",
};

export type ProjectsRootCheck = { ok: true; realRoot: string } | { ok: false; reason: ProjectsRootRefusal };

export interface ProjectsRootOptions {
  /** More folders the root may not be in or contain (the OCW home when `OCW_HOME` moves it). */
  forbidden?: string[];
}

interface Rule {
  home: string;
  realHome: string;
  forbidden: string[];
  realForbidden: string[];
}

async function rule(home: string, opts: ProjectsRootOptions): Promise<Rule> {
  const abs = resolve(home);
  const forbidden = [join(abs, ".ocw"), ...(opts.forbidden ?? []).map((f) => resolve(f))];
  const real = (p: string) => realpath(p).catch(() => p);
  return {
    home: abs,
    realHome: await real(abs),
    forbidden,
    realForbidden: await Promise.all(forbidden.map(real)),
  };
}

/** The given path and its real path both pass the one refusal rule (Pitfall 5: a symlink never helps). */
function refused(path: string, real: string | null, r: Rule): boolean {
  if (projectDirRefusal(path, r.home, r.forbidden) !== null) return true;
  return real !== null && projectDirRefusal(real, r.realHome, r.realForbidden) !== null;
}

/** Writable and searchable by this process, so folders can be created inside it. */
async function writable(dir: string): Promise<boolean> {
  return access(dir, constants.W_OK | constants.X_OK).then(
    () => true,
    () => false,
  );
}

/**
 * Checks `root` once: not the home folder, not containing it, not a system root, not in OCW state or ~/Library, also
 * after resolving symlinks; an existing, writable folder. Returns its real path, against which later folder creation
 * checks containment (Pitfall 5). Creates nothing.
 */
export async function checkProjectsRoot(
  root: string,
  home: string,
  opts: ProjectsRootOptions = {},
): Promise<ProjectsRootCheck> {
  const r = await rule(home, opts);
  return checkWith(resolve(root), r);
}

async function checkWith(abs: string, r: Rule): Promise<ProjectsRootCheck> {
  if (refused(abs, null, r)) return { ok: false, reason: "forbidden" };
  let real: string;
  try {
    real = await realpath(abs);
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (refused(abs, real, r)) return { ok: false, reason: "forbidden" };
  if (!(await stat(real)).isDirectory()) return { ok: false, reason: "not_directory" };
  if (!(await writable(real))) return { ok: false, reason: "not_writable" };
  return { ok: true, realRoot: real };
}

/**
 * Whether a missing `abs` could be created: its parent exists (real path resolved, so a symlinked parent cannot point
 * into a refused place), is a writable folder, and the folder it would make passes the rule. Creates nothing.
 */
async function creatable(
  abs: string,
  r: Rule,
): Promise<{ ok: true } | { ok: false; reason: ProjectsRootRefusal }> {
  let parent: string;
  try {
    parent = await realpath(dirname(abs));
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (refused(abs, join(parent, basename(abs)), r)) return { ok: false, reason: "forbidden" };
  if (!(await stat(parent)).isDirectory()) return { ok: false, reason: "missing" };
  if (!(await writable(parent))) return { ok: false, reason: "not_writable" };
  return { ok: true };
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

/**
 * `checkProjectsRoot`, creating a missing root first (mode 0700) when its parent exists; never a folder above it (no
 * recursive creation). The desktop default is created this way on first need.
 */
export async function ensureProjectsRoot(
  root: string,
  home: string,
  opts: ProjectsRootOptions = {},
): Promise<ProjectsRootCheck> {
  const r = await rule(home, opts);
  const abs = resolve(root);
  if (refused(abs, null, r)) return { ok: false, reason: "forbidden" };
  if (!(await exists(abs))) {
    const can = await creatable(abs, r);
    if (!can.ok) return can;
    try {
      await mkdir(abs, { mode: 0o700 });
      await chmod(abs, 0o700);
    } catch (err) {
      // Created meanwhile by someone else: the check below decides.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return { ok: false, reason: "not_writable" };
    }
  }
  return checkWith(abs, r);
}

export type SetProjectsRootResult =
  | { ok: true; root: string | null }
  | { ok: false; reason: ProjectsRootRefusal };

/**
 * Writes runtime.json's `projects.root` (atomic, 0600, every other key kept) after creating and checking the folder;
 * `null` removes it (project creation off, unless this is a desktop host or `OCW_PROJECTS_ROOT` is set). The absolute
 * path given is stored as given (resolved), so a moved symlink target follows the link. Local callers only (CLI,
 * setup); a running daemon applies it on `reloadConfig`.
 */
export async function setProjectsRoot(
  ocwHomeDir: string,
  dir: string | null,
  opts: { userHome: string },
): Promise<SetProjectsRootResult> {
  if (dir === null) {
    await patchRuntimeJsonSection(ocwHomeDir, "projects", { root: undefined });
    return { ok: true, root: null };
  }
  const abs = absolutePath(dir, opts.userHome);
  const checked = await ensureProjectsRoot(abs, opts.userHome, { forbidden: [ocwHomeDir] });
  if (!checked.ok) return checked;
  await patchRuntimeJsonSection(ocwHomeDir, "projects", { root: abs });
  return { ok: true, root: abs };
}

export type ProjectsRootState =
  | { state: "set_up"; source: Exclude<ProjectsRootSource, "none"> }
  | { state: "off" }
  | { state: "refused"; source: Exclude<ProjectsRootSource, "none">; reason: ProjectsRootRefusal };

/**
 * Whether project creation is set up here, for `doctor` and `ocw-runtime projects-root` (never the path). The desktop
 * default counts as set up before it exists when it can be created on first need. Creates nothing.
 */
export async function projectsRootStatus(p: {
  config: { projects?: Partial<Pick<RuntimeConfig["projects"], "root">> | undefined };
  env: NodeJS.ProcessEnv;
  host: DeviceHostKind | null;
  home: string;
  ocwHome: string;
}): Promise<ProjectsRootState> {
  const resolved = resolveProjectsRoot(p);
  if (resolved.root === null || resolved.source === "none") return { state: "off" };
  const source = resolved.source;
  const r = await rule(p.home, { forbidden: [p.ocwHome] });
  const checked = await checkWith(resolved.root, r);
  if (checked.ok) return { state: "set_up", source };
  if (checked.reason === "missing" && source === "desktop-default") {
    const can = await creatable(resolved.root, r);
    if (can.ok) return { state: "set_up", source };
    return { state: "refused", source, reason: can.reason };
  }
  return { state: "refused", source, reason: checked.reason };
}
