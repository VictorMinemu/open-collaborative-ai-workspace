import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eventually } from "../../testing-device";
import { deviceBarrier, grantSessionActions } from "../../testing-work-session-core";
import { type SnapshotStack, snapshotStack } from "../local-folders/testing-snapshot";

let f: SnapshotStack;
beforeAll(async () => {
  f = await snapshotStack();
}, 240000);
afterAll(async () => {
  await f?.close();
});

it("checks authority again at queue drain, steer, dispatch, restart and ordinary controls", async () => {
  const { execution, start, session, intent } = await f.bind();
  const path = `/api/v1/work-sessions/${session}`;
  const status = async () =>
    (await f.seed.query("select status from app.work_sessions where id=$1", [session])).rows[0].status;
  f.host.ack(start.id);
  f.host.event(session, {
    type: "session.started",
    runtime: "codex",
    runtimeSessionId: randomUUID(),
    model: intent.model,
    permissionMode: "default",
  });
  f.host.event(session, { type: "session.state", status: "idle" });
  await eventually(async () => (await status()) === "idle");
  const admitted = async () => {
    // The drain acknowledges ordered processing even when admission rejects the events themselves.
    const requestId = randomUUID();
    f.host.send({ type: "drain", requestId });
    expect(await f.host.next((frame) => frame.type === "drain.ack" || frame.type === "error")).toEqual({
      type: "drain.ack",
      requestId,
    });
    const { rows } = await f.seed.query(
      `select last_local_seq::text as cursor,
          (select count(*)::int from app.stream_events where stream_id='ws:' || s.id
            and payload->'event'->>'type'='assistant.message') as replies
        from app.work_sessions s where s.id=$1`,
      [session],
    );
    return rows[0];
  };
  const before = await admitted();
  expect(before).toEqual({ cursor: String(f.host.seq), replies: 0 });
  const prompt = (body: string) => f.owner.request("POST", `${path}/prompts`, { body });
  const allowed = await prompt("First prompt");
  expect(allowed.status).toBe(200);
  const frame = await f.host.command("prompt", session);
  expect(frame.payload.folderGeneration).toEqual(execution);
  expect(frame.payload.account).toMatchObject({ kind: "proxy" });
  expect(frame.payload).not.toHaveProperty("browser");
  expect(frame.payload).not.toHaveProperty("sessionTools");
  f.host.ack(frame.id);
  await grantSessionActions(f.admin, f.ownerId, [G.QUEUE]);
  const second = await prompt("Queued");
  expect(second.status).toBe(200);
  const queued = String(second.body!.id);
  await f.seed.query(
    "update app.local_folder_leases set phase='closing',closing_at=now(),stop_id=uuidv7() where preparation_id=$1",
    [execution.preparationId],
  );
  expect((await prompt("Late")).status).toBe(409);
  expect((await f.owner.request("POST", `${path}/prompts/${queued}/steer`, {})).status).toBe(409);
  expect((await f.owner.request("POST", `${path}/interrupt`, {})).status).toBe(409);
  expect((await f.owner.request("PATCH", `${path}/settings`, { permissionMode: "fullAccess" })).status).toBe(
    409,
  );
  f.host.emitTurn(session, { promptId: String(allowed.body!.id), text: "Done" });
  f.host.event(session, { type: "session.state", status: "idle" });
  expect(await admitted()).toEqual(before);
  expect(await status()).toBe("failed");
  expect(f.host.pending("prompt")).toHaveLength(0);
  await f.seed.query("update app.work_sessions set status='completed' where id=$1", [session]);
  expect((await prompt("Unsafe restart")).status).toBe(409);
  expect(f.host.pending("session.start")).toHaveLength(0);
  const rows = await f.seed.query("select status from app.work_prompts where work_session_id=$1 and id=$2", [
    session,
    queued,
  ]);
  expect(["queued", "cancelled"]).toContain(rows.rows[0].status);
}, 90000);

it("refuses a folder generation that closes after preparing its account", async () => {
  const fixture = await snapshotStack();
  const held = Promise.withResolvers<void>();
  try {
    const { execution, start, session, intent } = await fixture.bind();
    const { host, stack, seed } = fixture;
    host.ack(start.id);
    host.event(session, {
      type: "session.started",
      runtime: "codex",
      runtimeSessionId: randomUUID(),
      model: intent.model,
      permissionMode: "default",
    });
    host.event(session, { type: "session.state", status: "idle" });
    await deviceBarrier(host);
    const hub = stack.built.deviceHub;
    const send = hub.withCurrentSocket.bind(hub);
    const entered = Promise.withResolvers<string>();
    const spy = vi.spyOn(hub, "withCurrentSocket").mockImplementation(async (...args) => {
      const cmd = args[3];
      if (cmd?.workSessionId === session && cmd.kind === "prompt" && args[2]) {
        entered.resolve(cmd.id);
        await held.promise;
      }
      return send(...args);
    });
    const request = fixture.owner.request("POST", `/api/v1/work-sessions/${session}/prompts`, {
      body: "Read staged files",
    });
    try {
      const commandId = await Promise.race([
        entered.promise,
        request.then((r) => {
          expect(r.status).toBe(200);
          return entered.promise;
        }),
      ]);
      const changed = await seed.query(
        "update app.local_folder_leases set phase='closing',closing_at=now(),stop_id=uuidv7() where preparation_id=$1 and organization_id=$2",
        [execution.preparationId, execution.organizationId],
      );
      expect(changed.rowCount).toBe(1);
      held.resolve();
      expect((await request).status).toBe(200);
      await eventually(
        async () =>
          (await seed.query("select status from app.device_commands where id=$1", [commandId])).rows[0]
            .status !== "pending",
      );
      await deviceBarrier(host);
      expect(host.frames.some((f) => f.type === "command" && f.id === commandId)).toBe(false);
      expect(
        (
          await seed.query(
            "select status,sent_at,payload ? 'text' as body from app.device_commands where id=$1 and organization_id=$2",
            [commandId, execution.organizationId],
          )
        ).rows,
      ).toEqual([{ status: "failed", sent_at: null, body: false }]);
    } finally {
      held.resolve();
      spy.mockRestore();
      await request;
    }
  } finally {
    await fixture.close();
  }
}, 90000);
