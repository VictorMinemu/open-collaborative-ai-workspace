import { randomUUID } from "node:crypto";
import { mkdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { nativeFixture } from "./native-fixture.js";
import { FolderRoots } from "./roots.js";
export const pairing = () => ({
  origin: "https://workspace.invalid",
  organizationId: randomUUID(),
  ownerId: randomUUID(),
  deviceId: randomUUID(),
  pairingId: randomUUID(),
});
it("keeps the path local and repins the same inode and ancestors for one pairing", async () => {
  const { base, helper, root, vault } = await nativeFixture();
  const owner = pairing();
  const registry = new FolderRoots(vault, owner, helper);
  const ref = await registry.register(root, "Project files");
  expect(JSON.stringify(ref)).not.toContain(root);
  expect(
    (await new FolderRoots(vault, owner, helper).pinFolderRoot(ref.folderId)).volume.identity,
  ).toBeTruthy();
  for (const k of ["deviceId", "ownerId", "organizationId", "pairingId"])
    await expect(
      new FolderRoots(vault, { ...owner, [k]: randomUUID() }, helper).pinFolderRoot(ref.folderId),
    ).rejects.toThrow();
  await mkdir(join(root, "nested"));
  await expect(registry.register(join(root, "nested"), "Nested")).rejects.toThrow();
  await symlink(root, join(base, "alias"));
  await expect(registry.register(join(base, "alias"), "Alias")).rejects.toThrow();
  await rename(root, join(base, "moved"));
  await mkdir(root);
  await expect(registry.pinFolderRoot(ref.folderId)).rejects.toThrow("stale");
});
it("refuses protected ancestors, nested private paths and existing project overlaps", async () => {
  const { base, helper, root, vault } = await nativeFixture();
  const registry = new FolderRoots(vault, pairing(), helper, () => [join(root, "nested")]);
  await mkdir(join(root, "nested"));
  await mkdir(join(base, ".ssh", "notes"), { recursive: true });
  for (const candidate of [base, vault, join(base, ".ssh", "notes"), root])
    await expect(registry.register(candidate, "Private")).rejects.toThrow();
});
