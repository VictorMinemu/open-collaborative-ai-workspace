import { randomUUID } from "node:crypto";
import { FOLDER_LIMITS, FolderExecutionPermit, WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { grantSessionActions } from "../../testing-work-session-core";
import { settled, shareDevice } from "../../testing-workzone";
import { WorkSessionService } from "../work-session";
import { type SnapshotStack, snapshotStack } from "./testing-snapshot";
import { leaseFor, ownerClose, proofFor, registerRoot, stopFor, stopPath } from "./testing-stop";

let f: SnapshotStack;
beforeAll(async () => {
  f = await snapshotStack({ shared: true });
  await grantSessionActions(f.admin, f.ownerId, [G.QUEUE]);
}, 240000);
afterAll(async () => {
  await f?.close();
});
async function bind(bot = false) {
  const { folderId } = await registerRoot(f, bot);
  return f.bind(f.selection({ folderId }));
}
it("closes before Stop, cancels outstanding starts, prompts and approvals and authenticates only the matching service proof", async () => {
  const { execution: g, session, start, generation: p } = await f.bind();
  const prompt = await f.owner.request("POST", "/api/v1/work-sessions/" + session + "/prompts", {
    body: "Synthetic text",
  });
  expect(prompt.status).toBe(200);
  const path = "execution/" + session + "/renew";
  const renewed = await f.server(path, { generation: g });
  expect(renewed.status).toBe(200);
  const permit = FolderExecutionPermit.parse(await renewed.json());
  expect(permit.generation).toEqual(g);
  const contact = new Date((await leaseFor(f, g)).last_contact_at).getTime();
  expect(Date.parse(permit.deadline) - contact).toBe(FOLDER_LIMITS.executionMs - 2000);
  expect((await f.server("execution/" + session + "/grant", { generation: g })).status).toBe(404);
  const replay = await f.server("execution/" + start.id + "/grant", { generation: g });
  expect(replay.ok).toBe(true);
  expect(FolderExecutionPermit.parse(await replay.json()).deadline).toBe(permit.deadline);
  expect((await ownerClose(f, g, "discard", f.operator.client)).status).toBe(404);
  expect((await ownerClose(f, p, "discard")).status).toBe(404);
  expect((await ownerClose(f, g)).status).toBe(200);
  const cmd = await stopFor(f, g);
  expect((await f.server(path, { generation: g })).status).toBe(404);
  f.host.ack(start.id);
  f.host.ack(cmd.operationId);
  expect((await ownerClose(f, g)).status).toBe(200);
  const row = await leaseFor(f, g);
  expect(row).toMatchObject({
    phase: "closing",
    stop_id: cmd.stopId,
    disposition: "waiting",
    released_at: null,
  });
  expect(
    (await f.seed.query("select status from app.work_prompts where work_session_id=$1", [session])).rows,
  ).toEqual([{ status: "cancelled" }]);
  expect(
    (await f.seed.query("select status,error from app.device_commands where id=$1", [start.id])).rows[0],
  ).toEqual({ status: "failed", error: "folder_closed" });
  const proof = await proofFor(f, g, cmd.stopId);
  const target = stopPath(cmd.stopId) + "stopped";
  expect((await f.post(target, proof)).ok).toBe(false);
  for (const change of [
    { ...proof, evidence: { ...proof.evidence, highWater: g.generation + 1 } },
    { ...proof, evidence: { ...proof.evidence, state: "partial" } },
    { ...proof, signature: Buffer.alloc(64).toString("base64") },
  ]) {
    expect((await f.server(target, change)).ok).toBe(false);
  }
  expect((await f.server(stopPath(randomUUID()) + "stopped", proof)).ok).toBe(false);
  expect((await f.server(target, proof)).status).toBe(200);
  expect((await f.server(target, proof)).status).toBe(200);
  expect(await leaseFor(f, g)).toMatchObject({ phase: "stopped", released_at: null });
  expect((await f.post("snapshots/start", await f.authorize())).status).toBe(409);
  // End the synthetic generation explicitly after proving Stop alone held it.
  expect((await ownerClose(f, g, "discard")).status).toBe(200);
  expect(await leaseFor(f, g)).toMatchObject({ phase: "released", disposition: "discarded" });
}, 60000);
it("serializes a preparation-only closure with Stage and denies staging once a Stop might have been delivered", async () => {
  const { folderId } = await registerRoot(f);
  const intent = await f.authorize(f.selection({ folderId }));
  const { generation: g, stage } = await f.dispatch(intent);
  expect((await ownerClose(f, g)).status).toBe(200);
  const cmd = await stopFor(f, g);
  expect((await f.server("stages/" + stage.operationId + "/grant", { generation: g })).ok).toBe(false);
  expect(
    (
      await f.server(stopPath(cmd.stopId) + "grant", {
        generation: { ...g, phase: "execution", sessionId: randomUUID() },
      })
    ).ok,
  ).toBe(false);
  const proof = await proofFor(f, g, cmd.stopId, "partial");
  expect((await f.server(stopPath(cmd.stopId) + "stopped", proof)).status).toBe(200);
  expect(await leaseFor(f, g)).toMatchObject({ phase: "stopped", session_id: null, released_at: null });
  expect((await ownerClose(f, g, "discard")).status).toBe(200);
  expect(await leaseFor(f, g)).toMatchObject({ phase: "released", disposition: "discarded" });
}, 60000);
it("archives without discarding, leaves bot-only withdrawal independent and fences refused renewals after expiry", async () => {
  const { execution: g, session } = await bind(true);
  const route = "execution/" + session + "/renew";
  const reduced = await f.owner.request("PATCH", "/api/v1/local-folders/" + g.folderId, {
    revision: 1,
    agentId: f.agentId,
    rights: null,
  });
  expect(reduced.status).toBe(200);
  expect((await f.server(route, { generation: g })).status).toBe(200);
  const archived = await f.owner.request("POST", "/api/v1/work-sessions/" + session + "/archive", {});
  expect(archived.status).toBe(200);
  const cmd = await stopFor(f, g);
  expect(await leaseFor(f, g)).toMatchObject({ phase: "closing", stop_id: cmd.stopId, discarded_by: null });
  const next = await bind();
  await f.seed.query(
    "update app.local_folder_leases set last_contact_at=now()-interval '4 minutes' where session_id=$1",
    [next.session],
  );
  expect(
    (await f.server("execution/" + next.session + "/renew", { generation: next.execution })).status,
  ).toBe(404);
  await stopFor(f, next.execution);
  expect(await leaseFor(f, next.execution)).toMatchObject({ phase: "closing", released_at: null });
}, 60000);
it("routes a failed command and a terminal status through generation closure", async () => {
  const first = await bind();
  f.host.ack(first.start.id, false, "folder_unavailable");
  const firstStop = await stopFor(f, first.execution);
  const second = await bind();
  f.host.ack(second.start.id);
  f.host.event(second.session, { type: "session.state", status: "completed" });
  const secondStop = await stopFor(f, second.execution);
  expect(f.host.pending("session.stop")).toHaveLength(0);
  // Both closures still reserve return space. Only release it after proving
  // that neither terminal event grants an implicit discard.
  for (const cmd of [firstStop, secondStop]) {
    const { generation: g, stopId } = cmd;
    expect(await leaseFor(f, g)).toMatchObject({ phase: "closing", discarded_by: null, released_at: null });
    const proof = await proofFor(f, g, stopId);
    expect((await f.server(stopPath(stopId) + "stopped", proof)).status).toBe(200);
    expect(await leaseFor(f, g)).toMatchObject({ phase: "stopped", released_at: null });
    expect((await ownerClose(f, g, "discard")).status).toBe(200);
    expect(await leaseFor(f, g)).toMatchObject({ phase: "released", disposition: "discarded" });
  }
}, 60000);
it("expires pending authorizations and refuses delayed ready and approval frames", async () => {
  const { execution: g, session, start } = await bind();
  f.host.ack(start.id);
  const path = "/api/v1/work-sessions/" + session;
  const prompt = await f.owner.request("POST", path + "/prompts", { body: "Review a change" });
  expect(prompt.status).toBe(200);
  const cmd = await f.host.command("prompt", session);
  f.host.ack(cmd.id);
  f.host.event(session, { type: "prompt.started", promptId: prompt.body!.id });
  const approvalId = randomUUID();
  f.host.emitApproval(session, { approvalId, tool: "Edit", paths: ["example.txt"] });
  const status = async () =>
    (await f.seed.query("select status from app.work_approvals where id=$1", [approvalId])).rows[0]?.status;
  await eventually(async () => (await status()) === "pending");
  expect((await ownerClose(f, g)).status).toBe(200);
  await stopFor(f, g);
  expect(await status()).toBe("expired");
  f.host.event(session, { type: "session.state", status: "idle" });
  expect(
    (await f.owner.request("POST", path + "/approvals/" + approvalId, { decision: "once" })).status,
  ).toBe(409);
  expect(f.host.pending("approval.resolve")).toHaveLength(0);
  expect(await leaseFor(f, g)).toMatchObject({ phase: "closing", released_at: null, discarded_by: null });
}, 60000);
it("closes an unbound rejected Stage and a separate offline preparation without guessing a session", async () => {
  // A stale offline callback for the currently connected service must do nothing.
  // Use an independent link so that reconnecting cannot disturb another case.
  const offline = await snapshotStack({ shared: true });
  try {
    await offline.addPayer();
    const { folderId } = await registerRoot(offline);
    const first = await offline.dispatch(await offline.authorize(offline.selection({ folderId })));
    offline.host.ack(first.stage.operationId, false, "service not available");
    await stopFor(offline, first.generation);
    const second = await offline.dispatch(
      await offline.authorize(offline.selection({ folderId: (await registerRoot(offline)).folderId })),
    );
    const { execution } = await offline.bind(
      offline.selection({ folderId: (await registerRoot(offline)).folderId }),
    );
    const device = {
      deviceId: offline.service.deviceId,
      ownerUserId: offline.operator.userId,
      organizationId: offline.organizationId,
    };
    await offline.hub.sessionHandler!.onOffline(device);
    const pending = [second.generation, execution];
    for (const g of pending) expect((await leaseFor(offline, g)).stop_id).toBeNull();
    await offline.host.close();
    await eventually(async () => {
      const leases = await Promise.all(pending.map((g) => leaseFor(offline, g)));
      return leases.every((row) => row.phase === "closing" && row.stop_id);
    }, offline.hub.offlineGraceMs + 8000);
    const recovery = await offline.connectService();
    for (const g of pending) {
      const stop = await stopFor({ ...offline, host: recovery }, g);
      expect(await leaseFor(offline, g)).toMatchObject({
        phase: "closing",
        stop_id: stop.stopId,
        released_at: null,
        discarded_by: null,
      });
    }
    expect(offline.host.pending("session.stop")).toHaveLength(0);
    expect(recovery.pending("session.stop")).toHaveLength(0);
  } finally {
    await offline.close();
  }
}, 60000);
it("closes a single locked row when reauthorization finds a revoked creator", async () => {
  const { execution: g, session } = await bind();
  const handler = f.hub.sessionHandler;
  if (!(handler instanceof WorkSessionService)) throw Error("Missing session handler");
  await f.seed.query(
    "update app.device_grants set revoked_at=now(),revoked_by=$3 where device_id=$1 and principal_id=$2",
    [f.service.deviceId, f.ownerId, f.operator.userId],
  );
  await f.core.db.withTenant({ organizationId: f.organizationId, userId: null }, async (tx) => {
    const row = await handler.lock(tx, session);
    if (!row) throw Error("Missing session");
    await handler.reauthorize(tx, row, "access_changed", undefined, f.operator.userId);
  });
  await stopFor(f, g);
  expect(await leaseFor(f, g)).toMatchObject({
    phase: "closing",
    released_at: null,
    stop_reason: "access_loss",
  });
  expect(f.host.pending("session.stop")).toHaveLength(0);
  await shareDevice(f.operator.client, f.service.deviceId, f.ownerId);
  await settled(f.stack);
}, 60000);
it("uses one denial sweep for active human sessions, without ordinary session.stop or a release", async () => {
  const a = await bind(),
    b = await bind();
  const res = await f.operator.client.request(
    "DELETE",
    "/api/v1/devices/" + f.service.deviceId + "/grants/user/" + f.ownerId,
  );
  expect(res.status).toBe(200);
  await settled(f.stack);
  for (const { execution: g } of [a, b]) {
    await eventually(async () => (await leaseFor(f, g)).phase === "closing");
    await stopFor(f, g);
    expect(await leaseFor(f, g)).toMatchObject({ released_at: null, discarded_by: null });
  }
  expect(f.host.pending("session.stop")).toHaveLength(0);
}, 60000);
