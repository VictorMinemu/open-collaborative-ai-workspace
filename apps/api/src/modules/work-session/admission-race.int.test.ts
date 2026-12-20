import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { setupAdmin } from "../../testing-dictation";
import { deviceBarrier, workSessionCore } from "../../testing-work-session-core";
import { grantWorkHost, invite, settled, shareDevice } from "../../testing-workzone";

let stack: TestStack;
let core: Awaited<ReturnType<typeof workSessionCore>>;
let su: pg.Client;
const sessions = "/api/v1/work-sessions";

beforeAll(async () => {
  stack = await startTestStack();
  const { client } = await setupAdmin(stack);
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  await su.query("set lock_timeout='2s'");
  const host = await invite(stack, client, "host@example.test", "Host", "developer");
  core = await workSessionCore(stack, client, su, host.client);
  await shareDevice(host.client, core.deviceId, core.requester.userId);
}, 180_000);

afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

function gate() {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: resume.resolve,
    pause() {
      entered.resolve();
      return resume.promise;
    },
  };
}

const input = () => ({
  projectId: core.projectId,
  runtime: "claude-code",
  operationId: randomUUID(),
  title: randomUUID(),
  prompt: randomUUID(),
  visibility: { kind: "project" },
});

async function draft() {
  const body = input();
  const response = await core.requester.client.request("POST", sessions, body);
  expect(response.status).toBe(202);
  const requestId = String(response.body!.requestId);
  const id = String(response.body!.sessionId);
  return {
    id,
    body,
    accept: () =>
      core.host.client.request("POST", `/api/v1/work-admissions/${requestId}/decision`, {
        decision: "accept",
        expectedRevision: 1,
      }),
  };
}

async function receipt(id: string, kind = "session.start") {
  const { rows } = await su.query(
    `select id,status,error,sent_at,acked_at,payload ? 'text' as has_text
     from app.device_commands where work_session_id=$1 and kind=$2`,
    [id, kind],
  );
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0];
}

async function unsent(id: string, kind = "session.start") {
  const stored = await eventually(async () => {
    const row = await receipt(id, kind);
    return row && row.status !== "pending" && row;
  });
  await settled(stack, core.organizationId);
  await deviceBarrier(core.device);
  expect(stored).toMatchObject({ status: "failed", error: "access_revoked", sent_at: null, has_text: false });
  expect(core.device.frames.some((f) => f.type === "command" && f.sessionId === id && f.kind === kind)).toBe(
    false,
  );
}

it.each(["owner", "generation"] as const)("checks a changed %s before activation", async (change) => {
  const { id, accept } = await draft();
  const audit = stack.built.core.audit;
  const record = audit.record.bind(audit);
  const hold = gate();
  const spy = vi.spyOn(audit, "record").mockImplementation(async (tx, event) => {
    await record(tx, event);
    if (event.sessionId === id && event.action === "work_admission.promoting") await hold.pause();
  });
  const result = accept();
  const changeDevice = (restore: boolean) =>
    change === "generation"
      ? su.query("update app.devices set key_generation=key_generation+$2 where id=$1", [
          core.deviceId,
          restore ? -1 : 1,
        ])
      : su.query("update app.devices set owner_user_id=$2 where id=$1", [
          core.deviceId,
          restore ? core.host.userId : core.teammate.userId,
        ]);
  let changed = false;
  try {
    await hold.entered;
    await changeDevice(false);
    changed = true;
    hold.release();
    expect((await result).status).toBe(200);
    const { rows } = await su.query(
      `select state,intent is null as erased,
      not exists(select from app.work_sessions where id=$1) as absent
      from app.work_session_admissions where session_id=$1`,
      [id],
    );
    expect(rows).toEqual([{ state: "failed", erased: true, absent: true }]);
    expect(await receipt(id)).toBeUndefined();
  } finally {
    hold.release();
    spy.mockRestore();
    if (changed) await changeDevice(true);
    await core.device.close();
    core.device = await FakeDevice.connect(stack.baseUrl, core.token, undefined, { steer: 1 });
  }
});

it("withdrawal wins after hydration", async () => {
  const { id, accept } = await draft();
  const handler = stack.built.deviceHub.sessionHandler!;
  const hydrate = handler.hydrateCommand!.bind(handler);
  const hold = gate();
  const spy = vi.spyOn(handler, "hydrateCommand").mockImplementation(async (...args) => {
    const payload = await hydrate(...args);
    if (args[1].workSessionId === id && args[1].kind === "session.start") await hold.pause();
    return payload;
  });
  const result = accept();
  try {
    await hold.entered;
    // A separate connection must be free to commit during private preparation.
    expect(
      (await su.query("update app.work_session_admissions set revision=revision+1 where session_id=$1", [id]))
        .rowCount,
    ).toBe(1);
    hold.release();
    expect((await result).status).toBe(200);
    await unsent(id);
  } finally {
    hold.release();
    spy.mockRestore();
  }
});

