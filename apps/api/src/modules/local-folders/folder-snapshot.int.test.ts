import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { pairDevice } from "../../testing-workzone";
import { type SnapshotStack, snapshotStack } from "./testing-snapshot";

let f: SnapshotStack, payer: string;
beforeAll(async () => {
  f = await snapshotStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});
it("lists only a qualifying service using an eligible proxy payer, never a login or device slot", async () => {
  const choice = f.selection(),
    route = "/api/v1/local-folders/" + f.folderId + "/destinations";
  expect((await f.owner.request("GET", route)).body).toEqual({ destinations: [] });
  expect((await f.admin.request("GET", route)).status).toBe(404);
  expect((await f.post("snapshots/preflight", choice)).ok).toBe(false);
  await f.seed.query(
    "insert into app.account_pool_accounts (organization_id,provider,kind,label,device_id,slot_id) values ($1,'chatgpt','device_slot','Host slot',$2,$3)",
    [f.organizationId, f.service.deviceId, randomUUID()],
  );
  expect((await f.post("snapshots/preflight", choice)).ok).toBe(false);
  payer = await f.addPayer();
  const targets = (await f.owner.request("GET", route)).body;
  expect(targets).toMatchObject({
    destinations: [
      {
        serviceDeviceId: f.service.deviceId,
        serviceOwnerId: f.ownerId,
        runtime: "codex",
        models: [choice.model],
      },
    ],
  });
  expect(JSON.stringify(targets)).not.toContain(payer);
  const old = await pairDevice(f.stack, f.owner, "Unqualified");
  await f.connect({ host: "service", accountPool: 1, isolatedServer: true }, old.token);
  for (const change of [
    { model: "unknown" },
    { runtime: "claude-code" },
    { revision: 2 },
    { serviceDeviceId: f.deviceId },
    { originDeviceId: randomUUID() },
    { serviceDeviceId: old.deviceId },
    { serviceDeviceId: randomUUID() },
    { folderId: randomUUID() },
    { account: { kind: "device_slot" } },
  ])
    expect((await f.post("snapshots/preflight", { ...choice, ...change })).ok).toBe(false);
  expect((await f.server("snapshots/preflight", choice)).ok).toBe(false);
  expect((await f.post("snapshots/preflight", choice, f.token)).status).toBe(401);
  expect((await f.seed.query("select folder_id from app.local_folder_grants")).rows).toHaveLength(0);
});
it("denies a crossed or revoked confirmation before any reservation, command or upload", async () => {
  const intent = await f.authorize();
  for (const change of [
    { serviceOwnerId: randomUUID() },
    { audienceHash: "a".repeat(64) },
    { payerHash: "b".repeat(64) },
    { targetHash: "d".repeat(64) },
    { originDeviceId: randomUUID() },
    { serviceDeviceId: randomUUID() },
    { revision: 2 },
  ])
    expect((await f.post("snapshots/start", { ...intent, ...change })).ok).toBe(false);
  expect((await f.server("snapshots/start", intent)).ok).toBe(false);
  await f.seed.query("update app.account_pool_accounts set enabled=false where id=$1", [payer]);
  expect((await f.post("snapshots/start", intent)).ok).toBe(false);
  await f.seed.query("update app.account_pool_accounts set enabled=true where id=$1", [payer]);
  expect((await f.seed.query("select * from app.local_folder_leases")).rows).toHaveLength(0);
  expect(f.origin.pending("folder.command")).toHaveLength(0);
});
it("cancels only before the durable dispatch point and fences an old source receipt", async () => {
  const intent = await f.authorize();
  const prep = await f.reserve(intent);
  expect((await f.post("snapshots/start", intent)).status).toBe(200);
  expect((await f.post("snapshots/start", { ...intent, files: 7 })).ok).toBe(false);
  expect((await f.post(prep.route + "dispatch", prep.proof)).ok).toBe(false);
  expect((await f.server(prep.route + "frozen", prep.proof)).ok).toBe(false);
  expect((await f.post(prep.route + "frozen", { ...prep.proof, sha256: "c".repeat(64) })).ok).toBe(false);
  expect((await f.post(prep.route + "cancel", prep.proof)).status).toBe(200);
  expect((await f.post(prep.route + "frozen", prep.proof)).ok).toBe(false);
  const [released] = (
    await f.seed.query("select phase,dispatched_at,origin_released_at from app.local_folder_leases")
  ).rows;
  expect(released).toEqual({ phase: "released", dispatched_at: null, origin_released_at: null });
  expect(f.host.pending("folder.command")).toHaveLength(0);
  const release = await f.origin.command("folder.command");
  expect(release.payload).toMatchObject({ action: "release", generation: prep.generation });
  expect((await f.post("snapshots/start", await f.authorize())).status).toBe(409);
  expect(
    (await f.post("snapshots/" + release.id + "/released", { generation: prep.generation })).status,
  ).toBe(200);
});
it("sends one frozen image, records possible delivery atomically and never clears an ambiguous Stage", async () => {
  const intent = await f.authorize();
  const prep = await f.dispatch(intent);
  expect((await f.post(prep.route + "dispatch", prep.proof)).status).toBe(200);
  expect((await f.post(prep.route + "cancel", prep.proof)).status).toBe(409);
  const { rows } = await f.seed.query(
    "select phase,stage_id,session_id,dispatched_at,released_at from app.local_folder_leases where preparation_id=$1",
    [prep.generation.preparationId],
  );
  expect(rows[0]).toMatchObject({ stage_id: prep.stage.operationId, session_id: null, released_at: null });
  expect(rows[0].dispatched_at).not.toBeNull();
  expect(
    (
      await f.seed.query(
        "select id from app.device_commands where kind='folder.command' and payload->>'action'='stage'",
      )
    ).rows,
  ).toHaveLength(1);
  expect((await f.seed.query("select id from app.work_sessions")).rows).toHaveLength(0);
  expect((await f.post("snapshots/start", await f.authorize())).status).toBe(409);
});
