import { randomUUID } from "node:crypto";
import { WORK_SESSION_GRAINS as G } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import { moveToNewOrganization, setupAdmin } from "../../testing-dictation";
import { deviceBarrier, grantSessionActions } from "../../testing-work-session-core";
import {
  connectWithProject,
  invite,
  pairDevice,
  startSession,
  workPromptIntent,
} from "../../testing-workzone";

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let org: string;
let owner: string;
let peer: FakeDevice;
let deviceId: string;
let projectId: string;
const queue = "work_session.archive_scan";
const endpoint = (id: string) => `/api/v1/work-sessions/${id}`;

beforeAll(async () => {
  stack = await startTestStack();
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  ({ client: admin, organizationId: org, userId: owner } = await setupAdmin(stack));
  // Reopening goes through the ordinary queue, even for the owner.
  await grantSessionActions(admin, owner, [G.QUEUE]);
  const paired = await pairDevice(stack, admin, "Archive fixture");
  deviceId = paired.deviceId;
  ({ device: peer, projectId } = await connectWithProject(
    stack,
    admin,
    paired.token,
    { localId: "lp_review", name: "Review" },
    { codexLoggedIn: true },
  ));
}, 180_000);

afterAll(async () => {
  await peer?.close();
  await su?.end();
  await stack?.stop();
});

async function policy(days: number | null) {
  const res = await admin.request("PUT", "/api/v1/work-zone-policy", { completedArchiveDays: days });
  expect(res.status).toBe(200);
  expect(res.body?.completedArchiveDays).toBe(days);
}

async function finished(days = 12) {
  const id = await startSession(admin, peer, projectId, { title: "A completed task" });
  peer.event(id, { type: "session.state", status: "completed" });
  await deviceBarrier(peer);
  const result = await su.query(
    "update app.work_sessions set completed_at=completed_at - $2::integer * interval '24 hours' where id=$1 and status='completed' and completed_at is not null returning id",
    [id, days],
  );
  expect(result.rows).toEqual([{ id }]);
  return id;
}

async function inspect(id: string) {
  const result = await su.query(
    `select status, title,completed_at::text as completed,
 (select count(*)::int from app.device_commands where work_session_id = s.id and kind='session.stop') as stops,
 (select count(*)::int from pgboss.job where name='work_session.summarize' and data->>'workSessionId'=s.id::text) as summaries,
 (select count(*)::int from app.audit_events where action='work_session.archived' and session_id=s.id::text) as archives
 from app.work_sessions s where id=$1`,
    [id],
  );
  expect(result.rowCount).toBe(1);
  return result.rows[0];
}

async function enqueue() {
  const { db, jobs } = stack.built.core;
  await db.withTenant({ organizationId: org, userId: null }, (tx) => jobs.sendInTx(tx, queue, {}));
}
async function run() {
  expect(await stack.built.core.jobs.drain(queue, { max: 1 })).toBe(1);
  expect(
    (await su.query("select state from pgboss.job where name=$1 and state in ('failed','retry')", [queue]))
      .rows,
  ).toEqual([]);
}
async function sweep() {
  await enqueue();
  await run();
}

it("disabled, unevidenced and too recent completions stay put, while a renamed session archives exactly once", async () => {
  await policy(null);
  const id = await finished();
  const recent = await finished(0);
  const unknown = await finished();
  await su.query("update app.work_sessions set completed_at=null where id=$1", [unknown]);
  const original = await inspect(id);
  expect(original).toMatchObject({
    status: "completed",
    completed: expect.any(String),
    summaries: 1,
    archives: 0,
  });
  await sweep();
  expect(await inspect(id)).toEqual(original);
  expect((await admin.request("PATCH", endpoint(id), { title: "Reviewed report" })).status).toBe(200);
  await policy(7);
  await sweep();
  await sweep();
  const archived = { ...original, status: "archived", title: "Reviewed report", archives: 1, stops: 1 };
  expect(await inspect(id)).toEqual(archived);
  const audit = await su.query(
    "select organization_id,actor_kind,actor_id,user_id,device_id,resource_id,metadata from app.audit_events where session_id=$1 and action='work_session.archived'",
    [id],
  );
  expect(audit.rows).toEqual([
    {
      organization_id: org,
      actor_kind: "system",
      actor_id: null,
      user_id: owner,
      device_id: deviceId,
      resource_id: id,
      metadata: { reason: "completed_age" },
    },
  ]);
  expect(await inspect(recent)).toMatchObject({ status: "completed", archives: 0 });
  expect(await inspect(unknown)).toMatchObject({ status: "completed", completed: null, archives: 0 });
  peer.event(id, { type: "session.state", status: "running" });
  peer.event(id, {
    type: "approval.requested",
    approvalId: randomUUID(),
    tool: "Edit",
    paths: [],
    summary: "Review",
  });
  await deviceBarrier(peer);
  expect(await inspect(id)).toEqual(archived);
});

