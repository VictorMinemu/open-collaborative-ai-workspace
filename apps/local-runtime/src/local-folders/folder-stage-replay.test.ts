import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ProjectRegistry } from "../config.js";
import { FolderStages } from "./stage.js";
import { stageFixture } from "./stage-fixture.js";

it("replays the same durable staging proof after losing a response and keeps it outside project sync", async () => {
  const f = await stageFixture();
  const proof = await f.stages.materialize(f.grant);
  const first = await f.stages.verifiedTree(f.grant.generation);
  const restart = new FolderStages(f.vault, f.helper, f.grant.generation);
  expect(await restart.materialize(f.grant)).toEqual(proof);
  expect(await restart.verifiedTree(f.grant.generation)).toBe(first);
  await expect(restart.materialize({ ...f.grant, stageId: randomUUID() })).rejects.toThrow();
  const projects = new ProjectRegistry(f.vault);
  await projects.load();
  expect(projects.list()).toEqual([]);
  await writeFile(join(first, "readme.md"), "changed after staging");
  await expect(restart.materialize(f.grant)).rejects.toThrow();
  expect(await readFile(join(first, "readme.md"), "utf8")).toBe("changed after staging");
});
it("persists Stop-before-Stage and never publishes an interrupted or disputed tree", async () => {
  for (const when of ["before", "during", "after"]) {
    const f = await stageFixture();
    const g = f.grant.generation;
    if (when === "before") await f.stages.fenceFirst(g);
    if (when === "during") {
      await expect(
        f.stages.materialize(f.grant, async () => {
          await f.stages.fenceFirst(g);
        }),
      ).rejects.toThrow();
      expect((await f.stages.examine(g))?.status).toBe("quarantined");
    }
    if (when === "after") {
      await f.stages.materialize(f.grant);
      await f.stages.fenceFirst(g);
    }
    const restart = new FolderStages(f.vault, f.helper, g);
    await expect(restart.materialize(f.grant)).rejects.toThrow();
    await expect(restart.verifiedTree(g)).rejects.toThrow();
  }
});
it("never admits a generation on another device or lets an old Stage displace a higher fence", async () => {
  const f = await stageFixture();
  const g = f.grant.generation;
  await expect(
    f.stages.materialize({ ...f.grant, generation: { ...g, serviceDeviceId: randomUUID() } }),
  ).rejects.toThrow();
  await f.stages.fenceFirst({ ...g, preparationId: randomUUID(), generation: g.generation + 1 });
  await expect(f.stages.materialize(f.grant)).rejects.toThrow();
});
