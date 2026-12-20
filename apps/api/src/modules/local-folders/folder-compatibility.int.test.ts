import { randomUUID } from "node:crypto";
import type { FolderCommand } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eventually, FakeDevice } from "../../testing-device";
import { enqueueFolderCommand } from "./commands";
import { type FolderStack, folderStack } from "./testing";

let f: FolderStack;
beforeAll(async () => {
  f = await folderStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});
const ordinary = () =>
  f.core.db.withTenant(f.tenant, (tx) =>
    f.hub.enqueue(tx, { deviceId: f.deviceId, workSessionId: null, kind: "diff.request", payload: {} }),
  );
async function takeOrdinary(client: FakeDevice, id: string) {
  const cmd = await client.command("diff.request");
  expect(cmd.id).toBe(id);
  client.ack(cmd.id);
  await eventually(
    async () =>
      (await f.seed.query("select 1 from app.device_commands where id=$1 and status='acked'", [id])).rowCount,
  );
}
const link = () => f.hub.folderConnection(f.deviceId);
const service = {
  host: "service" as const,
  modelProxy: 1 as const,
  isolatedServer: true,
  folders: {
    service: {
      version: 1 as const,
      isolated: true as const,
      supervised: true as const,
      proxyOnly: true as const,
      runtimes: ["codex" as const],
    },
  },
};
it("forgets consent on downgrade and requires the original source to confirm again", async () => {
  const first = link()!;
  expect(first.confirmed(f.folderId, 1)).toBe(true);
  const old = await f.connect({ host: "desktop" });
  expect(link()).toBeNull();
  expect(first.current()).toBe(false);
  await takeOrdinary(old, await ordinary());
  expect(old.pending("folder.command")).toEqual([]);
  const again = await f.connect();
  expect(link()?.id).not.toBe(first.id);
  first.confirm(f.folderId, 1);
  expect(link()?.confirmed(f.folderId, 1)).toBe(false);
  expect((await f.post("consent", f.registration)).status).toBe(200);
  expect(link()?.confirmed(f.folderId, 1)).toBe(true);
  await takeOrdinary(again, await ordinary());
}, 30000);
it("rechecks a blocked hydration and queues a private Stop through a service downgrade", async () => {
  const { hub, deviceId, organizationId, ownerId, folderId, core, tenant } = f;
  const initial = await f.connect(service);
  const accepted = link()!;
  const generation = {
    phase: "preparation" as const,
    organizationId,
    ownerId,
    folderId,
    generation: 2,
    preparationId: randomUUID(),
    serviceDeviceId: deviceId,
    originDeviceId: randomUUID(),
  };
  // Timestamps are transaction-scoped. Explicit ids make the ordinary row
  // sort first, so every run blocks before Stop in the very same batch.
  const stop: FolderCommand = {
    action: "stop",
    generation,
    stopId: randomUUID(),
    operationId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  };
  const handler = hub.sessionHandler!;
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const prepare = vi.spyOn(handler, "prepareCommand").mockResolvedValueOnce({});
  const hydrate = vi.spyOn(handler, "hydrateCommand").mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return {};
  });
  const legacy = await FakeDevice.openPaired(f.stack.baseUrl, f.token);
  try {
    // Queue both in the same commit. The old socket has selected Stop before
    // hydration blocks, and must recheck its authority before any send.
    const flush = core.db.withTenant(tenant, async (tx) => {
      const id = await hub.enqueue(tx, {
        id: "00000000-0000-4000-8000-000000000001",
        deviceId,
        workSessionId: null,
        kind: "diff.request",
        payload: {},
      });
      await enqueueFolderCommand(tx, hub, deviceId, stop);
      return id;
    });
    await entered.promise;
    legacy.send({
      type: "hello",
      protocolVersion: 1,
      device: { platform: "linux", host: "service", name: "Legacy" },
      runtimes: [],
      modelProxy: 1,
      folders: { service: { ...service.folders.service, version: 2 } },
    });
    const welcome = await legacy.next((frame) => frame.type === "welcome");
    expect(welcome).not.toHaveProperty("folderLinkId");
    expect(link()).toBeNull();
    expect(accepted.current()).toBe(false);
    resume.resolve();
    await takeOrdinary(legacy, await flush);
    await takeOrdinary(legacy, await ordinary());
    expect(initial.pending("diff.request")).toEqual([]);
    expect(initial.pending("folder.command")).toEqual([]);
    expect(legacy.pending("folder.command")).toEqual([]);
    const condition = async () =>
      (
        await f.seed.query("select status,sent_at,acked_at from app.device_commands where id=$1", [
          stop.operationId,
        ])
      ).rows[0];
    expect(await condition()).toEqual({ status: "pending", sent_at: null, acked_at: null });
    const plain = await f.connect({ host: "service" });
    await takeOrdinary(plain, await ordinary());
    expect(plain.pending("folder.command")).toEqual([]);
    const now = await f.connect(service);
    expect(link()?.id).not.toBe(accepted.id);
    const current = await now.command("folder.command");
    expect(current).toMatchObject({ id: stop.operationId, payload: stop });
    now.ack(current.id);
    await takeOrdinary(now, await ordinary());
    expect(await condition()).toMatchObject({ status: "sent", acked_at: null });
    const recovery = await f.connect({ host: "service", folders: { recovery: 1 } });
    expect((await recovery.command("folder.command")).payload).toEqual(stop);
    expect((await f.seed.query("select count(*)::int as n from app.local_folder_receipts")).rows[0].n).toBe(
      0,
    );
  } finally {
    resume.resolve();
    prepare.mockRestore();
    hydrate.mockRestore();
    await legacy.close();
  }
}, 35000);
it("does not let a failed stale hydration close a command delivered on a replacement link", async () => {
  const old = await f.connect();
  const handler = f.hub.sessionHandler!;
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const prepare = vi.spyOn(handler, "prepareCommand").mockResolvedValueOnce({});
  const hydrate = vi.spyOn(handler, "hydrateCommand").mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    throw Error("Offline read");
  });
  try {
    const original = ordinary();
    await entered.promise;
    const drain = f.hub.requestFlush(f.deviceId);
    const replacement = await f.connect({ host: "desktop" });
    const cmd = await replacement.command("diff.request");
    const state = async () =>
      (await f.seed.query("select status from app.device_commands where id=$1", [cmd.id])).rows[0]?.status;
    await eventually(async () => (await state()) === "sent");
    resume.resolve();
    expect(await original).toBe(cmd.id);
    await drain;
    expect(await state()).toBe("sent");
    replacement.ack(cmd.id);
    await eventually(async () => (await state()) === "acked");
    expect(old.pending("diff.request")).toEqual([]);
    expect(replacement.pending("folder.command")).toEqual([]);
  } finally {
    resume.resolve();
    prepare.mockRestore();
    hydrate.mockRestore();
  }
}, 30000);
it("never restores the folder handshake superseded while the previous listener retires", async () => {
  const { bus } = f.core;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const subscribe = bus.subscribe.bind(bus);
  const hooks = vi.spyOn(bus, "subscribe").mockImplementation(async (channel, listener) => {
    const close = await subscribe(channel, listener);
    if (channel !== "ocw:device:" + f.deviceId) return close;
    return async () => {
      await close();
      entered.resolve();
      await release.promise;
    };
  });
  const stalled = await FakeDevice.openPaired(f.stack.baseUrl, f.token);
  try {
    await f.connect();
    hooks.mockRestore();
    stalled.send({
      type: "hello",
      protocolVersion: 1,
      device: { platform: "linux", host: "desktop", name: "Earlier" },
      runtimes: [],
      folders: { source: { version: 1, write: true } },
    });
    await entered.promise;
    const legacy = await f.connect({ host: "desktop" });
    expect(link()).toBeNull();
    release.resolve();
    await eventually(async () => stalled.closed || stalled.frames.some((v) => v.type === "welcome"));
    expect(stalled.closed).toBe(true);
    expect(stalled.frames.some((v) => v.type === "welcome")).toBe(false);
    expect(link()).toBeNull();
    await takeOrdinary(legacy, await ordinary());
    expect(legacy.pending("folder.command")).toEqual([]);
  } finally {
    release.resolve();
    hooks.mockRestore();
    await stalled.close();
  }
}, 30000);
it("withdraws unsupported capabilities immediately and never upgrades them outside a new hello", async () => {
  const source = await f.connect();
  expect((await f.post("consent", f.registration)).status).toBe(200);
  const captured = link()!;
  expect(captured.confirmed(f.folderId, 1)).toBe(true);
  const report = async (optIn: boolean, folders?: unknown) => {
    source.send({
      type: "capabilities",
      catalogs: [],
      fullAccessOptIn: false,
      browser: { version: 1, optIn },
      ...(folders === undefined ? {} : { folders }),
    });
    await eventually(
      async () =>
        (await f.seed.query("select browser_opt_in from app.devices where id=$1", [f.deviceId])).rows[0]
          ?.browser_opt_in === optIn,
    );
  };
  // Ordinary catalog updates omit the extension and leave the handshake intact.
  await report(true);
  expect(link()?.confirmed(f.folderId, 1)).toBe(true);
  await report(false, { source: { version: 2, write: true } });
  expect(link()).toBeNull();
  expect(captured.current()).toBe(false);
  expect(captured.confirmed(f.folderId, 1)).toBe(false);
  expect(
    (await f.seed.query("select folder_capabilities from app.devices where id=$1", [f.deviceId])).rows[0]
      .folder_capabilities,
  ).toBeNull();
  await report(true, { source: { version: 1, write: true } });
  expect(link()).toBeNull();
  await takeOrdinary(source, await ordinary());
  const fresh = await f.connect();
  expect(link()?.confirmed(f.folderId, 1)).toBe(false);
  await takeOrdinary(fresh, await ordinary());
}, 30000);
it("retains only recovery if the service reports full access or loses its isolation", async () => {
  for (const fullAccessOptIn of [false, true]) {
    const client = await FakeDevice.openPaired(f.stack.baseUrl, f.token);
    try {
      client.send({
        type: "hello",
        protocolVersion: 1,
        device: { platform: "linux", host: "service", name: "Unavailable service" },
        runtimes: [],
        modelProxy: 1,
        isolatedServer: fullAccessOptIn,
        fullAccessOptIn,
        folders: { ...service.folders, recovery: 1 },
      });
      await client.next((frame) => frame.type === "welcome");
      expect(link()?.capabilities).toEqual({ recovery: 1 });
      await takeOrdinary(client, await ordinary());
    } finally {
      await client.close();
    }
  }
  const active = await f.connect({ ...service, folders: { ...service.folders, recovery: 1 } });
  const before = link()!;
  expect(before.capabilities.service).toBeDefined();
  active.send({ type: "capabilities", catalogs: [], fullAccessOptIn: true, isolatedServer: true });
  await eventually(async () => !before.current());
  expect(link()?.capabilities).toEqual({ recovery: 1 });
  await takeOrdinary(active, await ordinary());
}, 30000);
it("continues past a page of incompatible commands sharing one timestamp", async () => {
  const client = await f.connect({ host: "desktop" });
  await f.seed.query(
    `insert into app.device_commands(id,organization_id,device_id,kind,payload,created_at)
 select operation,$1,$2,'folder.command',jsonb_build_object('action','consent','folderId',$3::uuid,'revision',1,'operationId',operation),now()
 from (select uuidv7() operation from generate_series(1,501)) batch`,
    [f.organizationId, f.deviceId, f.folderId],
  );
  await takeOrdinary(client, await ordinary());
  expect(client.pending("folder.command")).toEqual([]);
  const held = await f.seed.query(
    "select count(*)::int as n from app.device_commands where device_id=$1 and kind='folder.command' and status='pending' and sent_at is null",
    [f.deviceId],
  );
  expect(held.rows[0].n).toBe(501);
}, 30000);
