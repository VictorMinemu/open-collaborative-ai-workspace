import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestStack, type TestClient, type TestStack } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { workSessionCore } from "../../testing-work-session-core";
import { invite, shareDevice } from "../../testing-workzone";

/**
 * ADR-0168: a team project on a service device its owner shared starts without a second yes, against a real PostgreSQL.
 * Personal computers, folders outside a team project and whatever the owner decided keep asking (ADR-0085).
 */

let stack: TestStack;
let admin: TestClient;
let su: pg.Client;
let core: Awaited<ReturnType<typeof workSessionCore>>;
const collection = "/api/v1/work-admissions";
const create = "/api/v1/work-sessions";
const byId = (id: string) => `${collection}/${id}`;
const cancel = { expectedRevision: 1 };
const input = () => ({
  operationId: randomUUID(),
  projectId: core.projectId,
  runtime: "claude-code",
  prompt: "List the open invoices",
  title: "Open invoices",
  visibility: { kind: "project" },
});

beforeAll(async () => {
  stack = await startTestStack();
  admin = (await setupAdmin(stack)).client;
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const host = await invite(stack, admin, "host@example.test", "Host", "developer");
  core = await workSessionCore(stack, admin, su, host.client);
  await shareDevice(host.client, core.deviceId, core.requester.userId);
  await su.query("update app.work_project_repos set linked_by=$2 where project_id=$1", [
    core.projectId,
    core.host.userId,
  ]);
}, 180_000);
afterAll(async () => {
  await core?.device.close();
  await su?.end();
  await stack?.stop();
});

/** The fixture's device as a service host, or any other shape, put back afterwards with the grants it earned. */
async function withDevice(set: string, run: () => Promise<void>) {
  const { rows } = await su.query("select host_kind,shared from app.devices where id=$1", [core.deviceId]);
  await su.query(`update app.devices set ${set} where id=$1`, [core.deviceId]);
  try {
    await run();
  } finally {
    await su.query(
      "update app.work_session_admissions set grant_id=null,grant_revision=null where device_id=$1",
      [core.deviceId],
    );
    await su.query("delete from app.work_host_grants where device_id=$1", [core.deviceId]);
    await su.query("update app.devices set host_kind=$2,shared=$3 where id=$1", [
      core.deviceId,
      rows[0].host_kind,
      rows[0].shared,
    ]);
  }
}
const standing = async () =>
  (
    await su.query(
      `select id,runtime,max_mode,team_unit_id,owner_user_id,revoked_at is not null as revoked
         from app.work_host_grants where device_id=$1 order by runtime,created_at`,
      [core.deviceId],
    )
  ).rows;
const asks = async (client: TestClient) => {
  const r = await client.request("POST", create, input());
  expect(r.status, JSON.stringify(r.body)).toBe(202);
  expect((await client.request("DELETE", byId(String(r.body!.requestId)), cancel)).status).toBe(200);
  expect((await su.query("select id from app.work_sessions where id=$1", [r.body!.sessionId])).rows).toEqual(
    [],
  );
};

it("a team project on a shared service device starts at once, until its owner says otherwise (ADR-0168)", async () => {
  await withDevice("shared=true,host_kind='service'", async () => {
    const [one, two] = await Promise.all([
      core.requester.client.request("POST", create, { ...input(), prompt: "first" }),
      core.requester.client.request("POST", create, { ...input(), prompt: "second" }),
    ]);
    for (const r of [one, two]) expect(r.status, JSON.stringify(r.body)).toBe(200);
    const command = await core.device.command("session.start", String(one.body!.id));
    core.device.ack(command.id);

    // One ordinary standing permission per agent, in the owner's name and recorded as the system's act.
    const grants = await standing();
    const owned = { max_mode: "fullAccess", team_unit_id: null, owner_user_id: core.host.userId };
    expect(grants).toEqual([
      { id: expect.any(String), runtime: "claude-code", ...owned, revoked: false },
      { id: expect.any(String), runtime: "codex", ...owned, revoked: false },
    ]);
    const { rows: audits } = await su.query(
      `select actor_kind,user_id,metadata->>'source' as source from app.audit_events
        where action='work_host_grant.created' and resource_id=any($1)`,
      [grants.map((g) => g.id)],
    );
    expect(audits).toEqual(
      Array.from({ length: 2 }, () => ({
        actor_kind: "system",
        user_id: core.host.userId,
        source: "shared_server",
      })),
    );
    expect((await core.host.client.request("GET", collection)).body).toEqual({ requests: [] });

    // People outside the project get what they got before: nothing.
    expect((await core.outsider.client.request("POST", create, input())).status).toBe(404);

    // The owner sees it in Settings and may end it; nothing writes it again behind their back.
    const path = `/api/v1/devices/${core.deviceId}/work-host-grants`;
    const list = (await core.host.client.request("GET", path)).body!;
    expect(list.grants).toHaveLength(2);
    expect(
      (
        await core.host.client.request("DELETE", `${path}/${grants[0].id}`, {
          keyGeneration: list.keyGeneration,
          expectedRevision: 1,
        })
      ).status,
    ).toBe(200);
    await asks(core.requester.client);
    expect((await standing()).filter((g) => g.runtime === "claude-code")).toMatchObject([{ revoked: true }]);
  });
});

