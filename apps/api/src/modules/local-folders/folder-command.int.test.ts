import { createHash, randomUUID } from "node:crypto";
import { FolderCallClaim, type FolderCommand } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eventually, FakeDevice } from "../../testing-device";
import { pairDevice } from "../../testing-workzone";
import { enqueueFolderCommand, queueFolderCall } from "./commands";
import { type FolderStack, folderStack } from "./testing";

let f: FolderStack;
beforeAll(async () => {
  f = await folderStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});
const marker = "private-note.txt";
const send = () =>
  f.core.db.withTenant(f.tenant, (tx) =>
    queueFolderCall(tx, f.services, {
      kind: "read",
      agentId: f.agentId,
      eventId: f.eventId,
      call: { op: "read", folderId: f.folderId, path: marker },
      revision: 1,
    }),
  );
function link() {
  return f.hub.folderConnection(f.deviceId)!.id;
}
const path = (id: string) => "operations/" + id;
it("delivers only after commit and rejects competing, stale-link and wrong-device claims", async () => {
  const { core, tenant, services, agentId, eventId, folderId, origin, seed, post, token } = f;
  await expect(
    core.db.withTenant(tenant, async (tx) => {
      const result = await queueFolderCall(tx, services, {
        kind: "read",
        agentId,
        eventId,
        call: { op: "read", folderId, path: marker },
        revision: 1,
      });
      expect(result).toBeTruthy();
      expect(origin.pending("folder.command")).toEqual([]);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect((await seed.query("select count(*)::int as n from app.local_folder_operations")).rows[0].n).toBe(0);
  const id = await send();
  expect(id).toBeTruthy();
  const cmd = await origin.command("folder.command");
  expect(cmd.payload).toEqual({ action: "read", operationId: id, folderId, revision: 1 });
  expect(JSON.stringify(cmd)).not.toContain(marker);
  const route = path(cmd.id);
  expect((await post(route + "/claim", { linkId: link() }, token)).status).toBe(401);
  expect((await post(route + "/claim", { linkId: randomUUID() })).status).toBe(404);
  const other = await pairDevice(f.stack, f.owner, "Other");
  await f.connect(undefined, other.token);
  const wrong = await FakeDevice.exchange(f.stack.baseUrl, other.token);
  expect(
    (await post(route + "/claim", { linkId: f.hub.folderConnection(other.deviceId)!.id }, wrong)).status,
  ).toBe(404);
  const linkId = link();
  const claims = await Promise.all([post(route + "/claim", { linkId }), post(route + "/claim", { linkId })]);
  expect(claims.map((c) => c.status).sort()).toEqual([200, 404]);
  const claim = FolderCallClaim.parse(await claims.find((c) => c.ok)!.json());
  expect(claim).toMatchObject({ agentId, eventId, folderId, call: { path: marker } });
  const permit = { actionHash: claim.actionHash, nonce: claim.nonce, revision: claim.revision };
  expect((await post(route + "/permit", { linkId, permit })).status).toBe(404);
  const result = {
    kind: "read",
    text: "safe",
    path: marker,
    sha256: createHash("sha256").update("safe").digest("hex"),
  };
  expect(
    (await post(route + "/result", { linkId, permit, result: { ...result, text: "changed" } })).status,
  ).toBe(404);
  expect((await post(route + "/result", { linkId, permit, result })).status).toBe(200);
  expect((await post(route + "/result", { linkId, permit, result })).status).toBe(200);
  expect(
    (await post(route + "/result", { linkId, permit, result: { kind: "refused", code: "io" } })).status,
  ).toBe(404);
  origin.ack(cmd.id, false, "/synthetic/secret/" + marker);
  const row = await eventually(
    async () =>
      (
        await seed.query(
          "select status,error,payload from app.device_commands where id=$1 and status='failed'",
          [id],
        )
      ).rows[0],
  );
  expect(row.error).toBe("folder_unavailable");
  expect(JSON.stringify(row)).not.toContain(marker);
  expect(
    (
      await seed.query("select count(*)::int as n from app.stream_events where payload::text like $1", [
        "%" + marker + "%",
      ])
    ).rows[0].n,
  ).toBe(0);
});
it("suppresses stopped operations and never discloses data after an audience change", async () => {
  const id = await send();
  expect(id).toBeTruthy();
  const linkId = link();
  const cmd = await f.origin.command("folder.command");
  const claim = FolderCallClaim.parse(await (await f.post(path(cmd.id) + "/claim", { linkId })).json());
  const { actionHash, nonce, revision } = claim;
  await f.seed.query("update app.agent_turns set stopped_at=now() where event_id=$1", [f.eventId]);
  expect(
    (
      await f.post(path(cmd.id) + "/result", {
        linkId,
        permit: { actionHash, nonce, revision },
        result: { kind: "refused", code: "busy" },
      })
    ).status,
  ).toBe(404);
  expect(await send()).toBeNull();
  f.origin.ack(cmd.id);
});
it("does not send stale hydrated commands to a replacement, withholds incompatible cleanup on replay and resumes on upgrade", async () => {
  const { hub, tenant, deviceId, connect, core, organizationId, ownerId, folderId } = f;
  const handler = hub.sessionHandler!;
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const pre = vi.spyOn(handler, "prepareCommand").mockResolvedValueOnce({});
  const hydrate = vi.spyOn(handler, "hydrateCommand").mockImplementationOnce(async () => {
    entered.resolve();
    await resume.promise;
    return {};
  });
  const generation = {
    phase: "preparation" as const,
    organizationId,
    ownerId,
    folderId,
    originDeviceId: randomUUID(),
    serviceDeviceId: deviceId,
    preparationId: randomUUID(),
    generation: 1,
  };
  const enqueue = (v: FolderCommand) =>
    core.db.withTenant(tenant, (tx) => enqueueFolderCommand(tx, hub, deviceId, v));
  const ordinary = () =>
    core.db.withTenant(tenant, (tx) =>
      hub.enqueue(tx, { deviceId, workSessionId: null, kind: "diff.request", payload: {} }),
    );
  const oldId = link();
  try {
    const first = ordinary();
    await entered.promise;
    const legacy = await connect({ host: "desktop" });
    resume.resolve();
    const replay = await legacy.command("diff.request");
    expect(replay.id).toBe(await first);
    legacy.ack(replay.id);
    expect(f.origin.pending("diff.request")).toEqual([]);
    expect(hub.folderConnection(deviceId)).toBeNull();
    const stop: FolderCommand = {
      action: "stop",
      generation,
      stopId: randomUUID(),
      operationId: randomUUID(),
    };
    await enqueue(stop);
    const release: FolderCommand = { action: "release", generation, operationId: randomUUID() };
    await enqueue(release);
    await ordinary();
    await legacy.command("diff.request");
    expect(legacy.pending("folder.command")).toEqual([]);
    const opts = {
      host: "service" as const,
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
    const next = await connect(opts);
    expect(link()).not.toBe(oldId);
    expect((await next.command("folder.command")).payload).toEqual(stop);
    expect((await next.command("folder.command")).payload).toEqual(release);
    const down = await connect({ host: "service" });
    await ordinary();
    await down.command("diff.request");
    expect(down.pending("folder.command")).toEqual([]);
    const last = await connect(opts);
    for (const expected of [stop, release]) {
      const actual = await last.command("folder.command");
      expect(actual.payload).toEqual(expected);
      last.ack(actual.id);
    }
    expect((await f.seed.query("select count(*)::int as n from app.local_folder_receipts")).rows[0].n).toBe(
      0,
    );
  } finally {
    resume.resolve();
    pre.mockRestore();
    hydrate.mockRestore();
  }
}, 30000);
