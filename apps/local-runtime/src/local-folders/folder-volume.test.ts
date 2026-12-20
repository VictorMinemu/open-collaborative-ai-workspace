import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { probeFolderVolume } from "./native.js";
import { nativeFixture } from "./native-fixture.js";

it("probes sacrificial names and publishes exclusively even when another creator wins", async () => {
  const { root, fs, helper } = await nativeFixture();
  const slot = randomUUID();
  await fs.stage(slot, Buffer.from("café"), 0o600);
  await fs.publish("notes.txt", slot);
  expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("café");
  await fs.stage(slot, Buffer.from("other"), 0o600);
  await writeFile(join(root, "new.txt"), "concurrent");
  await expect(fs.publish("new.txt", slot)).rejects.toThrow("conflict");
  expect(await readFile(join(root, "new.txt"), "utf8")).toBe("concurrent");
  await expect(probeFolderVolume(helper, root, root)).rejects.toThrow();
  await expect(fs.read("../new.txt")).rejects.toThrow();
});