it("sharing alone never answers for a personal computer, nor over a lower limit its owner chose", async () => {
  await withDevice("shared=true,host_kind='desktop'", async () => {
    await asks(admin);
    expect(await standing()).toEqual([]);
  });
  await withDevice("shared=true,host_kind='service'", async () => {
    const { rows } = await su.query("select key_generation from app.devices where id=$1", [core.deviceId]);
    await su.query(
      `insert into app.work_host_grants
         (organization_id,owner_user_id,device_id,key_generation,project_id,runtime,max_mode)
       values ($1,$2,$3,$4,$5,'claude-code','plan')`,
      [core.organizationId, core.host.userId, core.deviceId, rows[0].key_generation, core.projectId],
    );
    await asks(core.requester.client);
    expect((await standing()).filter((g) => g.runtime === "claude-code")).toMatchObject([
      { max_mode: "plan", revoked: false },
    ]);
  });
});

it("ends with its reason: a folder unlinked, or linked by someone else, asks its owner again", async () => {
  await withDevice("shared=true,host_kind='service'", async () => {
    const starts = async () => {
      const r = await core.requester.client.request("POST", create, input());
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const command = await core.device.command("session.start", String(r.body!.id));
      core.device.ack(command.id);
    };
    await starts();
    const { rows } = await su.query(
      "delete from app.work_project_repos where project_id=$1 returning organization_id,unit_id,project_id,device_id",
      [core.projectId],
    );
    const link = (by: string) =>
      su.query(
        `insert into app.work_project_repos (organization_id,unit_id,project_id,device_id,linked_by)
         values ($1,$2,$3,$4,$5) on conflict (project_id) do update set linked_by=excluded.linked_by`,
        [rows[0].organization_id, rows[0].unit_id, rows[0].project_id, rows[0].device_id, by],
      );
    try {
      await asks(core.requester.client);
      // Whoever manages a team project cannot answer for the server's owner by linking one of its folders.
      await link(core.requester.userId);
      await asks(core.requester.client);
      // Unless that link is the one its creation there wrote, which the server's owner allows separately.
      await su.query(
        `insert into app.work_project_creations (organization_id,requested_by,parent_unit_id,device_id,name,slug,source,
           state,unit_id,project_id,expires_at,finished_at)
         select r.organization_id,r.linked_by,r.unit_id,r.device_id,'Created here','created-here','empty',
                'done',r.unit_id,r.project_id,now(),r.linked_at
           from app.work_project_repos r where r.project_id=$1`,
        [core.projectId],
      );
      await starts();
      // Linking it again is a new decision, by the same person and to the same project too.
      await su.query("delete from app.work_project_repos where project_id=$1", [core.projectId]);
      await link(core.requester.userId);
      await asks(core.requester.client);
      await su.query("delete from app.work_project_creations where project_id=$1", [core.projectId]);
      await link(core.host.userId);
      await starts();
    } finally {
      await link(core.host.userId);
    }
    // A permission the owner gave themselves does not depend on any of it.
    await su.query("update app.work_host_grants set source='owner' where device_id=$1", [core.deviceId]);
    await link(core.requester.userId);
    await starts();
    await link(core.host.userId);
  });
});
