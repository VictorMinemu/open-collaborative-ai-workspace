import { createHash, randomBytes, randomUUID } from "node:crypto";
import { request as connect } from "node:http";
import { canonicalJson, type FolderGeneration, type FolderLeaseIntent, FolderTransfer } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sha256Hex } from "../../lib/crypto";
import { FakeDevice } from "../../testing-device";
import { startTestStorage, type TestStorage } from "../../testing-storage";
import { pairDevice } from "../../testing-workzone";
import { acquireFolderLease, folderAudience } from "./leases";
import { type FolderStack, folderStack } from "./testing";
import { createDownload, folderObjectKey } from "./transfers";

let store: TestStorage,
  f: FolderStack,
  serviceId: string,
  serviceJwt: string,
  commandId: string,
  stage: string,
  generation: FolderGeneration;
const bytes = randomBytes(7 * 1024 * 1024 + 103),
  sha256 = createHash("sha256").update(bytes).digest("hex"),
  baseline = "a".repeat(64);
function headers(jwt: string, deviceId: string) {
  return { authorization: "Bearer " + jwt, "x-ocw-folder-link": f.hub.folderConnection(deviceId)?.id ?? "" };
}
const endpoint = (id: string) => f.stack.baseUrl + "/api/v1/runtime/local-folders/transfers/" + id;
const prepare = (
  id: string,
  previous?: string,
  g = generation,
  device = id === stage ? serviceId : f.deviceId,
  key = device === serviceId ? serviceJwt : f.jwt,
) =>
  fetch(endpoint(id) + "/prepare", {
    method: "POST",
    headers: { ...headers(key, device), "content-type": "application/json" },
    body: JSON.stringify({ generation: g, previous }),
  });
async function next(id: string, previous?: string, state = "ready") {
  const response = await prepare(id, previous);
  expect(response.status).toBe(200);
  const value = (await response.json()) as { state: string; transfer: FolderTransfer };
  expect(value.state).toBe(state);
  const descriptor = FolderTransfer.parse(value.transfer);
  expect(descriptor).toMatchObject({
    operationId: id,
    generation,
    bytes: bytes.length,
    sha256,
    manifestSha256: baseline,
  });
  return descriptor;
}
const requestHeaders = (t: FolderTransfer) => ({
  ...(t.operationId === stage ? headers(serviceJwt, serviceId) : headers(f.jwt, f.deviceId)),
  "x-ocw-folder-claim": t.claimId,
  "x-ocw-folder-digest": sha256Hex(canonicalJson(t)),
});
const put = (t: FolderTransfer, data = bytes) =>
  fetch(endpoint(t.operationId), {
    method: "PUT",
    headers: { ...requestHeaders(t), "content-type": "application/octet-stream" },
    body: data,
  });
const get = (t: FolderTransfer) => fetch(endpoint(t.operationId), { headers: requestHeaders(t) });
const pollClosed = async (id: string) =>
  expect
    .poll(
      async () =>
        (
          await f.seed.query(
            "select superseded_at is not null as done from app.local_folder_transfers where id=$1",
            [id],
          )
        ).rows[0].done,
      { timeout: 15000 },
    )
    .toBe(true);
beforeAll(async () => {
  store = await startTestStorage();
  f = await folderStack(store.env);
  const service = await pairDevice(f.stack, f.owner, "Service");
  serviceId = service.deviceId;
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
  serviceJwt = await FakeDevice.exchange(f.stack.baseUrl, service.token);
  const audience = await f.core.db.withTenant(f.tenant, (tx) => folderAudience(tx, f.ownerId, f.ownerId));
  const intent: FolderLeaseIntent = {
    startId: randomUUID(),
    folderId: f.folderId,
    revision: 1,
    originDeviceId: f.deviceId,
    serviceDeviceId: serviceId,
    serviceOwnerId: f.ownerId,
    runtime: "codex",
    model: "synthetic",
    source: { kind: "archive" },
    audienceHash: audience.hash,
    baseline,
    sha256,
    bytes: bytes.length,
    files: 4,
  };
  const lease = await f.core.db.withTenant(f.tenant, (tx) => acquireFolderLease(tx, f.services, intent));
  if (lease.kind !== "acquired") throw Error("Missing preparation");
  generation = lease.generation;
  const command = await f.origin.command("folder.command");
  commandId = command.id;
}, 240000);
afterAll(async () => {
  try {
    await f?.close();
  } finally {
    await store?.stop();
  }
});

