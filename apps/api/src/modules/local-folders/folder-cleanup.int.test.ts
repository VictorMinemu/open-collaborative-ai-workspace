import { randomUUID } from "node:crypto";
import { FOLDER_LIMITS as L } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { sweepFolderTransfers } from "./cleanup";
import type { FolderServices } from "./grants";
import { returning, returnStack } from "./testing-result";
import { generationJob, pendingReturn } from "./testing-retention";
import type { SnapshotStack } from "./testing-snapshot";
import { leaseFor, ownerClose, registerRoot, stopPath } from "./testing-stop";
import { folderObjectKey } from "./transfers";

let f: SnapshotStack, s: FolderServices;
beforeAll(async () => {
  f = await returnStack();
  s = f.core.localFolders!;
}, 240000);
afterAll(async () => {
  await f?.close();
});
const key = (objectId: string) => folderObjectKey(f.tenant.organizationId, objectId);
const row = async (prep: string, purpose: "snapshot" | "result") =>
  (
    await f.seed.query(
      "select * from app.local_folder_transfers where preparation_id=$1 and purpose=$2 and direction='upload' order by created_at desc limit 1",
      [prep, purpose],
    )
  ).rows[0];
const sweep = (preparationId: string, objectId: string, now = Date.now()) =>
  sweepFolderTransfers(s, { ...generationJob(f, preparationId), objectId }, now);
