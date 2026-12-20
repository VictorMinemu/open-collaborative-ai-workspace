import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FOLDER_LIMITS as L } from "@ocw/contracts";
import { expect, it } from "vitest";
import { captureFolderBaseline, openBaseline, sealBaseline } from "./capture.js";
import { decodeFolderImage, encodeFolderImage } from "./manifest.js";
import { sha256 } from "./native.js";
import { nativeFixture } from "./native-fixture.js";

it("round trips a deterministic, complete eligible archive with private exclusions and a durable local baseline", async () => {
  const { root, vault, fs } = await nativeFixture();
  await mkdir(join(root, "docs"));
  await writeFile(join(root, "docs", "notes.md"), "Morning note\n", { mode: 0o600 });
  await writeFile(join(root, "app.ts"), "const answer = 42;\n", { mode: 0o700 });
  await writeFile(join(root, ".env"), "not included");
  await writeFile(join(root, "sketch.bin"), Buffer.from([0, 1, 255]));
  await writeFile(join(root, "unsafe.txt"), "Bearer syntheticTestStringTooLong");
  const baseline = await captureFolderBaseline(fs, { kind: "archive" });
  const again = await captureFolderBaseline(fs, { kind: "archive" });
  expect(baseline.image.equals(again.image)).toBe(true);
  expect(baseline.exclusions).toEqual({ protected: 1, binary: 1, unsafe: 1 });
  expect(baseline.manifest.files.map((f) => f.path)).toEqual(["app.ts", "docs/notes.md"]);
  expect(baseline.manifest.files[0]?.mode).toBe(0o700);
  expect(baseline.sha256).toBe(sha256(baseline.image));
  for (const marker of [root, ".env", "sketch.bin", "unsafe.txt", "Bearer", "not included"])
    expect(baseline.image.includes(marker)).toBe(false);
  expect((await decodeFolderImage(baseline.image)).files[1]?.bytes.toString()).toBe("Morning note\n");
  const id = randomUUID();
  await sealBaseline(vault, id, baseline);
  await sealBaseline(vault, id, baseline);
  expect((await openBaseline(vault, id)).sha256).toBe(baseline.sha256);
  const damaged = Buffer.from(baseline.image);
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 128;
  await expect(decodeFolderImage(damaged)).rejects.toThrow();
  await expect(captureFolderBaseline(fs, { kind: "archive" }, { result: true })).rejects.toThrow();
});
it("rejects additions, removals, edits, chmod, same-byte replacements and changed exclusions between scans", async () => {
  const { root, fs } = await nativeFixture();
  const file = join(root, "one.md"),
    other = join(root, "two.md");
  await writeFile(file, "one", { mode: 0o600 });
  for (const mutate of [
    () => writeFile(other, "two"),
    () => unlink(other),
    () => writeFile(file, "changed"),
    () => chmod(file, 0o700),
    async () => {
      await rename(file, other);
      await writeFile(file, "changed", { mode: 0o700 });
      await unlink(other);
    },
    () => writeFile(join(root, ".env"), "secret"),
  ]) {
    await expect(captureFolderBaseline(fs, { kind: "archive" }, { between: mutate })).rejects.toThrow(
      "conflict",
    );
  }
});
it("enforces exact file and aggregate bounds, including canonical metadata, in both directions", async () => {
  const { root, fs } = await nativeFixture();
  const edge = Buffer.from("safe words.\n".repeat(Math.ceil(L.file / 12))).subarray(0, L.file);
  await writeFile(join(root, "large.txt"), edge, { mode: 0o600 });
  const shot = await captureFolderBaseline(fs, { kind: "archive" });
  expect(shot.manifest.files[0]?.bytes).toBe(L.file);
  await writeFile(join(root, "large.txt"), Buffer.concat([edge, Buffer.from(".")]));
  await expect(captureFolderBaseline(fs, { kind: "archive" })).rejects.toThrow();
  const files = Array.from({ length: 24 }, (_, i) => ({
    path: `entry-${100 + i}`,
    mode: 0o600,
    bytes: edge,
  }));
  await expect(encodeFolderImage(files)).rejects.toThrow();
  await expect(decodeFolderImage(Buffer.alloc(L.archive + 1))).rejects.toThrow();
  await expect(
    encodeFolderImage(
      Array.from({ length: L.nodes + 1 }, (_, i) => ({
        path: "node" + i,
        mode: 0o644,
        bytes: Buffer.alloc(0),
      })),
    ),
  ).rejects.toThrow();
});
it("rejects links and hard links, including outside names offered as protected exclusions", async () => {
  const { root, base, fs } = await nativeFixture();
  const file = join(base, "outside");
  await writeFile(file, "outside");
  await symlink(file, join(root, ".env"));
  await expect(captureFolderBaseline(fs, { kind: "archive" })).rejects.toThrow();
  await unlink(join(root, ".env"));
  await link(file, join(root, "linked.txt"));
  await expect(captureFolderBaseline(fs, { kind: "archive" })).rejects.toThrow();
});
it("round trips an explicit empty result and refuses invalid paths, malformed text and unsafe modes", async () => {
  const empty = await encodeFolderImage([]);
  expect((await decodeFolderImage(empty.image)).files).toEqual([]);
  const entry = { path: "safe.md", bytes: Buffer.from("safe"), mode: 0o600 };
  for (const change of [
    { path: "../escape" },
    { path: ".env" },
    { bytes: Buffer.from([0xff]) },
    { mode: 0o777 },
  ]) {
    await expect(encodeFolderImage([{ ...entry, ...change }])).rejects.toThrow();
  }
});
