import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

// These private receipts never follow links, and never overwrite an earlier observation.
function privateOwner(stat) {
  return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}
export function directory(root, name) {
  const dir = join(root, name);
  assert.equal(realpathSync(dir), dir);
  const stat = lstatSync(dir);
  assert.ok(stat.isDirectory() && privateOwner(stat));
  return dir;
}
export function protectedFile(path, max = 65536) {
  assert.equal(realpathSync(path), path);
  const entry = lstatSync(path);
  assert.ok(
    entry.isFile() && entry.nlink === 1 && entry.size > 0 && entry.size <= max && privateOwner(entry),
  );
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    assert.ok(
      entry.ino === stat.ino &&
        entry.dev === stat.dev &&
        stat.size === entry.size &&
        stat.nlink === 1 &&
        privateOwner(stat),
    );
    const bytes = readFileSync(fd);
    assert.equal(bytes.length, entry.size);
    return bytes;
  } finally {
    closeSync(fd);
  }
}
export const read = (path) => JSON.parse(protectedFile(path).toString("utf8"));
export const save = (path, record) =>
  writeFileSync(path, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
export async function fingerprint(path) {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 512 * 1024 * 1024);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}
