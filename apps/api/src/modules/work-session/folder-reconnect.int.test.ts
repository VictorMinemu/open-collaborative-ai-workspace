import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eventually } from "../../testing-device";
import { type SnapshotStack, snapshotStack } from "../local-folders/testing-snapshot";
import { leaseFor, registerRoot, stopFor } from "../local-folders/testing-stop";

let f: SnapshotStack;
let binding: Awaited<ReturnType<SnapshotStack["bind"]>>;
beforeAll(async () => {
  f = await snapshotStack({ shared: true });
  binding = await f.bind();
}, 240000);
afterAll(async () => {
  vi.restoreAllMocks();
  await f?.close();
});

it("exposes the path-free preparation and matching binding only to the sending member", async () => {
  const { execution: g, session, project, intent } = binding;
  const path = "/api/v1/local-folders/sessions";
  const mine = await f.owner.request("GET", path);
  expect(mine.status).toBe(200);
  expect(mine.body).toMatchObject({
    sessions: [
      {
        sessionId: session,
        originDeviceId: f.deviceId,
        serviceDeviceId: f.service.deviceId,
        startId: intent.startId,
        folderId: f.folderId,
        generation: g.generation,
        phase: "executing",
        preparationId: g.preparationId,
        disposition: "waiting",
      },
    ],
  });
  for (const secret of [intent.targetHash, intent.consentHash, intent.payerHash, project])
    expect(JSON.stringify(mine.body)).not.toContain(secret);
  for (const viewer of [f.operator.client, f.admin])
    expect((await viewer.request("GET", path)).body).toEqual({ sessions: [] });
});

it("reconnects on a downgraded daemon without issuing a credential, substituting a login or resending the start", async () => {
  const { session, start } = binding;
  await eventually(
    async () =>
      (await f.seed.query("select status from app.device_commands where id=$1", [start.id])).rows[0]
        .status === "sent",
  );
  const { folderId } = await registerRoot(f);
  const unbound = await f.dispatch(await f.authorize(f.selection({ folderId })));
  await f.host.close();
  const mint = vi.spyOn(f.core.identity, "signModelProxyToken");
  const open = vi.spyOn(f.core.secrets, "revealSealed");
  const old = await f.connect({ host: "service", accountPool: 1 }, f.service.token);
  await eventually(
    async () =>
      (await f.seed.query("select status from app.device_commands where id=$1", [start.id])).rows[0]
        .status === "failed",
  );
  expect(old.pending("session.start")).toHaveLength(0);
  expect(old.pending("prompt")).toHaveLength(0);
  expect(mint).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  const r = await f.owner.request("POST", `/api/v1/work-sessions/${session}/prompts`, {
    body: "No fallback",
  });
  expect(r.status).toBe(409);
  expect(
    (await f.seed.query("select error from app.device_commands where id=$1", [start.id])).rows[0].error,
  ).toBe("folder_closed");
  expect(
    (await f.seed.query("select released_at from app.local_folder_leases where session_id=$1", [session]))
      .rows[0].released_at,
  ).toBeNull();
  const closed = await leaseFor(f, unbound.generation);
  expect(closed).toMatchObject({ phase: "closing", session_id: null, released_at: null, discarded_by: null });
  expect(old.pending("folder.command")).toEqual([]);
  const recovery = await f.connect({ host: "service", folders: { recovery: 1 } }, f.service.token);
  const stop = await stopFor({ ...f, host: recovery }, unbound.generation);
  expect(stop.stopId).toBe(closed.stop_id);
  expect(recovery.pending("folder.command").some((cmd) => cmd.id === unbound.stage.operationId)).toBe(false);
}, 60000);
