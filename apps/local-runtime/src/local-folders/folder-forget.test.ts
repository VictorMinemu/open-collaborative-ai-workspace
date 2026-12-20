import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { callFixture } from "./call-fixture.js";
import { captureFolderBaseline, readPrivateImage, sealBaseline } from "./capture.js";
import { FolderLocks } from "./locks.js";
import { applySourceCommand } from "./source.js";

async function source() {
  const { root, roots, folderId } = await callFixture(["list"]);
  const { organizationId, deviceId, ownerId } = roots.pairing;
  const locks = new FolderLocks(roots);
  const g = {
    organizationId,
    folderId,
    ownerId,
    originDeviceId: deviceId,
    serviceDeviceId: randomUUID(),
    phase: "preparation" as const,
    generation: 1,
    preparationId: randomUUID(),
  };
  const saved = join(root, "note.txt");
  await writeFile(saved, "Originally saved.");
  const image = await captureFolderBaseline((await roots.pinFolderRoot(folderId)).volume, {
    kind: "archive",
  });
  await locks.freeze(g, 1, image.baseline, async () => {
    await sealBaseline(locks.vault, g.preparationId, image);
    return true;
  });
  const operationId = randomUUID();
  const cmd = { generation: g, operationId, action: "forget" as const };
  const grant = {
    generation: g,
    forgetId: operationId,
    releaseId: randomUUID(),
    startId: randomUUID(),
    baseline: image.baseline,
    sourceSha256: image.sha256,
    resultSha256: null,
    disposition: "empty",
  };
  const relay = (ticket: unknown = grant, ack = async () => ({ ok: true })) => ({
    current: () => true,
    jwt: async () => "unused",
    linkId: randomUUID(),
    serverUrl: "https://example.invalid",
    request: async (route: string) => (route.endsWith("/grant") ? ticket : ack()),
  });
  const filename = "baseline-" + g.preparationId + ".image";
  return { saved, roots, locks, g, grant, relay, cmd, filename, image };
}
it("requires the exact origin release and cleans only pinned inert bytes, even across a lost receipt and a fresh generation", async () => {
  const { saved, roots, locks, g, grant, relay, cmd, filename, image } = await source();
  await expect(applySourceCommand(roots, relay(), cmd)).rejects.toThrow();
  await locks.release(g);
  const released = join(locks.vault, "release-" + g.preparationId + ".json");
  expect(JSON.parse(await readFile(released, "utf8"))).toMatchObject({ owner: g, status: "released" });
  await expect(
    applySourceCommand(roots, relay({ ...grant, sourceSha256: "0".repeat(64) }), cmd),
  ).rejects.toThrow();
  expect(await readPrivateImage(locks.vault, filename)).toEqual(image.image);
  await writeFile(saved, "Later local revision.");
  const recovery = join(locks.vault, randomUUID() + ".old");
  await writeFile(recovery, "Displaced private file.");
  const next = { ...g, generation: 2, preparationId: randomUUID() };
  await locks.freeze(next, 1, image.baseline, async () => {
    await sealBaseline(locks.vault, next.preparationId, image);
    return true;
  });
  await expect(
    applySourceCommand(
      roots,
      relay(grant, async () => {
        throw Error("lost receipt");
      }),
      cmd,
    ),
  ).rejects.toThrow("lost receipt");
  expect(await applySourceCommand(roots, relay(), cmd)).toBe(true);
  await expect(readFile(released)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readPrivateImage(locks.vault, filename)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(join(locks.vault, "baseline-" + g.preparationId + ".json"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readPrivateImage(locks.vault, "baseline-" + next.preparationId + ".image")).toEqual(
    image.image,
  );
  expect(await readFile(saved, "utf8")).toEqual("Later local revision.");
  expect(await readFile(recovery, "utf8")).toEqual("Displaced private file.");
  await expect(locks.assertAvailable(g.folderId)).rejects.toThrow("busy");
});
it("preserves divergent private images and never treats a wrong device ticket as cleanup", async () => {
  const { roots, locks, g, grant, relay, cmd, filename } = await source();
  await locks.release(g);
  await expect(
    applySourceCommand(roots, relay({ ...grant, generation: { ...g, originDeviceId: randomUUID() } }), cmd),
  ).rejects.toThrow();
  const path = join(locks.vault, filename);
  await writeFile(path, "unexpected bytes");
  await expect(applySourceCommand(roots, relay(), cmd)).rejects.toThrow();
  expect(await readFile(path, "utf8")).toBe("unexpected bytes");
});
