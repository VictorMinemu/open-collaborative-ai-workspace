// 07.22-07 (D-04, D-06, D-07, principle 7, Pitfalls 3 and 5): the device creates the folder of a project a member asked
// for from the web, inside its managed root: `<root>/<team folder>/<slug>[-n]`, an empty git repository with one commit
// by a fixed identity. Only the payload's grammar-checked slug becomes a path, never the name. The folder is built in a
// temporary folder and renamed into place, every created component is checked to be a real folder (no symlink), and the
// final real path must sit exactly under the root's real path. Git runs with `execFile` (no shell) in an environment
// built from scratch, so the host's git configuration, credentials, hooks and signing never apply. Failures are fixed
// codes on the wire; details go to the local log, sanitised.

import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type DeviceProjectAnnouncement,
  FolderSlug,
  folderSlug,
  folderSlugBase,
  type ProjectCreateErrorCode,
  type ProjectCreatePayload,
  RelativeFolder,
  withFolderSuffix,
} from "@ocw/contracts";
import type { LocalProject, ProjectRegistry } from "./config.js";
import type { Logger } from "./logger.js";
import { type CloneDeps, cloneIntoTemp } from "./project-clone.js";
import { PROJECTS_DEFAULTS } from "./projects-root.js";
import { sanitizeString } from "./sanitize.js";

/** A project creation that failed, with the fixed code the ack carries (never a path or git's output). */
export class ProjectCreateError extends Error {
  constructor(readonly code: ProjectCreateErrorCode) {
    super(code);
    this.name = "ProjectCreateError";
  }
}

/** Who commits a new project's first commit: a fixed identity, so no person's or server's e-mail leaks (D-06). */
const COMMIT_IDENTITY = { name: "Tandem", email: "ocw@localhost.invalid" } as const;

/** The platform's null device: an empty global git config and a hooks folder that holds nothing. */
export const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/** Proxy variables a server behind a proxy needs to reach a Git host (copied only when set). */
const PROXY_VARS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "NO_PROXY",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
];

/** The most `-n` variants tried for one folder name before giving up. */
const MAX_SUFFIX = 1000;

/** How long one git step may run. */
const GIT_STEP_TIMEOUT_MS = 30_000;

/**
 * Git's environment for project creation, built from scratch (Pitfall 3): only PATH, a C locale, an empty scratch
 * HOME/XDG_CONFIG_HOME (no ~/.gitconfig, ~/.git-credentials, ~/.netrc), no system or global config, no terminal or
 * askpass prompt, https as the only transport, and the proxy variables when set. Nothing else from the process.
 */
export function hermeticGitEnv(scratchHome: string): NodeJS.ProcessEnv {
  const proxies = Object.fromEntries(
    PROXY_VARS.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])),
  );
  return {
    PATH: process.env.PATH ?? "",
    LANG: "C",
    LC_ALL: "C",
    HOME: scratchHome,
    XDG_CONFIG_HOME: scratchHome,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_ALLOW_PROTOCOL: "https",
    GIT_PROTOCOL_FROM_USER: "0",
    ...proxies,
  };
}

/** One git call (no shell). ENOENT = git is not installed; any other failure keeps its output for the local log. */
function runGit(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, env, timeout: GIT_STEP_TIMEOUT_MS, windowsHide: true },
      (err, _out, stderr) => {
        if (!err) return resolve();
        if ((err as NodeJS.ErrnoException).code === "ENOENT")
          return reject(new ProjectCreateError("git_missing"));
        reject(
          new Error(`git ${args.find((a) => !a.startsWith("-")) ?? ""} failed: ${String(stderr).trim()}`),
        );
      },
    );
  });
}

/** The entry at `path` without following a link, or null when nothing is there. */
async function entryAt(path: string) {
  return lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
}

/**
 * The folder under `realRoot` holding `unitId`'s projects (D-04): the one allocated before, else the first free of
 * `folderSlug(teamName)`, `-2`, … that no other team holds and that does not exist in the root yet (a folder someone
 * else put there is never adopted). Stable by unit id: a renamed team keeps its folder.
 */