it("does not infer completion from settling and does not repeat a manual archive", async () => {
  await policy(7);
  const manual = await finished();
  expect((await admin.request("POST", `${endpoint(manual)}/archive`)).status).toBe(200);
  const saved = await inspect(manual);
  const id = await startSession(admin, peer, projectId);
  expect((await admin.request("POST", `${endpoint(id)}/settle`)).status).toBe(200);
  await su.query("update app.work_sessions set settled_at=now()-interval '90 days' where id=$1", [id]);
  await sweep();
  expect(await inspect(id)).toMatchObject({ status: "idle", archives: 0 });
  expect(await inspect(manual)).toEqual(saved);
  expect(saved).toMatchObject({ status: "archived", archives: 1, stops: 1 });
  expect((await admin.request("POST", `${endpoint(id)}/archive`)).status).toBe(200);
});

// Put the signed-in action and the workers in an observable PostgreSQL queue.
// A second waiter can be blocked by the first waiter as well as the row holder.
async function contend(
  id: string,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
  third?: () => Promise<unknown>,
) {
  const holder = new pg.Client({ connectionString: stack.db.superuserUrl });
  await holder.connect();
  const pending: Promise<unknown>[] = [];
  try {
    await holder.query("begin");
    const locked = await holder.query(
      "select pg_backend_pid() as pid from app.work_sessions where id=$1 for update",
      [id],
    );
    for (const enter of third ? [first, second, third] : [first, second]) {
      const next = enter();
      pending.push(next);
      void next.catch(() => {});
      await eventually(
        async () =>
          (
            await su.query(
              `with recursive blocked(pid) as (
     select $1::int union select a.pid from pg_stat_activity a join blocked b on b.pid=any(pg_blocking_pids(a.pid))
     where a.datname=current_database() and a.usename='ocw_app'
   ) select pid from blocked where pid<>$1`,
              [locked.rows[0].pid],
            )
          ).rows.length >= pending.length,
      );
    }
    await holder.query("commit");
    return await Promise.all(pending);
  } finally {
    await holder.end();
    await Promise.allSettled(pending);
  }
}

it.each(["prompt", "archive"])("two sweepers race a reopening prompt with %s first", async (first) => {
  await policy(7);
  const id = await finished();
  const request = await workPromptIntent(admin, id, { body: "One more revision" });
  await enqueue();
  await enqueue();
  const actions = first === "prompt" ? ([request.send, run] as const) : ([run, request.send] as const);
  const results = await contend(id, actions[0], actions[1], run);
  if (first === "prompt") {
    expect(results[0]).toMatchObject({ status: 200 });
    expect(await inspect(id)).toMatchObject({
      status: "provisioning",
      completed: null,
      archives: 0,
      stops: 0,
    });
    expect((await admin.request("POST", `${endpoint(id)}/archive`)).status).toBe(200);
  } else {
    expect(results[1]).toMatchObject({ status: 409 });
    expect(await inspect(id)).toMatchObject({ status: "archived", stops: 1, summaries: 1, archives: 1 });
  }
});

