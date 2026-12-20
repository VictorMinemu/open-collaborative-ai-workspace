import { randomUUID } from "node:crypto";
import { readdir, readFile, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type FolderPreparation, FOLDER_LIMITS as L } from "@ocw/contracts";
import { expect, it } from "vitest";
import { savePrivateImage } from "./capture.js";
import { encodeFolderImage } from "./manifest.js";
import { sha256 } from "./native.js";
import { nativeFixture } from "./native-fixture.js";
import { FolderStages, stageFolderGeneration } from "./stage.js";
import { stageFixture } from "./stage-fixture.js";

it.each([true, false])(
  "publishes a complete synthetic private tree after re-reading every entry (Git %s)",
  async (git) => {
    const f = await stageFixture(git);
    const receipt = await f.stages.materialize(f.grant);
    expect(receipt).toMatchObject({
      kind: "staged",
      stageId: f.grant.stageId,
      generation: f.grant.generation,
      sha256: f.image.sha256,
      baseline: f.image.baseline,
    });
    expect(JSON.stringify(receipt)).not.toContain("notes.md");
    const root = await f.stages.verifiedTree(f.grant.generation);
    expect(await readdir(root)).toEqual(["docs", "readme.md"]);
    expect(await readFile(join(root, "docs/notes.md"), "utf8")).toBe("Saved note.");
    expect(await readdir(f.root)).toEqual([]);
    expect(await f.stages.localProject(f.grant.generation)).toBe(
      "folder:" + f.grant.generation.preparationId,
    );
  },
);
it("rejects a wrong digest, damaged header, metadata drift, hidden directives and conflicting normalized names", async () => {
  const f = await stageFixture(false, false);
  const bad = Buffer.from(f.image.image);
  bad[8] = bad[8]! ^ 1;
  await savePrivateImage(f.stages.incoming, f.stages.filename(f.grant.generation), bad);
  for (const grant of [
    f.grant,
    { ...f.grant, sha256: sha256(bad) },
    { ...f.grant, baseline: sha256("unrelated") },
  ])
    await expect(f.stages.materialize(grant)).rejects.toThrow();
  await expect(f.stages.verifiedTree(f.grant.generation)).rejects.toThrow();
  for (const name of ["README.md", "readme.md:extra", ".git/config", ".mcp.json", "AGENTS.md", "docs/../x"]) {
    await expect(
      encodeFolderImage([...f.image.files, { path: name, mode: 0o644, bytes: Buffer.from("ignored") }]),
    ).rejects.toThrow();
  }
});
it("reserves storage before materialization and never consumes an untrusted file or follows a redirected root", async () => {
  const f = await stageFixture(false);
  const quota = join(f.stages.incoming, "filled");
  await writeFile(quota, "");
  await truncate(quota, L.capacity);
  await expect(f.stages.materialize(f.grant)).rejects.toThrow("limit");
  await expect(f.stages.verifiedTree(f.grant.generation)).rejects.toThrow();
  const other = await nativeFixture();
  const outside = join(other.base, "other.image");
  await writeFile(outside, f.image.image);
  const registry = new FolderStages(other.vault, other.helper, f.grant.generation);
  await registry.initialize();
  await symlink(outside, join(registry.incoming, registry.filename(f.grant.generation)));
  await expect(registry.materialize(f.grant)).rejects.toThrow();
  expect(await readFile(outside)).toEqual(f.image.image);
});
it("rejects a platform without a qualified service before fetching any payload or creating a project", async () => {
  const f = await stageFixture(false, false);
  let calls = 0;
  const relay = {
    serverUrl: "https://example.test",
    jwt: async () => "unused",
    current: () => true,
    linkId: randomUUID(),
    request: async () => {
      calls++;
      throw Error();
    },
  };
  const g: FolderPreparation = { ...f.grant.generation, preparationId: randomUUID() };
  await expect(
    stageFolderGeneration(f.stages, relay, { action: "stage", generation: g, operationId: randomUUID() }),
  ).rejects.toThrow("unsupported");
  expect(calls).toBe(0);
});
