import { lstat, mkdir, mkdtemp, realpath, rename, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import {
  folderSlug,
  SCRATCH_LIMITS,
  ScratchConvertPayload,
  ScratchCreatePayload,
  ScratchDeletePayload,
  scratchLocalId,
} from "@ocw/contracts";
import type { ProjectRegistry } from "./config.js";
import {
  moveToTeam,
  ProjectCreateError,
  prepareScratchGit,
  projectCreateResultFor,
  teamDirectory,
} from "./project-create.js";
import { PROJECTS_DEFAULTS } from "./projects-root.js";

const reject = (): never => {
  throw new ProjectCreateError("create_failed");
};
const entry = async (path: string) =>
  lstat(path, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });

async function parent(root: string, create: boolean) {
  if ((await realpath(root)) !== root) reject();
  const dir = join(root, ".ocw-scratch");
  if (create)
    await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "EEXIST") throw err;
    });
  if (!(await entry(dir))?.isDirectory() || (await realpath(dir)) !== dir) reject();
  return dir;
}

/** Never trust a stored path alone. Pin both the hierarchy and the original directory's identity on each use. The disk
 * is its parent's, where it was made: the saved device number lasts only until the disk is mounted again (ADR-0199). */
export async function scratchDirectory(registry: ProjectRegistry, root: string, id: string) {
  const saved = registry.get(scratchLocalId(id));
  const dir = await parent(root, false);
  const path = join(dir, id);
  const stat = await entry(path);
  if (
    !saved?.scratch ||
    saved.scratch.id !== id ||
    saved.path !== path ||
    !stat?.isDirectory() ||
    stat.dev !== (await entry(dir))?.dev ||
    String(stat.ino) !== saved.scratch.inode ||
    (await realpath(path)) !== path
  )
    reject();
  return path;
}

export async function createScratch(registry: ProjectRegistry, root: string, data: ScratchCreatePayload) {
  const { scratchId: id } = ScratchCreatePayload.parse(data);
  const localId = scratchLocalId(id);
  if (registry.get(localId)) {
    await scratchDirectory(registry, root, id);
    return;
  }
  if (registry.list().filter((p) => p.scratch).length >= SCRATCH_LIMITS.perDevice)
    throw new ProjectCreateError("team_folder_full");
  const path = join(await parent(root, true), id);
  // Never adopt an existing path, even when empty.
  await mkdir(path, { mode: 0o700 });
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || (await realpath(path)) !== path) reject();
  try {
    await registry.saveScratch(localId, {
      localId,
      path,
      name: "Temporary folder",
      gitRemote: null,
      defaultBranch: null,
      git: false,
      addedAt: new Date().toISOString(),
      scratch: { id, device: String(stat.dev), inode: String(stat.ino) },
    });
  } catch (err) {
    await rmdir(path).catch(() => {});
    throw err;
  }
}

export async function deleteScratch(registry: ProjectRegistry, root: string, data: ScratchDeletePayload) {
  const { scratchId: id } = ScratchDeletePayload.parse(data),
    localId = scratchLocalId(id);
  if (!registry.get(localId)?.scratch) return; // deleted or already converted, including a delayed redelivery
  const path = join(await parent(root, false), id);
  if (await entry(path)) {
    await scratchDirectory(registry, root, id);
    await rm(path, { recursive: true });
  }
  await registry.saveScratch(localId, null);
}

/** Use the same allocator and first-commit identity as project.create. A failure leaves the registered original. */
export async function convertScratch(
  registry: ProjectRegistry,
  root: string,
  creationId: string,
  data: ScratchConvertPayload,
  maxPerTeam: number = PROJECTS_DEFAULTS.maxPerTeam,
) {
  const payload = ScratchConvertPayload.parse(data),
    { scratchId: id, teamFolder, git, name, slug } = payload;
  if (id !== payload.projectId || folderSlug(name) !== slug) throw new ProjectCreateError("invalid");
  const localId = scratchLocalId(id);
  const previous = projectCreateResultFor(registry, creationId, payload);
  if (previous) {
    if (previous.announcement.localId !== localId) throw new ProjectCreateError("invalid");
    return previous;
  }
  const from = await scratchDirectory(registry, root, id);
  const project = registry.get(localId);
  if (!project?.scratch || (await entry(join(from, ".git")))) return reject();
  if (registry.list().filter((p) => p.unitId === teamFolder.unitId).length >= maxPerTeam)
    throw new ProjectCreateError("team_folder_full");
  const { teamDir } = await teamDirectory(registry, root, teamFolder.unitId, teamFolder.name);
  const scratch = git ? await mkdtemp(join(teamDir, ".ocw-git-")) : null;
  let moved: string | null = null;
  let initialized = false;
  try {
    if (scratch) await prepareScratchGit(from, name, scratch);
    await scratchDirectory(registry, root, id);
    if ((await realpath(teamDir)) !== teamDir || (await entry(join(from, ".git")))) reject();
    moved = join(teamDir, await moveToTeam(from, teamDir, slug));
    if ((await realpath(moved)) !== moved) reject();
    if (scratch) {
      await rename(join(scratch, ".git"), join(moved, ".git"));
      initialized = true;
    }
    await registry.saveScratch(localId, {
      localId,
      path: moved,
      name,
      git,
      defaultBranch: git ? "main" : null,
      gitRemote: null,
      addedAt: project.addedAt,
      creationId,
      unitId: teamFolder.unitId,
    });
  } catch (error) {
    if (moved && (await realpath(moved)) === moved && !(await entry(from))) {
      if (initialized && scratch) await rename(join(moved, ".git"), join(scratch, ".git"));
      await rename(moved, from);
    }
    throw error;
  } finally {
    if (scratch && (await realpath(teamDir)) === teamDir)
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
  return projectCreateResultFor(registry, creationId, payload) ?? reject();
}
