import { randomUUID } from "node:crypto";
import { open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { probeFolderVolume } from "./native.js";
import { nativeFixture } from "./native-fixture.js";

it("preserves the displaced editor inode, including a late save after publication and restart", async () => {
  const { root, fs, vault, helper } = await nativeFixture();
  const file = join(root, "notes"),
    slot = randomUUID();
  await writeFile(file, "base");
  const editor = await open(file, "r+");
  try {
    const before = await fs.read("notes");
    await fs.stage(slot, Buffer.from("proposal"), before.mode);
    await fs.reserve("notes", slot, before.identity);
    expect((await fs.recovery(slot)).identity).toBe(before.identity);
    await fs.publish("notes", slot);
    await editor.write("late", 0, "utf8");
    await editor.sync();
    const after = await probeFolderVolume(helper, root, vault);
    expect((await after.recovery(slot)).bytes.toString()).toBe("late");
    expect(await readFile(file, "utf8")).toBe("proposal");
  } finally {
    await editor.close();
  }
});
it("refuses a renamed incumbent, then keeps both saves when restoration loses a race", async () => {
  const { root, fs } = await nativeFixture();
  const file = join(root, "notes"),
    slot = randomUUID();
  await writeFile(file, "base");
  const before = await fs.read("notes");
  await rename(file, join(root, "moved"));
  await writeFile(file, "new");
  await expect(fs.reserve("notes", slot, before.identity)).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe("new");
  await fs.reserve("notes", slot, (await fs.read("notes")).identity);
  await writeFile(file, "third");
  await expect(fs.restore("notes", slot)).rejects.toThrow("conflict");
  expect(await readFile(file, "utf8")).toBe("third");
  expect((await fs.recovery(slot)).bytes.toString()).toBe("new");
});
