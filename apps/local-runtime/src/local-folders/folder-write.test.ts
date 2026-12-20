import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FolderWrite } from "@ocw/contracts";
import { expect, it } from "vitest";
import { callFixture } from "./call-fixture.js";
import { FolderCommands } from "./commands.js";
import { sha256 } from "./native.js";

it("publishes a reviewed create and exact edit once, retaining the receipt across a lost response", async () => {
  const t = await callFixture(["write"]);
  try {
    const { folderId, run, controls } = t;
    const path = "note.txt",
      file = join(t.root, path);
    const create: FolderWrite = { op: "write", folderId, path, text: "First", before: { kind: "absent" } };
    expect(await run(create, "write")).toMatchObject({ kind: "refused" });
    expect(await run(create, "review")).toMatchObject({ before: { kind: "absent" } });
    expect(await run(create, "write")).toEqual({ kind: "write", path, sha256: sha256("First") });
    const edit: FolderWrite = {
      ...create,
      before: { kind: "existing", sha256: sha256("First") },
      text: "Second",
    };
    expect(await run(edit, "review")).toMatchObject({ before: { kind: "existing", text: "First" } });
    controls.loseReply = true;
    const cmd = t.make(edit, "write");
    expect(await t.commands.handle(cmd)).toBe(false);
    expect(await readFile(file, "utf8")).toBe("Second");
    expect(controls.permits).toBe(2);
    await writeFile(file, "Another edit");
    controls.loseReply = false;
    await new FolderCommands(t.roots, t.cloud).synchronize();
    expect(t.history.at(-1)).toEqual({ kind: "write", path, sha256: sha256("Second") });
    expect(await readFile(file, "utf8")).toBe("Another edit");
    expect(controls.permits).toBe(2);
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});
it("fails on stale prior bytes, an expired or denied permit and a missing parent", async () => {
  const t = await callFixture(["write"]);
  try {
    const { folderId, run, controls } = t;
    const path = "note.txt",
      file = join(t.root, path);
    await writeFile(file, "First");
    const edit: FolderWrite = {
      op: "write",
      folderId,
      path,
      before: { kind: "existing", sha256: sha256("First") },
      text: "Changed",
    };
    await run(edit, "review");
    controls.delay = true;
    expect(await run(edit, "write")).toMatchObject({ kind: "refused" });
    controls.delay = false;
    controls.permit = false;
    expect(await run(edit, "write")).toMatchObject({ kind: "refused" });
    expect(await readFile(file, "utf8")).toBe("First");
    await writeFile(file, "Outside change");
    controls.permit = true;
    expect(await run(edit, "write")).toMatchObject({ kind: "refused" });
    expect(await readFile(file, "utf8")).toBe("Outside change");
    expect(await run({ ...edit, path: "missing/thing", before: { kind: "absent" } }, "review")).toMatchObject(
      { kind: "refused" },
    );
    await expect(stat(join(t.root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});
it("refuses a changed proposal and never publishes after losing the live connection while staged", async () => {
  const t = await callFixture(["write"]);
  try {
    const path = "note.txt",
      file = join(t.root, path);
    const create: FolderWrite = {
      op: "write",
      folderId: t.folderId,
      path,
      text: "Original",
      before: { kind: "absent" },
    };
    await t.run(create, "review");
    expect(await t.run({ ...create, text: "Changed" }, "write")).toMatchObject({ kind: "refused" });
    expect(t.controls.permits).toBe(0);
    t.controls.disconnectAtPermit = true;
    expect(await t.run(create, "write")).toBeUndefined();
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    t.controls.connected = true;
    await new FolderCommands(t.roots, t.cloud).synchronize();
    expect(t.history.at(-1)).toMatchObject({ kind: "refused" });
    await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    expect(t.controls.permits).toBe(1);
  } finally {
    await rm(t.base, { recursive: true, force: true });
  }
});