it("expires exactly at seven days, keeps an in-flight reader, then tolerates a crash between object and ledger cleanup", async () => {
  const r = await pendingReturn(f);
  const { preparationId: prep } = r.g,
    id = r.result.object_id;
  const end = r.result.expires_at.getTime();
  expect(await s.storage!.head(key(id))).toEqual({ size: r.saved.data.length });
  await sweep(prep, id, end - 1);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "pending" });
  expect(await s.storage!.head(key(id))).not.toBeNull();
  await f.seed.query(
    "update app.local_folder_transfers set claimed_at=$2,expires_at=$3 where operation_id=$1",
    [r.releaseId, new Date(end - 10), new Date(end + L.claimMs)],
  );
  await sweep(prep, id, end);
  expect(await leaseFor(f, r.g)).toMatchObject({ phase: "released", disposition: "expired" });
  expect(await s.storage!.head(key(id))).not.toBeNull();
  expect((await r.grant()).ok).toBe(false);
  const remove = s.storage!.remove.bind(s.storage);
  const failure = vi.spyOn(s.storage!, "remove").mockImplementationOnce(async (keys) => {
    await remove(keys);
    throw Error("crash after object removal");
  });
  try {
    await expect(sweep(prep, id, end + L.claimMs)).rejects.toThrow();
  } finally {
    failure.mockRestore();
  }
  expect(await s.storage!.head(key(id))).toBeNull();
  expect((await row(prep, "result")).purged_at).toBeNull();
  await sweep(prep, id, end + L.claimMs);
  await sweep(prep, id, end + L.claimMs * 2);
  expect((await row(prep, "result")).purged_at).not.toBeNull();
  const result = await f.seed.query("select decided_at,purged_at from app.local_folder_results where id=$1", [
    r.resultId,
  ]);
  expect(result.rows).toMatchObject([{ decided_at: expect.any(Date), purged_at: expect.any(Date) }]);
  const sent = await f.seed.query(
    "select payload from app.device_commands where device_id=$1 and kind='folder.command' and payload->>'action'='forget' and payload->'generation'->>'preparationId'=$2",
    [f.deviceId, prep],
  );
  expect(sent.rows).toHaveLength(1);
  expect(sent.rows[0].payload).toMatchObject({ action: "forget", generation: r.g });
  expect(
    (await f.seed.query("select id from app.work_sessions where id=$1", [r.g.sessionId])).rows,
  ).toHaveLength(1);
}, 60000);
it("does not reap the verified return or snapshot of a disconnected, unreleased generation, even on a late job", async () => {
  const r = await returning(f);
  const { preparationId: prep } = r.g;
  await r.upload();
  expect((await f.server(r.route + "complete", r.claim)).status).toBe(200);
  const snapshot = await row(prep, "snapshot"),
    result = await row(prep, "result");
  for (const t of [snapshot, result]) {
    await sweep(prep, t.object_id, Date.now() + L.retentionMs * 2);
    expect(await s.storage!.head(key(t.object_id))).not.toBeNull();
    expect((await row(prep, t.purpose)).purged_at).toBeNull();
  }
  expect(await leaseFor(f, r.g)).toMatchObject({
    phase: "closing",
    released_at: null,
    disposition: "waiting",
  });
  expect((await f.server(stopPath(r.stop.stopId) + "stopped", r.proof)).status).toBe(200);
  expect(
    (await f.post("snapshots/" + (await leaseFor(f, r.g)).release_id + "/released", { generation: r.g }))
      .status,
  ).toBe(200);
  await sweep(prep, snapshot.object_id);
  expect(await s.storage!.head(key(snapshot.object_id))).toBeNull();
  expect(await s.storage!.head(key(result.object_id))).not.toBeNull();
}, 60000);
it("reaps only a specific abandoned upload after the full interval without a writer or a live stream", async () => {
  const { folderId } = await registerRoot(f);
  const intent = await f.authorize(f.selection({ folderId }));
  const { generation: g } = await f.reserve(intent),
    prep = g.preparationId;
  const t = await row(prep, "snapshot");
  const simulated = Buffer.from("incomplete synthetic payload"),
    id = t.object_id;
  await s.storage!.put(key(id), simulated, "application/octet-stream");
  const deadline = t.created_at.getTime() + L.abandonedMs;
  await sweep(prep, id, deadline);
  expect(await s.storage!.head(key(id))).toEqual({ size: simulated.length });
  expect((await ownerClose(f, g, "discard")).status).toBe(200);
  await sweep(prep, id, deadline - 1);
  expect(await s.storage!.head(key(id))).not.toBeNull();
  await sweep(randomUUID(), id, deadline);
  await sweepFolderTransfers(s, { ...generationJob(f, prep), objectId: id, ownerId: randomUUID() }, deadline);
  expect(await s.storage!.head(key(id))).not.toBeNull();
  await sweep(prep, id, deadline);
  expect(await s.storage!.head(key(id))).toBeNull();
  expect((await row(prep, "snapshot")).purged_at).not.toBeNull();
}, 60000);
it("uses the job's immutable tenant prefix after tenant removal and leaves an identically named object in the live tenant", async () => {
  const organizationId = randomUUID(),
    objectId = randomUUID();
  expect(await f.core.identity.organizationName(organizationId)).toBeNull();
  const foreign = folderObjectKey(organizationId, objectId);
  await s.storage!.put(foreign, Buffer.of(1), "application/octet-stream");
  await s.storage!.put(key(objectId), Buffer.of(2), "application/octet-stream");
  await sweepFolderTransfers(s, { ...generationJob(f, randomUUID()), organizationId, objectId });
  expect(await s.storage!.head(foreign)).toBeNull();
  expect(await s.storage!.head(key(objectId))).toEqual({ size: 1 });
}, 60000);
it("purges a deactivated owner's released result without releasing another pending Stop", async () => {
  const r = await pendingReturn(f);
  const other = await returning(f);
  const t = await row(other.g.preparationId, "snapshot");
  expect((await f.admin.request("POST", "/api/v1/members/" + f.ownerId + "/deactivate", {})).status).toBe(
    200,
  );
  await sweep(r.g.preparationId, r.result.object_id);
  await sweep(other.g.preparationId, t.object_id, Date.now() + 2 * L.retentionMs);
  expect(await leaseFor(f, r.g)).toMatchObject({ disposition: "expired" });
  expect(await s.storage!.head(key(r.result.object_id))).toBeNull();
  expect(await s.storage!.head(key(t.object_id))).not.toBeNull();
  expect(await leaseFor(f, other.g)).toMatchObject({ phase: "closing", released_at: null });
}, 60000);