it("requires a live, confirmed, frozen generation and an exact device token before claiming", async () => {
  expect((await prepare(commandId)).status).toBe(404);
  await f.seed.query("update app.local_folder_leases set frozen_at=now() where preparation_id=$1", [
    generation.preparationId,
  ]);
  await f.seed.query(
    "insert into app.local_folder_receipts (organization_id,owner_user_id,folder_id,origin_device_id,service_device_id,preparation_id,generation,kind,operation_id,digest) values ($1,$2,$3,$4,$5,$6,$7,'frozen',$8,$9)",
    [
      f.organizationId,
      f.ownerId,
      f.folderId,
      f.deviceId,
      serviceId,
      generation.preparationId,
      generation.generation,
      commandId,
      baseline,
    ],
  );
  for (const change of [
    { generation: 2 },
    { organizationId: randomUUID() },
    { ownerId: randomUUID() },
    { serviceDeviceId: f.deviceId },
    { preparationId: randomUUID() },
  ])
    expect((await prepare(commandId, undefined, { ...generation, ...change })).ok).toBe(false);
  expect((await prepare(commandId, undefined, generation, serviceId)).status).toBe(404);
  expect((await prepare(commandId, undefined, generation, f.deviceId, f.token)).status).toBe(401);
  const t = await next(commandId);
  expect((await get(t)).status).toBe(404);
  expect((await put({ ...t, generation: { ...generation, generation: 2 } })).status).toBe(404);
  expect((await put(t, bytes.subarray(0, 12))).ok).toBe(false);
  expect((await next(commandId)).claimId).toBe(t.claimId);
});
it("interrupts a real stream, rotates the claim and never publishes a corrupt or superseded upload", async () => {
  const original = await next(commandId);
  const req = connect(endpoint(commandId), {
    method: "PUT",
    headers: {
      ...requestHeaders(original),
      "content-type": "application/octet-stream",
      "content-length": bytes.length,
    },
  });
  req.on("error", () => {});
  req.write(bytes.subarray(0, bytes.length >> 1));
  try {
    await expect
      .poll(
        async () =>
          (
            await f.seed.query(
              "select claimed_at is not null as claimed from app.local_folder_transfers where id=$1",
              [original.claimId],
            )
          ).rows[0].claimed,
      )
      .toBe(true);
    expect((await put(original)).ok).toBe(false);
  } finally {
    req.destroy();
  }
  await pollClosed(original.claimId);
  const rotated = await next(commandId, original.claimId);
  expect(rotated.claimId).not.toBe(original.claimId);
  expect(rotated.objectId).not.toBe(original.objectId);
  expect((await put(original)).ok).toBe(false);
  expect((await put(rotated, Buffer.alloc(bytes.length))).ok).toBe(false);
  await pollClosed(rotated.claimId);
  const storage = f.core.localFolders?.storage;
  if (!storage) throw Error("Missing storage");
  for (const t of [original, rotated])
    expect(await storage.head(folderObjectKey(f.organizationId, t.objectId))).toBeNull();
  const retry = await next(commandId, rotated.claimId);
  expect((await put(retry)).status).toBe(200);
  expect((await next(commandId, retry.claimId, "complete")).objectId).toBe(retry.objectId);
  expect((await put(retry)).ok).toBe(false);
  expect((await f.seed.query("select * from app.attachments")).rows).toHaveLength(0);
}, 60000);
it("serves a verified private object to the service only and reissues a lost download until acknowledged", async () => {
  stage = randomUUID();
  await f.core.db.withTenant(f.tenant, async (tx) => {
    await tx.execute(
      sql`update app.local_folder_leases set dispatched_at=now(),stage_id=${stage} where preparation_id=${generation.preparationId}`,
    );
    await createDownload(tx, f.services, generation, "snapshot", stage);
  });
  const t = await next(stage);
  expect((await prepare(stage, undefined, generation, f.deviceId)).status).toBe(404);
  expect((await put(t)).ok).toBe(false);
  const interrupted = await get(t);
  expect(interrupted.status).toBe(200);
  const reader = interrupted.body!.getReader();
  let read = 0;
  while (read < bytes.length / 2) {
    const chunk = await reader.read();
    if (chunk.done) throw Error("Short read");
    read += chunk.value.byteLength;
  }
  await reader.cancel();
  await expect
    .poll(
      async () =>
        (
          await f.seed.query(
            "select superseded_at is not null or completed_at is not null as done from app.local_folder_transfers where id=$1",
            [t.claimId],
          )
        ).rows[0].done,
      { timeout: 15000 },
    )
    .toBe(true);
  const retry = await next(stage, t.claimId);
  expect(retry.claimId).not.toBe(t.claimId);
  expect(retry.objectId).toBe(t.objectId);
  expect((await get(t)).ok).toBe(false);
  const response = await get(retry);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("location")).toBeNull();
  expect(
    createHash("sha256")
      .update(Buffer.from(await response.arrayBuffer()))
      .digest("hex"),
  ).toBe(sha256);
  expect((await get(retry)).ok).toBe(false);
  expect(
    (
      await f.owner.request("PATCH", "/api/v1/local-folders/" + f.folderId, {
        revision: 1,
        agentId: f.agentId,
        rights: null,
      })
    ).status,
  ).toBe(200);
  expect((await prepare(stage, retry.claimId)).ok).toBe(false);
}, 60000);
