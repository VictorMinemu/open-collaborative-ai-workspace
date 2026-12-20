import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sha256 } from "./native.js";
import { nativeFixture } from "./native-fixture.js";
import { commitFolderChange } from "./writer.js";

it("serializes other processes and requires the exact original, live permit and safe destination", async () => {
  const { vault, root, fs } = await nativeFixture();
  const file = join(root, "note");
  const op = { id: randomUUID(), path: "note", before: { kind: "absent" as const }, text: "one" };
  const lock = await fs.lock();
  try {
    await expect(fs.lock()).rejects.toThrow("busy");
  } finally {
    await lock.release();
  }
  expect(await commitFolderChange(fs, vault, op, async () => true)).toBe("applied");
  expect(await commitFolderChange(fs, vault, { ...op, id: randomUUID() }, async () => true)).toBe("conflict");
  const edit = {
    ...op,
    id: randomUUID(),
    before: { kind: "existing" as const, sha256: sha256("one") },
    text: "two",
  };
  await expect(commitFolderChange(fs, vault, edit, async () => false)).rejects.toThrow("denied");
  expect(await readFile(file, "utf8")).toBe("one");
  const change = { ...edit, id: randomUUID() };
  expect(await commitFolderChange(fs, vault, change, async () => true)).toBe("applied");
  expect(await readFile(file, "utf8")).toBe("two");
  expect(await commitFolderChange(fs, vault, { ...edit, id: randomUUID() }, async () => true)).toBe(
    "conflict",
  );
  await expect(commitFolderChange(fs, vault, { ...change, text: "other" }, async () => true)).rejects.toThrow(
    "stale",
  );
});
it("retains an independent save while the approved name is vacant", async () => {
  const { vault, root, fs } = await nativeFixture();
  const file = join(root, "note");
  await writeFile(file, "before", { mode: 0o600 });
  const op = {
    id: randomUUID(),
    path: "note",
    before: { kind: "existing" as const, sha256: sha256("before") },
    text: "after",
  };
  expect(
    await commitFolderChange(fs, vault, op, async () => true, {
      boundary: async (s) => {
        if (s === "reserved") await writeFile(file, "competing", { flag: "wx" });
      },
    }),
  ).toBe("conflict");
  expect(await readFile(file, "utf8")).toBe("competing");
  expect((await fs.recovery(op.id)).bytes.toString()).toBe("before");
});
