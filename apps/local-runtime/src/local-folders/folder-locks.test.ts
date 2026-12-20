import { randomUUID } from "node:crypto";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ProjectRegistry } from "../config.js";
import { callFixture } from "./call-fixture.js";
import { FolderLocks } from "./locks.js";
import { nativeFixture } from "./native-fixture.js";
import { assertProjectClear, FolderRoots } from "./roots.js";

async function fixture() {
  const f = await callFixture(["write", "list"]);
  const { organizationId, ownerId, deviceId } = f.roots.pairing;
  const generation = {
    phase: "preparation" as const,
    organizationId,
    ownerId,
    originDeviceId: deviceId,
    serviceDeviceId: randomUUID(),
    folderId: f.folderId,
    preparationId: randomUUID(),
    generation: 1,
  };
  return { ...f, generation, locks: new FolderLocks(f.roots) };
}
it("persists a root fence across process restarts and admits only the exact release", async () => {
  const { generation: g, locks, roots, fs } = await fixture();
  const digest = "a".repeat(64);
  const local = await fs.lock();
  await expect(locks.freeze(g, 1, digest, async () => true)).rejects.toThrow();
  await local.release();
  await expect(locks.freeze(g, 1, digest, async () => false)).rejects.toThrow("conflict");
  await locks.assertAvailable(g.folderId);
  await locks.freeze(g, 1, digest, async () => true);
  const restart = new FolderLocks(roots);
  await expect(restart.assertAvailable(g.folderId)).rejects.toThrow("busy");
  await expect(restart.freeze({ ...g, generation: 2 }, 1, digest, async () => true)).rejects.toThrow();
  await expect(restart.release({ ...g, serviceDeviceId: randomUUID() })).rejects.toThrow();
  await expect(restart.release({ ...g, preparationId: randomUUID() })).rejects.toThrow();
  await restart.release({ ...g, phase: "execution", sessionId: randomUUID() });
  await locks.assertAvailable(g.folderId);
  await expect(restart.freeze(g, 1, digest, async () => true)).rejects.toThrow();
  const next = { ...g, generation: 2, preparationId: randomUUID() };
  await restart.freeze(next, 1, digest, async () => true);
  await expect(restart.release(g)).rejects.toThrow();
  await expect(restart.assertAvailable(g.folderId)).rejects.toThrow("busy");
});
it("prevents simultaneous writers, while another root and owner narrowing remain usable", async () => {
  const { generation: g, locks, roots, base } = await fixture();
  const digest = "a".repeat(64);
  const answers = await Promise.allSettled([
    locks.freeze(g, 1, digest, async () => true),
    new FolderLocks(roots).freeze({ ...g, preparationId: randomUUID() }, 1, digest, async () => true),
  ]);
  expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
  const second = join(base, "other");
  await mkdir(second);
  const independent = await roots.register(second, "Another");
  await locks.assertAvailable(independent.folderId);
  await roots.update(g.folderId, async (r) => ({ ...r, grants: [], pendingSync: true, revision: 2 }));
  await expect(locks.assertAvailable(g.folderId)).rejects.toThrow("busy");
});
it("rejects physical aliases in either registration order, including a stale project registry", async () => {
  const f = await nativeFixture();
  const pairing = {
    organizationId: randomUUID(),
    ownerId: randomUUID(),
    deviceId: randomUUID(),
    origin: "https://workspace.invalid",
    pairingId: randomUUID(),
  };
  const folders = new FolderRoots(f.vault, pairing, f.helper);
  const projects = new ProjectRegistry(f.vault, f.helper);
  const nested = join(f.root, "nested"),
    alias = join(f.base, "alias");
  await mkdir(nested);
  await symlink(nested, alias);
  await folders.register(f.root, "Example");
  for (const path of [alias, nested, f.root, f.base]) {
    await expect(projects.add(path)).rejects.toThrow();
    await expect(assertProjectClear(f.vault, path)).rejects.toThrow();
  }
  const other = join(f.base, "second");
  await mkdir(other);
  await projects.add(other);
  await expect(folders.register(other, "Existing project")).rejects.toThrow("busy");
});
it("orders project and folder registration even when both begin with empty registries", async () => {
  const { vault, helper, root } = await nativeFixture();
  const folders = new FolderRoots(
    vault,
    {
      organizationId: randomUUID(),
      ownerId: randomUUID(),
      deviceId: randomUUID(),
      origin: "https://workspace.invalid",
      pairingId: randomUUID(),
    },
    helper,
  );
  const projects = new ProjectRegistry(vault, helper);
  const results = await Promise.allSettled([folders.register(root, "Example"), projects.add(root)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
});
