import { randomUUID } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type FolderGeneration, FolderStopProof, FOLDER_LIMITS as L } from "@ocw/contracts";
import { expect, it } from "vitest";
import { FolderStages, fenceKey } from "./stage.js";
import { stageFixture } from "./stage-fixture.js";
import { closeLocally, readStopped, stopFolderGeneration } from "./stop.js";

async function scenario(bound = false, stored = false) {
  const f = await stageFixture(false, stored);
  const { grant, stages } = f;
  const g: FolderGeneration = bound
    ? { ...grant.generation, phase: "execution", sessionId: randomUUID() }
    : grant.generation;
  const stopId = randomUUID(),
    cmd = { action: "stop" as const, generation: g, stopId, operationId: stopId };
  const closure = {
    generation: g,
    stopId,
    stageId: grant.stageId,
    baseline: grant.baseline,
    revision: grant.revision,
  };
  const proofs: unknown[] = [];
  const link = {
    linkId: randomUUID(),
    current: () => true,
    request: async (path: string, body?: unknown) => {
      if (path === "stops/" + stopId + "/grant") {
        expect(body).toEqual({ generation: g });
        return closure;
      }
      expect(path).toBe("stops/" + stopId + "/stopped");
      proofs.push(body);
      return { ok: true };
    },
  };
  const key = fenceKey(g);
  const run = (quiesce = async () => true) => stopFolderGeneration(stages, link, cmd, quiesce);
  return { ...f, g, link, cmd, closure, key, proofs, run };
}
it("persists an authenticated Stop before Stage, rejects forged and unavailable closure reads and fences late delivery", async () => {
  const f = await scenario();
  for (const response of [
    null,
    { ...f.closure, stopId: randomUUID() },
    { ...f.closure, generation: { ...f.g, serviceDeviceId: randomUUID() } },
  ]) {
    await expect(
      stopFolderGeneration(f.stages, { ...f.link, request: async () => response }, f.cmd, async () => true),
    ).rejects.toThrow();
    expect(await f.stages.fence.read(f.key)).toBeNull();
  }
  await f.run();
  expect(f.proofs[0]).toMatchObject({
    evidence: { closure: f.closure, quiescent: true, state: "absent", highWater: 1 },
  });
  await expect(f.stages.reserve(f.grant)).rejects.toThrow();
  expect(await f.stages.fence.read(f.key)).toMatchObject({ status: "stopped" });
});
it("drains late materializers before quiescence, refuses partial as empty and survives an unconfirmed stop", async () => {
  const f = await scenario();
  await f.stages.reserve(f.grant);
  let finish!: () => void;
  const barrier = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const waiting = f.stages.serialize(f.g, () => barrier);
  const stop = f.run(async () => false);
  await expect.poll(async () => (await f.stages.fence.read(f.key))?.status).toBe("closing");
  await expect(f.stages.fence.renew(f.key, Date.now() + 1000)).rejects.toThrow();
  finish();
  await waiting;
  await expect(stop).rejects.toThrow();
  expect(f.proofs).toHaveLength(0);
  await f.run();
  expect(f.proofs[0]).toMatchObject({ evidence: { state: "partial" } });
});
it("records the bound Stop even before session.start, retains the private tree and replays the same signed receipt after a crash", async () => {
  const f = await scenario(true, true);
  await f.stages.materialize(f.grant);
  const root = await f.stages.verifiedTree(f.g);
  const path = join(root, "readme.md"),
    data = await readFile(path);
  const lost = {
    ...f.link,
    request: async (route: string, body?: unknown) => {
      const reply = await f.link.request(route, body);
      if (route.endsWith("/stopped")) throw Error("receipt lost");
      return reply;
    },
  };
  await expect(stopFolderGeneration(f.stages, lost, f.cmd, async () => true)).rejects.toThrow("receipt lost");
  const next = new FolderStages(f.vault, f.helper, f.g);
  const saved = await readStopped(next, f.g);
  expect(FolderStopProof.parse(saved)).toEqual(f.proofs[0]);
  expect(saved).toMatchObject({ evidence: { closure: f.closure, state: "staged" } });
  await stopFolderGeneration(next, f.link, f.cmd, async () => {
    throw Error("no restart");
  });
  expect(f.proofs[1]).toEqual(f.proofs[0]);
  await expect(next.fence.bind(f.key, randomUUID(), Date.now() + L.executionMs)).rejects.toThrow();
  await expect(next.verifiedTree(f.g)).rejects.toThrow();
  expect(await readFile(path)).toEqual(data);
});
it("never turns a missing bound copy into an empty one and cannot promote a local deadline to an authenticated receipt", async () => {
  const f = await scenario(true, true);
  if (f.g.phase !== "execution") throw Error();
  await f.stages.materialize(f.grant);
  await f.stages.fence.bind(f.key, f.g.sessionId, Date.now() + 1000);
  await closeLocally(f.stages, f.g, async () => true);
  expect(await readStopped(f.stages, f.g)).toBeNull();
  await f.run();
  expect(f.proofs[0]).toMatchObject({ evidence: { state: "staged", closure: f.closure } });
  const other = await scenario(true);
  await other.run();
  expect(other.proofs[0]).toMatchObject({ evidence: { state: "partial" } });
});
it("keeps a mismatching prior session fenced without manufacturing an acknowledgment", async () => {
  const f = await scenario(true, true);
  await f.stages.materialize(f.grant);
  await f.stages.fence.bind(f.key, randomUUID(), Date.now() + 1000);
  await expect(f.run()).rejects.toThrow();
  expect(f.proofs).toEqual([]);
  await access(f.stages.journal);
  await writeFile(join(f.stages.journal, "stop-" + f.g.preparationId + ".json"), "{}");
  await expect(readStopped(f.stages, f.g)).rejects.toThrow();
});