export async function allocateTeamFolder(
  registry: ProjectRegistry,
  realRoot: string,
  unitId: string,
  teamName: string,
): Promise<FolderSlug> {
  const known = registry.teamFolder(unitId);
  if (known !== undefined) {
    if (!FolderSlug.safeParse(known).success) throw new ProjectCreateError("create_failed");
    return known;
  }
  const taken = new Set(registry.teamFolderNames());
  const base = folderSlug(teamName);
  for (let n = 1; n <= MAX_SUFFIX; n++) {
    const candidate = n === 1 ? base : withFolderSuffix(base, n);
    if (taken.has(candidate) || (await entryAt(join(realRoot, candidate))) !== null) continue;
    await registry.setTeamFolder(unitId, candidate);
    return candidate;
  }
  throw new ProjectCreateError("create_failed");
}

/** A created (or found again) folder as the `project.create.result` frame carries it: no absolute path. */
export interface ProjectCreateOutcome {
  /** Relative to the managed root: `<team folder>/<folder>`. */
  folder: RelativeFolder;
  /** The slug was taken and `-2`… was added. */
  suffixed: boolean;
  announcement: DeviceProjectAnnouncement;
}

/** The announcement of one registry entry, exactly as `projects.sync` carries it. */
function announcementOf(registry: ProjectRegistry, entry: LocalProject): DeviceProjectAnnouncement {
  const found = registry.toSynced().find((p) => p.localId === entry.localId);
  if (!found) throw new ProjectCreateError("create_failed");
  return found;
}

/**
 * The outcome of the folder this device already created for `creationId` (a command redelivered after a restart is
 * answered again, never run twice), or null when it created none.
 */
export function projectCreateResultFor(
  registry: ProjectRegistry,
  creationId: string,
  payload: Pick<ProjectCreatePayload, "slug"> & Partial<Pick<ProjectCreatePayload, "source">>,
): ProjectCreateOutcome | null {
  const entry = registry.findByCreationId(creationId);
  if (entry && payload.source?.kind === "folder") return chosenOutcome(registry, entry);
  if (!entry?.unitId) return null;
  const team = registry.teamFolder(entry.unitId);
  const folder = RelativeFolder.safeParse(`${team}/${basename(entry.path)}`);
  if (!folder.success) return null;
  return {
    folder: folder.data,
    suffixed: basename(entry.path) !== payload.slug,
    announcement: announcementOf(registry, entry),
  };
}

/** A chosen folder keeps its place: `folder` is only its own name as a slug, for display. */
const chosenOutcome = (registry: ProjectRegistry, entry: LocalProject): ProjectCreateOutcome => ({
  folder: folderSlug(basename(entry.path)),
  suffixed: false,
  announcement: announcementOf(registry, entry),
});

/**
 * ADR-0128: makes a project of a folder that already exists (`path`, already checked by `FolderChoices.resolve`).
 * Nothing is written in it. A folder that is already a project here is refused, never taken over. It stays unconfirmed
 * until the server says the creation made a project of it, so a creation that fails shares nothing.
 */
export async function registerChosenFolder(
  registry: ProjectRegistry,
  path: string,
  name: string,
  creationId: string,
): Promise<ProjectCreateOutcome> {
  const entry = await registry.add(path, name, { creationId, chosen: true }).catch(() => {
    throw new ProjectCreateError("folder_unavailable");
  });
  if (entry.creationId !== creationId) throw new ProjectCreateError("folder_in_use");
  return chosenOutcome(registry, entry);
}

export interface CreateProjectFolderParams {
  /** The managed root's real path, checked by the caller just before (`ensureProjectsRoot`). */
  realRoot: string;
  registry: ProjectRegistry;
  payload: ProjectCreatePayload;
  /** The server's creation id (= the command id), recorded in the registry. */
  creationId: string;
  /** Where failure details go, sanitised (never the wire). */
  log?: Logger;
  /** The most folders this device creates for one team (`projects.maxPerTeam`, D-19, default 200). */
  maxPerTeam?: number;
  /** The most bytes a copy may take (`projects.cloneMaxBytes`, default 1 GiB). */
  cloneMaxBytes?: number;
  /** When the command's deadline ends (epoch ms, measured from receipt); default: `payload.deadlineMs` from now. */
  deadlineAt?: number;
  /** A copy's resolver, watchdog and log (test-only parameters inside, never environment variables). */
  clone?: CloneDeps;
}