it.each(["manual", "automatic"])("preserves one audit and stop when %s archive wins", async (first) => {
  await policy(7);
  const id = await finished();
  const manual = () => admin.request("POST", `${endpoint(id)}/archive`);
  await enqueue();
  const results = first === "manual" ? await contend(id, manual, run) : await contend(id, run, manual);
  expect(results[first === "manual" ? 0 : 1]).toMatchObject({ status: 200 });
  expect(await inspect(id)).toMatchObject({ status: "archived", archives: 1, stops: 1 });
  const audit = await su.query(
    "select actor_kind,actor_id from app.audit_events where session_id=$1 and action='work_session.archived'",
    [id],
  );
  expect(audit.rows).toEqual([
    first === "manual" ? { actor_kind: "user", actor_id: owner } : { actor_kind: "system", actor_id: null },
  ]);
});

it("rechecks the policy, completion identity and a late pending approval after a lock wait", async () => {
  await policy(1);
  const id = await finished();
  const expected = await inspect(id);
  for (const update of [
    "update app.work_zone_policies set completed_archive_days=null where organization_id=$1",
    "update app.work_zone_policies set completed_archive_days=365 where organization_id=$1",
    "update app.work_sessions set completed_at=completed_at+interval '1 microsecond' where id=$1",
    `insert into app.work_approvals(organization_id,work_session_id,request) select organization_id,id,'{"tool":"Edit","summary":"Review","paths":[]}'::jsonb from app.work_sessions where id=$1`,
  ]) {
    await policy(1);
    await enqueue();
    const blocker = new pg.Client({ connectionString: stack.db.superuserUrl });
    await blocker.connect();
    let active: Promise<void> | undefined;
    try {
      await blocker.query("begin");
      const locked = await blocker.query(
        "select pg_backend_pid() as pid from app.work_sessions where id=$1 for update",
        [id],
      );
      active = run();
      void active.catch(() => {});
      await eventually(
        async () =>
          (
            await su.query(
              "select 1 from pg_stat_activity where datname=current_database() and usename='ocw_app' and $1=any(pg_blocking_pids(pid))",
              [locked.rows[0].pid],
            )
          ).rowCount === 1,
      );
      expect((await blocker.query(update, [update.includes("work_zone_policies") ? org : id])).rowCount).toBe(
        1,
      );
      await blocker.query("commit");
    } finally {
      await blocker.end();
      await active;
    }
    expect(await inspect(id)).toMatchObject({
      status: "completed",
      archives: 0,
      stops: 0,
      summaries: expected.summaries,
    });
  }
  await sweep();
  expect(await inspect(id)).toMatchObject({ status: "completed", archives: 0, stops: 0 });
  expect(
    (await su.query("select status from app.work_approvals where work_session_id=$1", [id])).rows,
  ).toEqual([{ status: "pending" }]);
});

it("visits a second page of equal completion timestamps past blocked work and keeps a disabled tenant untouched", async () => {
  await policy(7);
  const second = await invite(stack, admin, "archive-other@example.test", "Other", "developer");
  const foreign = await moveToNewOrganization(su, second.userId, "admin");
  const paired = await pairDevice(stack, second.client, "Other owner");
  const { device, projectId: otherProject } = await connectWithProject(
    stack,
    second.client,
    paired.token,
    { localId: "lp_other", name: "Other" },
    { codexLoggedIn: true },
  );
  try {
    const other = await startSession(second.client, device, otherProject, { title: "Other task" });
    device.event(other, { type: "session.state", status: "completed" });
    await deviceBarrier(device);
    expect(
      (
        await su.query(
          "update app.work_sessions set completed_at=now()-interval '15 days' where id=$1 and organization_id=$2 and status='completed'",
          [other, foreign],
        )
      ).rowCount,
    ).toBe(1);
    expect(
      (await second.client.request("PUT", "/api/v1/work-zone-policy", { completedArchiveDays: null })).status,
    ).toBe(200);
    const ids: string[] = [];
    for (let n = 0; n < 52; n++) ids.push(await finished());
    expect(
      (
        await su.query(
          "update app.work_sessions set completed_at=date_trunc('second',now())-interval '9 days'+interval '1 microsecond' where id=any($1::uuid[])",
          [ids],
        )
      ).rowCount,
    ).toBe(ids.length);
    ids.sort();
    expect(
      (
        await su.query(
          `insert into app.work_approvals(organization_id,work_session_id,request)
    select organization_id,id,'{"tool":"Edit","summary":"Review","paths":[]}'::jsonb from app.work_sessions where id=any($1::uuid[])`,
          [ids.slice(0, 50)],
        )
      ).rowCount,
    ).toBe(50);
    const { db } = stack.built.core;
    const due = await db.pool.query("select * from app.due_work_archive_orgs(null)");
    expect(due.rows).toEqual([{ organization_id: org }]);
    expect((await db.pool.query("select * from app.due_work_archive_orgs($1)", [org])).rows).toEqual([]);
    for (const [tenant, unreadable] of [
      [org, other],
      [foreign, ids[0]!],
    ] as const) {
      expect(
        await db.withTenant(
          { organizationId: tenant, userId: null },
          async (tx) => (await tx.execute(sql`select id from app.work_sessions where id=${unreadable}`)).rows,
        ),
      ).toEqual([]);
    }
    await sweep();
    expect(
      (
        await su.query(
          "select id from app.work_sessions where id=any($1::uuid[]) and status='archived' order by id",
          [ids],
        )
      ).rows,
    ).toEqual(ids.slice(50).map((id) => ({ id })));
    expect(await inspect(other)).toMatchObject({ status: "completed", archives: 0, stops: 0 });
    expect(
      (await second.client.request("PUT", "/api/v1/work-zone-policy", { completedArchiveDays: 7 })).status,
    ).toBe(200);
    await sweep();
    expect(await inspect(other)).toMatchObject({ status: "archived", archives: 1, stops: 1 });
  } finally {
    await device.close();
  }
});

