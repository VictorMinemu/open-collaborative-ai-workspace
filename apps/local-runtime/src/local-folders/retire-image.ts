import { constants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { FolderSha256 } from "@ocw/contracts";
import { z } from "zod";
import { readPrivateImage } from "./capture.js";
import { FolderFault, sha256 } from "./native.js";
import { ordered, privateDirectory } from "./state.js";

export const ImageIdentity = z.strictObject({
  name: z
    .string()
    .regex(
      /^(?:(?:snapshot|result|baseline)-[a-f0-9-]{36}\.image|(?:baseline|export|release)-[a-f0-9-]{36}\.json)$/,
    ),
  identity: z.string().regex(/^[0-9]+\.[0-9]+$/),
  sha256: FolderSha256,
});
type ImageIdentity = z.infer<typeof ImageIdentity>;
async function checked(dir: string, name: string) {
  const path = join(await privateDirectory(dir), name);
  const s = await lstat(path, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || s.uid !== BigInt(process.getuid?.() ?? -1) || (s.mode & 0o077n) !== 0n)
    throw new FolderFault("stale");
  return [s.dev, s.ino].join(".");
}

async function readMetadata(dir: string, name: string) {
  const file = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (
      !before.isFile() ||
      before.size > 8 * 1024 * 1024 ||
      before.nlink !== 1 ||
      before.mode & 0o077 ||
      before.uid !== process.getuid?.()
    )
      throw new FolderFault("stale");
    const bytes = Buffer.alloc(before.size);
    for (let pos = 0; pos < bytes.length; ) {
      const r = await file.read(bytes, pos, bytes.length - pos, pos);
      if (!r.bytesRead) throw new FolderFault("io");
      pos += r.bytesRead;
    }
    const after = await file.stat();
    if (after.size !== before.size || after.ctimeMs !== before.ctimeMs) throw new FolderFault("stale");
    return bytes;
  } finally {
    await file.close();
  }
}
/** Pin only daemon-owned generation images, never a working file, backup
 * or a user-supplied name. A missing image is allowed on replay. */
export async function pinImage(dir: string, name: string) {
  ImageIdentity.shape.name.parse(name);
  let identity: string;
  try {
    identity = await checked(dir, name);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const bytes = name.endsWith(".json") ? await readMetadata(dir, name) : await readPrivateImage(dir, name);
  if ((await checked(dir, name)) !== identity) throw new FolderFault("stale");
  return { bytes, pin: ImageIdentity.parse({ identity, name, sha256: sha256(bytes) }) };
}
export function retireImage(dir: string, pin: ImageIdentity) {
  return ordered(join(dir, "capacity"), async () => {
    const current = await pinImage(dir, pin.name);
    if (!current) return;
    if (current.pin.identity !== pin.identity || current.pin.sha256 !== pin.sha256)
      throw new FolderFault("stale");
    await unlink(join(dir, pin.name));
    const fd = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await fd.sync();
    } finally {
      await fd.close();
    }
  });
}
