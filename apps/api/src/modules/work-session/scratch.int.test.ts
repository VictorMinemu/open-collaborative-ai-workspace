import { randomUUID } from "node:crypto";
import { ProjectList, scratchLocalId, WorkSession } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { eventually, FakeDevice } from "../../testing-device";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { errorCode, invite, pairDevice } from "../../testing-workzone";

let stack: TestStack, su: pg.Client, admin: TestClient, ana: TestClient, mia: TestClient, leo: TestClient;
let org: string, anaId: string, team: string, device: FakeDevice, deviceId: string, token: string;
const service = {
  codexLoggedIn: true,
  host: "service" as const,
  projectCreate: { version: 1 as const, root: true, clone: false },
  scratch: true,
};
const open = async () => {
  device = await FakeDevice.connect(stack.baseUrl, token, undefined, service);
  await eventually(
    async () =>
      (await su.query("select status from app.devices where id=$1", [deviceId])).rows[0].status === "online",
  );
};
const start = (as = ana, extra: Record<string, unknown> = {}) =>
  as.request("POST", "/api/v1/work-sessions", { scratch: { deviceId }, ...extra });
const convert = (who: TestClient, id: string, name = "First notes") =>
  who.request("POST", "/api/v1/work-sessions/" + id + "/convert", { name, teamUnitId: team, git: true });
const row = async (id: string) =>
  (
    await su.query(
      "select p.*,s.status,s.visibility,s.runtime_session_id from app.projects p join app.work_sessions s on s.project_id=p.id where s.id=$1",
      [id],
    )
  ).rows[0];
const list = async (who: TestClient) =>
  ProjectList.parse((await who.request("GET", "/api/v1/projects")).body);
const waitForIdle = (s: WorkSession) => eventually(async () => (await row(s.id)).status === "idle");
async function ready(runtime: "claude-code" | "codex" = "claude-code") {
  const r = await start(ana, { runtime });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const s = WorkSession.parse(r.body);
  expect(s.scratch?.deviceName).toBe("Autofy server");
  const create = await device.command("scratch.create", s.id);
  expect(create.payload).toEqual({ scratchId: s.projectId });
  device.ack(create.id);
  const init = await device.command("session.start", s.id);
  expect(init.payload.projectLocalId).toBe(scratchLocalId(s.projectId));
  expect(init.payload.worktree ?? false).toBe(false);
  device.ack(init.id);
  device.event(s.id, {
    type: "session.started",
    runtime,
    runtimeSessionId: "rt-" + s.id,
    permissionMode: "default",
  });
  device.event(s.id, { type: "session.state", status: "idle" });
  await waitForIdle(s);
  return s;
}
async function turn(s: WorkSession, body: string, whileRunning?: () => Promise<void>) {
  const response = await ana.request("POST", "/api/v1/work-sessions/" + s.id + "/prompts", { body });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const cmd = await device.command("prompt", s.id);
  device.ack(cmd.id);
  const promptId = cmd.payload.promptId;
  device.event(s.id, { type: "prompt.started", promptId });
  if (whileRunning) {
    await eventually(async () => (await row(s.id)).status === "running");
    await whileRunning();
  }
  device.event(s.id, { type: "assistant.message", messageId: randomUUID(), text: "Answer " + body });
  device.event(s.id, { type: "prompt.completed", promptId, usage: { inputTokens: 2, outputTokens: 1 } });
  await eventually(
    async () =>
      (await su.query("select status from app.work_prompts where id=$1", [promptId])).rows[0]?.status ===
      "completed",
  );
  await waitForIdle(s);
  return cmd.payload.text;
}
async function scan() {
  const { db, jobs } = stack.built.core;
  await db.withTenant({ organizationId: org, userId: null }, (tx) =>
    jobs.sendInTx(tx, "work_session.scratch_scan", {}),
  );
  await jobs.drain("work_session.scratch_scan");
}
beforeAll(async () => {
  vi.stubEnv("OCW_DEVICE_OFFLINE_GRACE_MS", "300");
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin, organizationId: org } = await setupAdmin(stack));
  ({ client: ana, userId: anaId } = await invite(stack, admin, "ana@ocw.test", "Ana", "developer"));
  ({ client: mia } = await invite(stack, admin, "mia@ocw.test", "Mia", "developer"));
  const other = await invite(stack, admin, "leo@ocw.test", "Leo", "developer");
  leo = other.client;
  await moveToNewOrganization(su, other.userId, "admin");
  const dept = await admin.request("POST", "/api/v1/units", {
    kind: "department",
    name: "Engineering",
    parentId: null,
  });
  team = String(
    (await admin.request("POST", "/api/v1/units", { kind: "team", name: "Web", parentId: dept.body?.id }))
      .body?.id,
  );
  expect((await admin.request("POST", "/api/v1/units/" + team + "/members", { userId: anaId })).status).toBe(
    200,
  );
  ({ deviceId, token } = await pairDevice(stack, admin, "Autofy server"));
  await open();
  expect(
    (
      await admin.request("PATCH", "/api/v1/devices/" + deviceId, {
        shared: true,
        projectCreateEnabled: true,
      })
    ).status,
  ).toBe(200);
});
afterAll(async () => {
  await device?.close();
  await su?.end();
  await stack?.stop();
  vi.unstubAllEnvs();
});

