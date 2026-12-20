import { randomUUID } from "node:crypto";
import type { FolderLeaseIntent } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { pairDevice } from "../../testing-workzone";
import { acquireFolderLease, folderAudience } from "./leases";
import { type FolderStack, folderStack } from "./testing";

let f: FolderStack;
let input: FolderLeaseIntent;
let other: string;
beforeAll(async () => {
  f = await folderStack();
  const service = await pairDevice(f.stack, f.owner, "Service");
  const unsupported = await pairDevice(f.stack, f.owner, "Plain host");
  other = unsupported.deviceId;
  await f.connect({ host: "service", modelProxy: 1, isolatedServer: true }, unsupported.token);
  await f.connect(
    {
      host: "service",
      isolatedServer: true,
      modelProxy: 1,
      accountPool: 1,
      folders: {
        service: { version: 1, isolated: true, supervised: true, proxyOnly: true, runtimes: ["codex"] },
      },
    },
    service.token,
  );
  const audience = await f.core.db.withTenant(f.tenant, (tx) => folderAudience(tx, f.ownerId, f.ownerId));
  input = {
    startId: randomUUID(),
    folderId: f.folderId,
    revision: 1,
    originDeviceId: f.deviceId,
    serviceDeviceId: service.deviceId,
    serviceOwnerId: f.ownerId,
    runtime: "codex",
    model: "synthetic",
    source: { kind: "archive" },
    audienceHash: audience.hash,
    baseline: "d".repeat(64),
    sha256: "e".repeat(64),
    bytes: 300,
    files: 2,
  };
}, 240000);
afterAll(async () => {
  await f?.close();
});
const acquire = (change: Partial<FolderLeaseIntent> = {}, tenant = f.tenant) =>
  f.core.db.withTenant(tenant, (tx) => acquireFolderLease(tx, f.services, { ...input, ...change }));

it("refuses stale, crossed, unsupported or disconnected sources without reserving any byte", async () => {
  for (const change of [
    { revision: 2 },
    { serviceDeviceId: f.deviceId },
    { serviceDeviceId: other },
    { serviceDeviceId: randomUUID() },
    { serviceOwnerId: randomUUID() },
    { runtime: "claude-code" as const },
    { audienceHash: "b".repeat(64) },
  ]) {
    expect(await acquire(change)).toEqual({ kind: "denied" });
  }
  expect(await acquire({}, { ...f.tenant, userId: randomUUID() })).toEqual({ kind: "denied" });
  expect(await acquire({}, { ...f.tenant, organizationId: randomUUID() })).toEqual({ kind: "denied" });
  expect(f.origin.pending("folder.command")).toHaveLength(0);
  expect((await f.seed.query("select id from app.local_folder_transfers")).rows).toHaveLength(0);
});

it("commits one intent, its upload reservation and the ids-only freeze atomically", async () => {
  await expect(
    f.core.db.withTenant(f.tenant, async (tx) => {
      const result = await acquireFolderLease(tx, f.services, input);
      expect(result.kind).toBe("acquired");
      expect(f.origin.pending("folder.command")).toHaveLength(0);
      throw new Error("simulation rolled back");
    }),
  ).rejects.toThrow("simulation rolled back");
  const contender = { ...input, startId: randomUUID() };
  const both = await Promise.all([acquire(), acquire(contender)]);
  expect(both.map((x) => x.kind).sort()).toEqual(["acquired", "busy"]);
  const index = both.findIndex((r) => r.kind === "acquired");
  const winner = both[index];
  if (winner?.kind !== "acquired") throw new Error("no committed lease");
  const request = index === 0 ? input : contender;
  const command = await f.origin.command("folder.command");
  expect(command.payload).toEqual({
    action: "freeze",
    generation: winner.generation,
    operationId: command.id,
  });
  expect(winner.generation.generation).toBe(1);
  const transfer = await f.seed.query(
    "select operation_id,claimed_at from app.local_folder_transfers where preparation_id=$1",
    [winner.generation.preparationId],
  );
  expect(transfer.rows).toEqual([{ operation_id: command.id, claimed_at: null }]);
  expect(await acquire(request)).toEqual({ ...winner, kind: "replay" });
  expect(await acquire({ ...request, bytes: 301 })).toEqual({ kind: "denied" });
  expect(f.origin.pending("folder.command")).toHaveLength(0);
  expect((await f.seed.query("select count(*)::int as n from app.local_folder_leases")).rows[0].n).toBe(1);
  const folderId = randomUUID();
  expect(
    (await f.post("consent", { ...f.registration, folderId, alias: "Independent", nonce: randomUUID() }))
      .status,
  ).toBe(200);
  expect((await acquire({ folderId, startId: randomUUID() })).kind).toBe("acquired");
});