it.each(["membership", "cap", "project"] as const)(
  "rechecks %s at final authenticated send",
  async (change) => {
    const { id, accept } = await draft();
    const hub = stack.built.deviceHub;
    const send = hub.withCurrentSocket.bind(hub);
    const hold = gate();
    const spy = vi.spyOn(hub, "withCurrentSocket").mockImplementation(async (...args) => {
      if (args[3]?.workSessionId === id && args[3].kind === "session.start") await hold.pause();
      return send(...args);
    });
    const alter = (restore: boolean) => {
      const stamp = restore ? null : new Date();
      if (change === "membership")
        return su.query(
          "update app.org_members set deactivated_at=$3 where organization_id=$1 and user_id=$2",
          [core.organizationId, core.requester.userId, stamp],
        );
      if (change === "cap")
        return su.query("update app.device_grants set max_mode=$3 where device_id=$1 and principal_id=$2", [
          core.deviceId,
          core.requester.userId,
          restore ? "default" : "plan",
        ]);
      return su.query("update app.projects set removed_at=$2 where id=$1", [core.projectId, stamp]);
    };
    const result = accept();
    try {
      await hold.entered;
      expect((await alter(false)).rowCount).toBe(1);
      hold.release();
      expect((await result).status).toBe(200);
      await unsent(id);
    } finally {
      hold.release();
      spy.mockRestore();
      await alter(true);
    }
  },
);

async function launch(id: string) {
  const command = await core.device.command("session.start", id);
  core.device.ack(command.id);
  core.device.event(id, { type: "session.started", runtime: "claude-code", runtimeSessionId: randomUUID() });
  core.device.event(id, { type: "session.state", status: "idle" });
  return command;
}

it("retains a delivered launch but refuses the first prompt after the selected grant is revoked", async () => {
  const grant = await grantWorkHost(stack, core.host.client, {
    deviceId: core.deviceId,
    projectId: core.projectId,
    runtime: "claude-code",
    maxMode: "default",
  });
  const body = input();
  const response = await core.requester.client.request("POST", sessions, body);
  expect(response.status).toBe(200);
  const id = String(response.body!.id);
  const hub = stack.built.deviceHub;
  const send = hub.withCurrentSocket.bind(hub);
  const hold = gate();
  const spy = vi.spyOn(hub, "withCurrentSocket").mockImplementation(async (...args) => {
    if (args[3]?.workSessionId === id && args[3].kind === "prompt") await hold.pause();
    return send(...args);
  });
  try {
    const started = await launch(id);
    await hold.entered;
    expect(
      (
        await su.query(
          "update app.work_host_grants set revision=revision+1, revoked_at=clock_timestamp() where id=$1",
          [grant.id],
        )
      ).rowCount,
    ).toBe(1);
    hold.release();
    await unsent(id, "prompt");
    expect(await receipt(id)).toMatchObject({ id: started.id, status: "acked" });
    expect(JSON.stringify(core.device.frames).includes(body.prompt)).toBe(false);
  } finally {
    hold.release();
    spy.mockRestore();
  }
});

it("parks a sent prompt across revocation and accepts its real receipt once", async () => {
  const { id, accept } = await draft();
  expect((await accept()).status).toBe(200);
  await launch(id);
  const issued = await core.device.command("prompt", id);
  await eventually(async () => (await receipt(id, "prompt"))?.status === "sent");
  const reconnect = async () => {
    await core.device.close();
    core.device = await FakeDevice.connect(stack.baseUrl, core.token, [id], { steer: 1 });
    await deviceBarrier(core.device);
  };
  await su.query(
    "update app.org_members set deactivated_at=clock_timestamp() where organization_id=$1 and user_id=$2",
    [core.organizationId, core.requester.userId],
  );
  try {
    await reconnect();
    expect(core.device.pending("prompt")).toHaveLength(0);
    expect(await receipt(id, "prompt")).toMatchObject({
      id: issued.id,
      status: "sent",
      acked_at: null,
      error: "access_revoked",
    });
  } finally {
    await su.query("update app.org_members set deactivated_at=null where organization_id=$1 and user_id=$2", [
      core.organizationId,
      core.requester.userId,
    ]);
  }
  await reconnect();
  expect(core.device.pending("prompt")).toHaveLength(0);
  core.device.ack(issued.id);
  core.device.ack(issued.id, false, "duplicate");
  await deviceBarrier(core.device);
  expect(await receipt(id, "prompt")).toMatchObject({ id: issued.id, status: "acked", error: null });
});

it("keeps relay metadata private to the bound command in the system transaction", async () => {
  const { id, accept } = await draft();
  expect((await accept()).status).toBe(200);
  const cmd = await core.device.command("session.start", id);
  const lookup = (organizationId: string, userId: string | null, deviceId = core.deviceId) =>
    stack.built.core.db.withTenant(
      { organizationId, userId },
      async (tx) =>
        (await tx.execute(sql`select * from app.work_command_admission(${deviceId}::uuid,${cmd.id}::uuid)`))
          .rows,
    );
  expect(await lookup(core.foreignOrg, null)).toEqual([]);
  expect(await lookup(core.organizationId, null, randomUUID())).toEqual([]);
  for (const member of [core.host.userId, core.requester.userId, core.teammate.userId])
    expect(await lookup(core.organizationId, member)).toEqual([]);
  const rows = await lookup(core.organizationId, null);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ revision: 4, eligible: true });
  expect(rows[0]).not.toHaveProperty("intent");
  expect(rows[0]).not.toHaveProperty("fingerprint");
  core.device.ack(cmd.id, false, "not started");
  await deviceBarrier(core.device);
});

it("allows a clean next request and its single first turn", async () => {
  const { id, body, accept } = await draft();
  expect((await accept()).status).toBe(200);
  await launch(id);
  const first = await core.device.command("prompt", id);
  expect(first.payload.text === body.prompt).toBe(true);
  core.device.ack(first.id);
  core.device.emitTurn(id, { promptId: String(first.payload.promptId), text: "Done" });
  const diff = await core.device.command("diff.request", id);
  core.device.ack(diff.id);
  await deviceBarrier(core.device);
  expect(await receipt(id, "prompt")).toMatchObject({ id: first.id, status: "acked" });
});