/** One empty repository with a README committed by the fixed identity, in `tmp`. */
async function initIntoTemp(tmp: string, name: string, scratch: string): Promise<void> {
  const env = hermeticGitEnv(scratch);
  await runGit(["init", "-q", "-b", "main", "--template=", tmp], env, scratch);
  await writeFile(join(tmp, "README.md"), `# ${name}\n`, { mode: 0o644 });
  await runGit(["-C", tmp, "add", "README.md"], env, scratch);
  await firstCommit(["-C", tmp], name, env, scratch);
}

async function firstCommit(prefix: string[], name: string, env: NodeJS.ProcessEnv, scratch: string) {
  await runGit(
    [
      ...prefix,
      "-c",
      `user.name=${COMMIT_IDENTITY.name}`,
      "-c",
      `user.email=${COMMIT_IDENTITY.email}`,
      "-c",
      "commit.gpgsign=false",
      "-c",
      `core.hooksPath=${NULL_DEVICE}`,
      "commit",
      "-q",
      "--no-verify",
      "--allow-empty",
      "-m",
      `Create ${name}`,
    ],
    env,
    scratch,
  );
}

/**
 * Creates the folder of a project under `realRoot` and registers it with its creation id: an empty repository
 * (`source.kind === "empty"`) or a copy of an allowed Git repository (`"clone"`, `cloneIntoTemp`), both built in a
 * temporary folder and renamed into place by the same contained path. Throws `ProjectCreateError` with a fixed code;
 * nothing temporary is left behind.
 */
