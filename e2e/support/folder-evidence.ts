import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { folderCaptureName } from "./local-folders";

/** A review run may only add new images beside its own generated environment.
 * lstat includes dangling links that would look like free names to existsSync. */
export function privateFolderEvidence(env: string, directory: string, stem: string, width: number) {
  const user = process.getuid?.();
  if (user === undefined || !isAbsolute(env) || !isAbsolute(directory))
    throw Error("Private review directory required");
  const root = dirname(realpathSync(env));
  const e = lstatSync(env),
    r = lstatSync(root),
    d = lstatSync(directory);
  if (
    !e.isFile() ||
    !r.isDirectory() ||
    !d.isDirectory() ||
    [e, r, d].some((s) => s.uid !== user || (s.mode & 0o077) !== 0) ||
    dirname(realpathSync(directory)) !== root
  )
    throw Error("Keep folder captures inside this private fixture");
  return [false, true].map((dark) => {
    const path = join(directory, folderCaptureName(stem, width, dark));
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) throw Error("Use a fresh review directory");
    return path;
  });
}
