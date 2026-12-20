import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { z } from "zod";
import { FolderFault, ownerOnly, samePhysical, syncDirectory } from "./native.js";

export async function privateDirectory(path: string) {
  const dir = resolve(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (
    !st.isDirectory() ||
    st.isSymbolicLink() ||
    !(await ownerOnly(dir, st)) ||
    !samePhysical(await realpath(dir), dir)
  )
    throw new FolderFault("unsupported");
  return dir;
}

/** Only daemon-created, private files. Never use this for a user-selected destination. */
export async function saveState(dir: string, name: string, value: unknown) {
  const root = await privateDirectory(dir);
  if (!/^[a-z0-9.-]+$/.test(name) || name.startsWith(".")) throw new FolderFault("invalid");
  const tmp = join(root, randomUUID() + ".pending");
  const out = await open(tmp, "wx", 0o600);
  try {
    await out.writeFile(JSON.stringify(value));
    await out.sync();
  } finally {
    await out.close();
  }
  await rename(tmp, join(root, name));
  await syncDirectory(root);
}

export async function loadState<T>(dir: string, name: string, shape: z.ZodType<T>): Promise<T | null> {
  if (!/^[a-z0-9.-]+$/.test(name) || name.startsWith(".")) throw new FolderFault("invalid");
  try {
    const path = join(await privateDirectory(dir), name);
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const st = await file.stat();
      if (!st.isFile() || st.nlink !== 1 || !(await ownerOnly(path, st)) || st.size > 8 * 1024 * 1024)
        throw new FolderFault("io");
      return shape.parse(JSON.parse(await file.readFile("utf8")));
    } finally {
      await file.close();
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new FolderFault("io");
  }
}

// The runtime holds the workspace singleton. Avoid interleaving asynchronous transitions inside it.
const tails = new Map<string, Promise<void>>();
export async function ordered<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (tails.get(key) ?? Promise.resolve()).then(work);
  const tail = next.then(
    () => {},
    () => {},
  );
  tails.set(key, tail);
  try {
    return await next;
  } finally {
    if (tails.get(key) === tail) tails.delete(key);
  }
}