export async function createProjectFolder(p: CreateProjectFolderParams): Promise<ProjectCreateOutcome> {
  const { realRoot, registry, payload, creationId, log } = p;
  // The device trusts the payload's grammar, never its name (Pitfall 5); a bare Windows device name (`con`) is never a
  // folder either (`folderSlug` adds `-1` to it, so only a forged payload carries one).
  if (!FolderSlug.safeParse(payload.slug).success || folderSlugBase(payload.slug) !== payload.slug)
    throw new ProjectCreateError("invalid");
  const deadlineAt = p.deadlineAt ?? Date.now() + payload.deadlineMs;
  // Pitfall 1: a command that waited past its deadline (measured from receipt) creates nothing; the API gave up on it.
  if (Date.now() >= deadlineAt) throw new ProjectCreateError("expired");
  // D-19: the folders this device created for the team, counted from the registry before anything is written.
  const maxPerTeam = p.maxPerTeam ?? PROJECTS_DEFAULTS.maxPerTeam;
  if (registry.list().filter((e) => e.unitId === payload.unitId).length >= maxPerTeam)
    throw new ProjectCreateError("team_folder_full");
  let tmp: string | null = null;
  let scratch: string | null = null;
  try {
    const { team, teamDir } = await teamDirectory(registry, realRoot, payload.unitId, payload.teamName);
    tmp = await mkdtemp(join(teamDir, `.ocw-creating-${creationId}-`));
    if (payload.source.kind === "clone") {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) throw new ProjectCreateError("expired");
      await cloneIntoTemp(
        {
          url: payload.source.url,
          allowedHosts: payload.source.allowedHosts,
          tmpDir: tmp,
          deadlineMs: remaining,
          maxBytes: p.cloneMaxBytes ?? PROJECTS_DEFAULTS.cloneMaxBytes,
        },
        { ...p.clone, ...(log ? { log } : {}) },
      );
    } else {
      scratch = await mkdtemp(join(tmpdir(), "ocw-git-home-"));
      await initIntoTemp(tmp, payload.name, scratch);
    }

    const finalSlug = await moveToTeam(tmp, teamDir, payload.slug);
    tmp = null;
    const final = join(teamDir, finalSlug);
    // Containment (principle 7, Pitfall 5): the created folder is exactly <real root>/<team>/<slug>.
    if ((await realpath(final)) !== final) throw new ProjectCreateError("create_failed");
    const entry = await registry.add(final, payload.name, { creationId, unitId: payload.unitId });
    if (entry.creationId !== creationId) throw new ProjectCreateError("create_failed");
    return {
      folder: RelativeFolder.parse(`${team}/${finalSlug}`),
      suffixed: finalSlug !== payload.slug,
      announcement: announcementOf(registry, entry),
    };
  } catch (err) {
    if (err instanceof ProjectCreateError) {
      log?.warn("project folder not created", { creationId, code: err.code });
      throw err;
    }
    log?.warn("project folder not created", {
      creationId,
      code: "create_failed",
      error: sanitizeString(err instanceof Error ? err.message : String(err), [
        realRoot,
        scratch ?? realRoot,
      ]),
    });
    throw new ProjectCreateError("create_failed");
  } finally {
    if (tmp !== null) await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    if (scratch !== null) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A temporary creation folder: `.ocw-creating-<creation uuid>-<mkdtemp suffix>`. */
const CREATING_DIR =
  /^\.ocw-creating-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[A-Za-z0-9]+$/i;

/**
 * Removes the temporary creation folders a crash left behind (Pattern 4): only `.ocw-creating-<uuid>-*` folders (never a
 * link or a file) directly under the team folders this device allocated, last changed before `startedAtMs`. A team
 * folder that is not a real folder under `realRoot` is skipped. Returns how many were removed. Never throws.
 */
export async function sweepStaleCreating(
  registry: ProjectRegistry,
  realRoot: string,
  startedAtMs: number,
): Promise<number> {
  let removed = 0;
  for (const team of new Set(registry.teamFolderNames())) {
    if (!FolderSlug.safeParse(team).success) continue;
    const teamDir = join(realRoot, team);
    try {
      const entry = await entryAt(teamDir);
      if (!entry?.isDirectory() || entry.isSymbolicLink()) continue;
      if ((await realpath(teamDir)) !== teamDir) continue;
      for (const name of await readdir(teamDir)) {
        if (!CREATING_DIR.test(name)) continue;
        const dir = join(teamDir, name);
        const st = await entryAt(dir);
        if (!st?.isDirectory() || st.isSymbolicLink() || st.mtimeMs >= startedAtMs) continue;
        await rm(dir, { recursive: true, force: true });
        removed++;
      }
    } catch {
      // A team folder that cannot be read is left as it is; the next start tries again.
    }
  }
  return removed;
}

/** Normal creates and conversions share the team's on-device allocation and confinement checks. */
export async function teamDirectory(
  registry: ProjectRegistry,
  realRoot: string,
  unitId: string,
  teamName: string,
) {
  // The root handed in must be its own real path (resolved once by the caller), or nothing is written through it.
  if ((await realpath(realRoot)) !== realRoot) throw new ProjectCreateError("create_failed");
  const team = await allocateTeamFolder(registry, realRoot, unitId, teamName);
  const teamDir = join(realRoot, team);
  await mkdir(teamDir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EEXIST") throw err;
  });
  // A team folder replaced by a link (or a file) is never written through.
  const teamEntry = await entryAt(teamDir);
  if (!teamEntry?.isDirectory() || teamEntry.isSymbolicLink()) throw new ProjectCreateError("create_failed");
  if ((await realpath(teamDir)) !== teamDir) throw new ProjectCreateError("create_failed");

  return { team, teamDir };
}

export async function moveToTeam(tmp: string, teamDir: string, slug: FolderSlug) {
  // The first free name: the slug, then `-2`, `-3`… (a folder already there, ours or not, is skipped).
  let finalSlug: string | null = null;
  for (let n = 1; n <= MAX_SUFFIX && finalSlug === null; n++) {
    const candidate = n === 1 ? slug : withFolderSuffix(slug, n);
    const target = join(teamDir, candidate);
    if ((await entryAt(target)) !== null) continue;
    try {
      await rename(tmp, target);
      finalSlug = candidate;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY") throw err;
    }
  }
  if (finalSlug === null) throw new ProjectCreateError("create_failed");
  return finalSlug;
}

/**
 * Build the index outside an untrusted scratch tree. Never adopt its .git, run a hook from it or stage
 * runtime-private uploads. The caller publishes this fresh .git only after the commit succeeds.
 */
export async function prepareScratchGit(dir: string, name: string, scratch: string) {
  const env = hermeticGitEnv(scratch);
  await runGit(["init", "-q", "-b", "main", "--template=", scratch], env, scratch);
  const prefix = [`--git-dir=${join(scratch, ".git")}`, `--work-tree=${dir}`];
  await runGit([...prefix, "add", "--all", "--", ".", ":(exclude).ocw"], env, dir);
  await firstCommit(prefix, name, env, dir);
}