it("leaves commands, prompts, checkout conflicts, pending conversions, removed projects and expired scratch folders to their owners", async () => {
  await policy(7);
  const ids: string[] = [];
  const completed = async () => {
    const id = await finished();
    ids.push(id);
    return id;
  };
  for (const state of ["queued", "dispatched", "running"]) {
    await su.query(
      "insert into app.work_prompts(organization_id,work_session_id,author_user_id,body,status,position) values ($1,$2,$3,'Fixture',$4,1)",
      [org, await completed(), owner, state],
    );
  }
  const conflict = await completed();
  expect(
    (
      await su.query(
        "update app.device_commands set status='failed' where work_session_id=$1 and kind='session.start'",
        [conflict],
      )
    ).rowCount,
  ).toBe(1);
  expect(
    (
      await su.query(
        `update app.work_sessions s set checkout_conflict=jsonb_build_object('startCommandId',c.id,'choices',jsonb_build_array('retry','cancel'))
 from app.device_commands c where c.work_session_id=s.id and c.kind='session.start' and s.id=$1`,
        [conflict],
      )
    ).rowCount,
  ).toBe(1);
  const conversion = await completed();
  const unit = randomUUID();
  await su.query(
    "insert into app.org_units(id,organization_id,kind,name,path) values ($1,$2,'team','Design',array[$1]::uuid[])",
    [unit, org],
  );
  await su.query(
    `insert into app.work_project_creations(organization_id,scratch_session_id,requested_by,parent_unit_id,device_id,name,slug,source,expires_at) values ($1,$2,$3,$4,$5,'Moved','moved','empty',now()+interval '5 minutes')`,
    [org, conversion, owner, unit, deviceId],
  );
  for (const state of ["sent", "pending"]) {
    const id = await completed();
    expect(
      (
        await su.query(
          "update app.device_commands set status=$2,acked_at=null where work_session_id=$1 and kind='session.start'",
          [id, state],
        )
      ).rowCount,
    ).toBe(1);
  }
  await sweep();
  for (const id of ids)
    expect(await inspect(id)).toMatchObject({ status: "completed", archives: 0, stops: 0 });
  const id = await finished();
  await su.query("update app.projects set removed_at=now() where id=$1", [projectId]);
  await sweep();
  expect(await inspect(id)).toMatchObject({ status: "completed", archives: 0 });
  await su.query(
    "update app.projects set removed_at=null,kind='scratch',git=false,created_by=$2,expires_at=now()-interval '1 day' where id=$1",
    [projectId, owner],
  );
  await sweep();
  expect(await inspect(id)).toMatchObject({ status: "completed", archives: 0 });
  expect((await su.query("select id from app.device_commands where kind='scratch.delete'")).rows).toEqual([]);
});
