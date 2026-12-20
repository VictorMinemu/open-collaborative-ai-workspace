import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalJson } from "@ocw/contracts";
import { expect, it } from "vitest";
import { callFixture } from "./call-fixture.js";
import { cleanupFolderGeneration } from "./cleanup.js";
import { FolderLocks } from "./locks.js";
import { sha256 } from "./native.js";
import { buildFolderResult, resultFilename } from "./result.js";
import { applySourceCommand } from "./source.js";
import { FolderStages, fenceKey } from "./stage.js";
import { stageFixture } from "./stage-fixture.js";
import { readStopped, sealStopped } from "./stop.js";

it("rechecks the authoritative release after a lost response and refuses a delayed unlock on a newer root", async () => {
  const { roots, folderId } = await callFixture(["list"]);
  const { organizationId, deviceId, ownerId } = roots.pairing;
  const g = {
    organizationId,
    ownerId,
    folderId,
    originDeviceId: deviceId,
    serviceDeviceId: randomUUID(),
    preparationId: randomUUID(),
    generation: 1,
    phase: "preparation" as const,
  };
  const locks = new FolderLocks(roots);
  const cmd = {
    operationId: randomUUID(),
    generation: { ...g, phase: "execution" as const, sessionId: randomUUID() },
    action: "release" as const,
  };
  const ticket = {
    generation: cmd.generation,
    releaseId: cmd.operationId,
    baseline: "a".repeat(64),
    revision: 1,
    requiresFreeze: true,
  };
  let connected = true;
  const relay = (request: (path: string) => Promise<unknown>) => ({
    linkId: randomUUID(),
    current: () => connected,
    request,
    serverUrl: "https://workspace.invalid",
    jwt: async () => "unneeded",
  });
  await expect(
    applySourceCommand(
      roots,
      relay(async () => ticket),
      cmd,
    ),
  ).rejects.toThrow();
  await locks.freeze(g, 1, "a".repeat(64), async () => true);
  await expect(
    applySourceCommand(
      roots,
      relay(async () => ({ ...ticket, baseline: "b".repeat(64) })),
      cmd,
    ),
  ).rejects.toThrow();
  await expect(
    applySourceCommand(
      roots,
      relay(async () => ({ ...ticket, releaseId: randomUUID() })),
      cmd,
    ),
  ).rejects.toThrow();
  await expect(
    applySourceCommand(
      roots,
      relay(async () => {
        connected = false;
        return ticket;
      }),
      cmd,
    ),
  ).rejects.toThrow();
  await expect(new FolderLocks(roots).assertAvailable(folderId)).rejects.toThrow("busy");
  connected = true;
  await expect(
    applySourceCommand(
      roots,
      relay(async (path) => {
        if (path.endsWith("/released")) throw Error("lost reply");
        return ticket;
      }),
      cmd,
    ),
  ).rejects.toThrow("lost reply");
  const restart = new FolderLocks(roots);
  await restart.assertAvailable(folderId);
  const sent: string[] = [];
  const current = relay(async (path) => {
    sent.push(path);
    return path.endsWith("/release") ? ticket : { ok: true };
  });
  expect(await applySourceCommand(roots, current, cmd)).toBe(true);
  expect(sent.map((x) => x.split("/").at(-1))).toEqual(["release", "released"]);
  const next = { ...g, preparationId: randomUUID(), generation: 2 };
  await restart.freeze(next, 1, "b".repeat(64), async () => true);
  await expect(applySourceCommand(roots, current, cmd)).rejects.toThrow("stale");
  await expect(restart.assertAvailable(folderId)).rejects.toThrow("busy");
  expect(sent).toHaveLength(3);
});
async function staged(discard = false) {
  const f = await stageFixture();
  const { grant, stages } = f;
  await stages.materialize(grant);
  const root = await stages.verifiedTree(grant.generation);
  const g = { ...grant.generation, phase: "execution" as const, sessionId: randomUUID() };
  const closure = {
    generation: g,
    stageId: grant.stageId,
    baseline: grant.baseline,
    revision: grant.revision,
    stopId: randomUUID(),
  };
  await writeFile(join(root, "readme.md"), "Checked note.");
  const stop = await sealStopped(stages, closure, async () => true);
  const sealed = discard ? null : await buildFolderResult(stages, closure);
  const handoffId = randomUUID(),
    cleanupId = randomUUID();
  const content = sealed
    ? { bytes: sealed.image.length, sha256: sealed.sha256, manifestSha256: sealed.manifestSha256 }
    : null;
  const authorization = discard
    ? { kind: "discard" }
    : { kind: "handoff", handoffId, digest: sha256(canonicalJson({ handoffId, stop, content })) };
  const ticket = {
    generation: g,
    releaseId: randomUUID(),
    stopId: closure.stopId,
    stopDigest: sha256(canonicalJson(stop)),
    cleanupId,
    authorization,
  };
  const cmd = { generation: g, operationId: cleanupId, action: "cleanup" as const };
  const relay = (grant: unknown = ticket, cleaned: () => Promise<unknown> = async () => ({ ok: true })) => ({
    linkId: randomUUID(),
    current: () => true,
    request: async (path: string) => (path.endsWith("/grant") ? grant : cleaned()),
  });
  const restart = () => new FolderStages(f.vault, f.helper, g);
  return { ...f, g, relay, root, ticket, cmd, restart, stop };
}
it.each([false, true])(
  "retires only a stopped private copy, then replays after a lost response (discard %s)",
  async (discard) => {
    const { stages, g, relay, root, ticket, cmd, restart, stop, grant } = await staged(discard);
    const again = async () => true;
    await expect(
      cleanupFolderGeneration(stages, relay({ ...ticket, stopDigest: "a".repeat(64) }), cmd, again),
    ).rejects.toThrow();
    await expect(
      cleanupFolderGeneration(stages, relay({ ...ticket, cleanupId: randomUUID() }), cmd, again),
    ).rejects.toThrow();
    if (!discard)
      await expect(
        cleanupFolderGeneration(
          stages,
          relay({ ...ticket, authorization: { ...ticket.authorization, digest: "0".repeat(64) } }),
          cmd,
          again,
        ),
      ).rejects.toThrow();
    await expect(cleanupFolderGeneration(stages, relay(), cmd, async () => false)).rejects.toThrow();
    expect(await readFile(join(root, "readme.md"), "utf8")).toBe("Checked note.");
    expect((await stages.fence.read(fenceKey(g)))?.status).toBe("stopped");
    await expect(
      cleanupFolderGeneration(
        stages,
        relay(ticket, async () => {
          throw Error("lost reply");
        }),
        cmd,
        again,
      ),
    ).rejects.toThrow("lost reply");
    expect(await readdir(root)).toEqual([]);
    expect(await readdir(stages.incoming)).not.toContain(stages.filename(g));
    expect(await readdir(stages.incoming)).not.toContain(resultFilename(g));
    expect((await stages.fence.read(fenceKey(g)))?.status).toBe("released");
    expect(await readStopped(stages, g)).toEqual(stop);
    await expect(stages.reserve(grant)).rejects.toThrow();
    const recovered = restart();
    const next = { ...grant.generation, generation: 2, preparationId: randomUUID() };
    await recovered.fence.admit(fenceKey(next), Date.now() + 15000);
    await writeFile(join(root, "new.txt"), "unrelated");
    expect(
      await cleanupFolderGeneration(recovered, relay(), cmd, async () => {
        throw Error("must not touch the group");
      }),
    ).toBe(true);
    expect(await readFile(join(root, "new.txt"), "utf8")).toBe("unrelated");
    expect((await recovered.fence.read(fenceKey(next)))?.status).toBe("active");
  },
  45000,
);
it.each(["replace", "link", "held"])(
  "blocks cleanup when the directory cannot be verified (%s)",
  async (kind) => {
    const { g, cmd, relay, root, vault, stages } = await staged();
    const hold =
      kind === "held" ? await (await stages.reopen((await stages.examine(g))!)).volume.lock() : null;
    const other = join(vault, "preserve");
    await writeFile(other, "saved");
    if (kind === "link") await symlink(other, join(root, "bad"));
    if (kind === "replace") {
      await rename(root, join(vault, "old"));
      await mkdir(root, { mode: 0o700 });
      await writeFile(join(root, "new.txt"), "unrelated");
    }
    try {
      await expect(cleanupFolderGeneration(stages, relay(), cmd, async () => true)).rejects.toThrow();
      expect(await readFile(other, "utf8")).toBe("saved");
      if (kind === "replace") expect(await readFile(join(root, "new.txt"), "utf8")).toBe("unrelated");
      expect((await stages.fence.read(fenceKey(g)))?.status).toBe("stopped");
    } finally {
      await hold?.release();
    }
  },
  45000,
);