it("defaults off, service-only, admin-only and fails closed for an older hello or another organization", async () => {
  expect(errorCode(await start())).toBe("scratch_disabled");
  const url = "/api/v1/devices/" + deviceId,
    patch = { scratchEnabled: true };
  expect((await ana.request("PATCH", url, patch)).status).toBe(403);
  expect((await leo.request("PATCH", url, patch)).status).toBe(404);
  await su.query("update app.devices set host_kind='desktop' where id=$1", [deviceId]);
  expect(errorCode(await admin.request("PATCH", url, patch))).toBe("scratch_disabled");
  expect(errorCode(await start())).toBe("scratch_disabled");
  await su.query("update app.devices set host_kind='service' where id=$1", [deviceId]);
  expect((await admin.request("PATCH", url, patch)).status).toBe(200);
  expect((await start(leo)).status).toBe(404);
  await su.query("update app.devices set supports_scratch=false where id=$1", [deviceId]);
  expect(errorCode(await start())).toBe("scratch_unsupported");
  await su.query("update app.devices set supports_scratch=true where id=$1", [deviceId]);
  expect(
    (await su.query("select count(*)::int as n from app.device_commands where kind='scratch.create'")).rows[0]
      .n,
  ).toBe(0);
});
it("keeps a new temporary folder private, out of every picker and usable only for its own session", async () => {
  const s = await ready(),
    p = await row(s.id);
  expect(p).toMatchObject({
    id: s.projectId,
    kind: "scratch",
    git: false,
    scratch_ready: true,
    visibility: "owner",
    created_by: anaId,
  });
  expect(Math.abs(+p.expires_at - Date.now() - 14 * 86400000)).toBeLessThan(60_000);
  expect(await list(ana)).toMatchObject({
    projects: [],
    scratch: {
      days: 14,
      live: 1,
      cap: 5,
      devices: [{ id: deviceId, name: "Autofy server", supported: true }],
    },
  });
  expect((await list(leo)).scratch?.devices ?? []).toEqual([]);
  expect((await list(mia)).scratch?.live).toBe(0);
  expect((await ana.request("POST", "/api/v1/work-sessions", { projectId: s.projectId })).status).toBe(404);
  expect(
    (await ana.request("PUT", "/api/v1/work-sessions/" + s.id + "/visibility", { kind: "project" })).status,
  ).toBe(409);
  for (const viewer of [mia, admin, leo]) {
    expect([403, 404]).toContain((await viewer.request("GET", "/api/v1/work-sessions/" + s.id)).status);
    expect((await convert(viewer, s.id)).status).toBe(404);
  }
  device.send({ type: "projects.sync", projects: [] });
  await device.next((f) => f.type === "projects.ack");
  expect((await row(s.id)).removed_at).toBe(null);
});
it("bounds new expiry by policy and makes device failure leave the temporary folder untouched", async () => {
  expect((await ana.request("PUT", "/api/v1/work-zone-policy", { scratchRetentionDays: 10 })).status).toBe(
    403,
  );
  expect(
    (await admin.request("PUT", "/api/v1/work-zone-policy", { scratchRetentionDays: 10 })).body,
  ).toMatchObject({ scratchRetentionDays: 10 });
  const s = await ready();
  expect(Math.abs(+(await row(s.id)).expires_at - Date.now() - 10 * 86400000)).toBeLessThan(60_000);
  await turn(s, "Review the current draft", async () => {
    expect(errorCode(await convert(ana, s.id))).toBe("session_busy");
  });
  const c = await convert(ana, s.id, "Not yet");
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  const cmd = await device.command("scratch.convert", s.id);
  expect(errorCode(await convert(ana, s.id, "Duplicate"))).toBe("session_busy");
  device.ack(cmd.id, false, "create_failed");
  await eventually(
    async () =>
      (await su.query("select state from app.work_project_creations where id=$1", [cmd.id])).rows[0]
        ?.state === "failed",
  );
  expect(await row(s.id)).toMatchObject({ kind: "scratch", git: false, runtime_session_id: "rt-" + s.id });
});
it.each(["claude-code", "codex"] as const)(
  "converts once and resumes %s at the same session id",
  async (runtime) => {
    const s = await ready(runtime),
      name = runtime === "codex" ? "Code notes" : "First notes";
    expect(await turn(s, "First draft")).toBe("First draft");
    const response = await convert(ana, s.id, name);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const cmd = await device.command("scratch.convert", s.id);
    expect(cmd.payload).toMatchObject({
      teamFolder: { unitId: team },
      git: true,
      scratchId: s.projectId,
      projectId: s.projectId,
      name,
    });
    device.answerProjectCreate(
      cmd.id,
      { localId: scratchLocalId(s.projectId), name, git: true, defaultBranch: "main" },
      "web/" + cmd.payload.slug,
    );
    device.ack(cmd.id);
    const next = await device.command("session.start", s.id);
    expect(next.payload.resumeRuntimeSessionId).toBe(runtime === "codex" ? "rt-" + s.id : undefined);
    device.ack(next.id);
    const saved = await row(s.id);
    expect(saved).toMatchObject({ kind: "folder", git: true, expires_at: null, visibility: "owner", name });
    expect(
      (await su.query("select * from app.work_project_repos where project_id=$1", [s.projectId])).rowCount,
    ).toBe(1);
    expect(
      (
        await su.query(
          "select metadata from app.audit_events where action='work_session.scratch_converted' and resource_id=$1",
          [s.id],
        )
      ).rows[0].metadata,
    ).toMatchObject({ projectId: s.projectId });
    expect((await ana.request("GET", "/api/v1/work-sessions/" + s.id)).body?.session).toMatchObject({
      scratch: null,
      runtimeThreadReset: runtime === "claude-code",
    });
    await waitForIdle(s);
    const prompt = await turn(s, "Continue");
    if (runtime === "claude-code") {
      expect(prompt).toContain("<prior_session>");
      expect(prompt).toContain("Answer First draft");
      expect(prompt).toContain("Continue");
    } else expect(prompt).toBe("Continue");
    expect(await turn(s, "Again")).toBe("Again");
  },
);
it("keeps the original private service authority after conversion without granting a second session", async () => {
  const s = await ready();
  const response = await convert(ana, s.id, "Single private conversion");
  expect(response.status).toBe(200);
  const change = await device.command("scratch.convert", s.id);
  device.answerProjectCreate(
    change.id,
    {
      localId: scratchLocalId(s.projectId),
      name: "Single private conversion",
      git: true,
      defaultBranch: "main",
    },
    `web/${change.payload.slug}`,
  );
  device.ack(change.id);
  await eventually(async () => (await row(s.id)).kind === "folder");
  const consent = (userId = anaId) =>
    stack.built.core.db.withTenant(
      { organizationId: org, userId: null },
      async (tx) =>
        (await tx.execute(sql`select * from app.work_session_consent(${s.id}::uuid,${userId}::uuid)`)).rows,
    );
  const original = [{ required: true, missing: false, eligible: true, ceiling: "default" }];
  expect(await consent()).toEqual(original);
  expect(await consent(randomUUID())).toEqual([]);
  expect(
    (await su.query("select id from app.work_session_admissions where session_id=$1", [s.id])).rows,
  ).toEqual([]);
  const resume = await device.command("session.start", s.id);
  expect(resume.payload).not.toHaveProperty("scratchAdmission");
  device.ack(resume.id);
  await waitForIdle(s);

  const path = `/api/v1/work-sessions/${s.id}`;
  const higher = await ana.request("PATCH", `${path}/settings`, { permissionMode: "acceptEdits" });
  expect(errorCode(higher)).toBe("host_admission_required");
  // Linked again since, the folder no longer carries its creation's yes for every start (ADR-0168).
  await su.query(
    "update app.work_project_repos set linked_at=linked_at+interval '1 second' where project_id=$1",
    [s.projectId],
  );
  const another = await ana.request("POST", "/api/v1/work-sessions", {
    projectId: s.projectId,
    runtime: s.runtime,
    operationId: randomUUID(),
    visibility: { kind: "owner" },
  });
  expect(another.status).toBe(202);
  expect(another.body).toMatchObject({ state: "pending" });
  expect(another.body?.sessionId).not.toBe(s.id);
  expect(
    (await su.query("select id from app.work_sessions where project_id=$1", [s.projectId])).rows,
  ).toEqual([{ id: s.id }]);

  const { rows } = await su.query(
    "select id,payload from app.device_commands where work_session_id=$1 and kind='scratch.create' and status='acked'",
    [s.id],
  );
  expect(rows).toHaveLength(1);
  const { id, payload } = rows[0];
  const binding = payload.scratchAdmission;
  expect(binding).toMatchObject({
    requesterId: anaId,
    generation: expect.any(Number),
    runtime: s.runtime,
    mode: "default",
  });
  const set = (value: object) =>
    su.query("update app.device_commands set payload=$2 where id=$1", [id, value]);
  try {
    for (const invalid of [
      { scratchId: s.projectId },
      { ...payload, scratchId: randomUUID() },
      ...[
        { requesterId: randomUUID() },
        { ownerId: randomUUID() },
        { generation: binding.generation + 1 },
        { runtime: "codex" },
        { mode: "unknown" },
      ].map((patch) => ({ ...payload, scratchAdmission: { ...binding, ...patch } })),
    ]) {
      await set(invalid);
      expect(await consent()).toMatchObject([{ required: true, eligible: false }]);
    }
  } finally {
    await set(payload);
  }
  const duplicate = await su.query(
    `insert into app.device_commands (organization_id,device_id,work_session_id,kind,payload,status,created_at,acked_at)
     select organization_id,device_id,work_session_id,kind,payload,status,created_at,acked_at
     from app.device_commands where id=$1 returning id`,
    [id],
  );
  try {
    expect(await consent()).toMatchObject([{ required: true, eligible: false }]);
  } finally {
    await su.query("delete from app.device_commands where id=$1", [duplicate.rows[0].id]);
  }
  await su.query("update app.work_project_creations set scratch_session_id=null where id=$1", [change.id]);
  try {
    expect(await consent()).toMatchObject([{ required: true, eligible: false }]);
  } finally {
    await su.query("update app.work_project_creations set scratch_session_id=$2 where id=$1", [
      change.id,
      s.id,
    ]);
  }
  expect(await consent()).toEqual(original);
  expect(await turn(s, "Still private")).toContain("Still private");
});
it("notifies once, then archives with ids-only jobs and deletes only on the same device's next hello", async () => {
  const s = await ready();
  await su.query("update app.projects set expires_at=now()+interval '46 hours' where id=$1", [s.projectId]);
  await scan();
  await scan();
  expect(
    (
      await su.query("select * from app.notices where user_id=$1 and kind='work_session.scratch_expiring'", [
        anaId,
      ])
    ).rowCount,
  ).toBe(1);
  await device.close();
  await eventually(
    async () =>
      (await su.query("select status from app.devices where id=$1", [deviceId])).rows[0].status === "offline",
  );
  await su.query("update app.projects set expires_at=now()-interval '1 minute' where id=$1", [s.projectId]);
  await scan();
  const jobs = await su.query(
    "select data from pgboss.job where name='work_session.scratch_expire' and data->>'sessionId'=$1",
    [s.id],
  );
  expect(jobs.rows[0].data).toEqual({ organizationId: org, sessionId: s.id, projectId: s.projectId });
  await stack.built.core.jobs.drain("work_session.scratch_expire");
  expect((await row(s.id)).status).toBe("archived");
  await open();
  expect((await row(s.id)).status).toBe("archived");
  expect((await row(s.id)).removed_at).not.toBeNull();
  expect((await row(s.id)).scratch_removed_at).toBeNull();
  device.send({ type: "projects.sync", projects: [] });
  await device.next((f) => f.type === "projects.ack");
  const commands = (
    await su.query("select kind,status,error from app.device_commands where work_session_id=$1", [s.id])
  ).rows;
  expect(commands).toContainEqual(expect.objectContaining({ kind: "scratch.delete" }));
  const del = await device.command("scratch.delete", s.id, 15000);
  expect(del.payload).toEqual({ scratchId: s.projectId });
  device.ack(del.id);
  await eventually(async () => (await row(s.id)).scratch_removed_at);
  expect(
    (
      await su.query(
        "select * from app.audit_events where action='work_session.scratch_expired' and resource_id=$1",
        [s.id],
      )
    ).rowCount,
  ).toBe(1);
});
it("honours Temporary folders mute and a forged expiry in another tenant cannot touch this session", async () => {
  const mute = await ana.request("POST", "/api/v1/me/notice-mutes", {
    kind: "work_session.scratch_expiring",
  });
  expect(mute.status, JSON.stringify(mute.body)).toBe(204);
  const s = await ready();
  await su.query("update app.projects set expires_at=now()+interval '23 hours' where id=$1", [s.projectId]);
  await scan();
  expect(
    (
      await su.query(
        "select * from app.notices where user_id=$1 and kind='work_session.scratch_expiring' and link_ref_id=$2",
        [anaId, s.id],
      )
    ).rowCount,
  ).toBe(0);
  const other = randomUUID();
  await stack.built.core.db.withTenant({ organizationId: other, userId: null }, (tx) =>
    stack.built.core.jobs.sendInTx(tx, "work_session.scratch_expire", {
      organizationId: other,
      sessionId: s.id,
      projectId: s.projectId,
    }),
  );
  await stack.built.core.jobs.drain("work_session.scratch_expire");
  expect((await row(s.id)).status).toBe("idle");
  const before = (await list(ana)).scratch!.live;
  expect((await ana.request("POST", "/api/v1/work-sessions/" + s.id + "/archive", {})).status).toBe(200);
  expect((await list(ana)).scratch!.live).toBe(before - 1);
});
it("serialises the per-person and per-device limits, including hidden folders", async () => {
  const live = (await list(ana)).scratch!.live;
  for (let i = live; i < 5; i++) await ready();
  expect(errorCode(await start())).toBe("scratch_cap");
  await su.query(
    `insert into app.projects(organization_id,device_id,local_id,name,git,kind,created_by,expires_at)
 select $1,$2,gen_random_uuid()::text,'Private',false,'scratch',$3,now()+interval '5 days' from generate_series(1,195)`,
    [org, deviceId, anaId],
  );
  expect(errorCode(await start(mia))).toBe("scratch_cap");
  expect((await list(mia)).projects.every((p) => p.name !== "Private")).toBe(true);
  expect((await start(leo)).status).toBe(404);
});
