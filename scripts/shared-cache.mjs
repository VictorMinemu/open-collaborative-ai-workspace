// Where `pnpm verify` and `pnpm guard` keep what already passed: one folder for every worktree of this repository
// (`<git common dir>/ocw-cache/<name>`), so a new worktree starts with the passes of the others. Entries are keyed by
// content, never by path or branch. Outside Git, or where that folder cannot be written, `<root>/.cache/<name>`.
import { accessSync, constants, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** The `.git` folder all worktrees share, read from disk (a Git hook's GIT_DIR never redirects it), or null. */
export function gitCommonDir(root) {
  try {
    const dotGit = join(root, ".git");
    if (statSync(dotGit).isDirectory()) return dotGit;
    const gitDir = resolve(root, readFileSync(dotGit, "utf8").match(/^gitdir: (.+)$/m)[1]);
    return resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim());
  } catch {
    return null;
  }
}

export function sharedCacheDir(root, name) {
  const common = gitCommonDir(root);
  if (common) {
    const dir = join(common, "ocw-cache", name);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      accessSync(dir, constants.W_OK);
      return dir;
    } catch {
      // Read-only for this process (a sandboxed agent): keep a cache of its own.
    }
  }
  return join(root, ".cache", name);
}
