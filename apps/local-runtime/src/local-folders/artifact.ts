import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FolderArtifact } from "@ocw/contracts";
import { decodeFolderArtifacts } from "@ocw/contracts/folder-artifact";
import {
  FolderFault,
  type FolderHelper,
  folderHelperName,
  helperPrivate,
  loadFolderHelper,
  probeFolderVolume,
  registerWindowsPrivacy,
} from "./native.js";

declare const __OCW_FOLDER_HELPERS__: FolderArtifact[];
export function readFolderArtifact(bundle: Buffer, expected: unknown) {
  return (
    decodeFolderArtifacts(bundle, expected).find(
      ({ metadata: m }) => m.arch === process.arch && m.platform === process.platform,
    ) ?? null
  );
}
export async function installFolderArtifact(
  directory: string,
  bundle: Buffer,
  expected: unknown,
  reuse = false,
) {
  const target = readFolderArtifact(bundle, expected);
  if (!target) return;
  if (!reuse) await writeFile(join(directory, folderHelperName()), target.bytes, { flag: "wx", mode: 0o555 });
  if (!(await loadFolderHelper(directory, target.metadata))) throw new FolderFault("unsupported");
}
/** ADR-0107: a Windows helper must prove its primitives once per daemon on
 * a private, disposable pair (exclusive rename probe, lock, list) before the
 * capability is announced. On failure the device behaves as before: no folder
 * capability and the ordinary project catalog without the helper lock. */
export async function qualifyFolderHelper(
  helper: FolderHelper,
  parent: string = tmpdir(),
  platform: NodeJS.Platform = process.platform,
) {
  const base = await realpath(await mkdtemp(join(parent, "ocw-folders-")));
  try {
    const root = join(base, "root"),
      vault = join(base, "vault");
    await mkdir(root, { mode: 0o700 });
    await mkdir(vault, { mode: 0o700 });
    const volume = await probeFolderVolume(helper, root, vault);
    const lock = await volume.lock();
    try {
      lock.assertHeld();
      await volume.list("", 1);
      // The native privacy decision that replaces POSIX mode bits must work too.
      if (platform === "win32" && !(await helperPrivate(helper, vault))) return false;
    } finally {
      await lock.release();
    }
    return true;
  } catch {
    return false;
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {});
  }
}
let qualified: Promise<boolean> | undefined;
export async function bundledFolderHelper() {
  if (typeof __OCW_FOLDER_HELPERS__ === "undefined") return null;
  const target = __OCW_FOLDER_HELPERS__.find(
    (x) => x.arch === process.arch && x.platform === process.platform,
  );
  const helper = target ? await loadFolderHelper(import.meta.dirname, target) : null;
  if (!helper || process.platform !== "win32") return helper;
  qualified ??= qualifyFolderHelper(helper).then((ok) => {
    if (ok) registerWindowsPrivacy((path) => helperPrivate(helper, path));
    return ok;
  });
  return (await qualified) ? helper : null;
}
