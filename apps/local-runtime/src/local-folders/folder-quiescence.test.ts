import { randomUUID } from "node:crypto";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FolderFence } from "./fence.js";

it("persists closing before termination, requires positive emptiness and never reopens a stopped generation", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "ocw-fence-")));
  const key = { folderId: randomUUID(), preparationId: randomUUID(), generation: 2 };
  const fence = new FolderFence(home);
  await fence.admit(key, Date.now() + 10_000);
  await expect(fence.close(key, async () => false)).rejects.toThrow("busy");
  const restart = new FolderFence(home);
  await expect(restart.assertActive(key)).rejects.toThrow();
  await expect(restart.admit({ ...key, generation: 3 }, Date.now() + 10_000)).rejects.toThrow();
  await restart.close(key, async () => true);
  await expect(restart.admit(key, Date.now() + 10_000)).rejects.toThrow();
  await expect(restart.admit({ ...key, generation: 1 }, Date.now() + 10_000)).rejects.toThrow();
  await expect(restart.release({ ...key, preparationId: randomUUID() })).rejects.toThrow();
  await restart.release(key);
  await expect(restart.admit(key, Date.now() + 10_000)).rejects.toThrow();
  await restart.admit({ ...key, generation: 3, preparationId: randomUUID() }, Date.now() + 10_000);
});
