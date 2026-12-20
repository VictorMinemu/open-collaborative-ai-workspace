import { randomUUID } from "node:crypto";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sha256 } from "./native.js";
import { nativeFixture } from "./native-fixture.js";
import { reconcileFolderChange, saveRecoveryCopy } from "./recovery.js";
import { commitFolderChange } from "./writer.js";

it.each(["staged", "reserved", "published", "receipted"])(
  "recovers a crash at %s twice and retains a displaced editor save",
  async (point) => {
    const { root, vault, fs } = await nativeFixture();
    const file = join(root, "note");
    await writeFile(file, "old", { mode: 0o600 });
    const editor = await open(file, "r+");
    const op = {
      id: randomUUID(),
      path: "note",
      before: { kind: "existing" as const, sha256: sha256("old") },
      text: "new",
    };
    try {
      await expect(
        commitFolderChange(fs, vault, op, async () => true, {
          boundary: async (s) => {
            if (s === point) throw new Error("crash");
          },
        }),
      ).rejects.toThrow("crash");
      const done = point === "published" || point === "receipted";
      for (let i = 0; i < 2; i++)
        expect(await reconcileFolderChange(fs, vault, op.id)).toBe(done ? "applied" : "conflict");
      expect(await readFile(file, "utf8")).toBe(done ? "new" : "old");
      if (done) {
        await editor.write("late", 0, "utf8");
        await editor.sync();
        await writeFile(file, "even newer");
        expect(await commitFolderChange(fs, vault, op, async () => false)).toBe("applied");
        expect(await readFile(file, "utf8")).toBe("even newer");
        await saveRecoveryCopy(fs, vault, op.id, "copy", sha256("late"), async () => true);
        expect(await readFile(join(root, "copy"), "utf8")).toBe("late");
      }
    } finally {
      await editor.close();
    }
  },
);
