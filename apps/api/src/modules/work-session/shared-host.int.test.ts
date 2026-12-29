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

it("a service folder outside every team project still asks its owner", async () => {
  await withDevice("shared=true,host_kind='service'", async () => {
    const { rows } = await su.query(
      "delete from app.work_project_repos where project_id=$1 returning organization_id,unit_id,project_id,device_id,linked_by",
      [core.projectId],
    );
    try {
      await asks(core.requester.client);
      expect(await standing()).toEqual([]);
    } finally {
      const r = rows[0];
      await su.query(
        "insert into app.work_project_repos (organization_id,unit_id,project_id,device_id,linked_by) values ($1,$2,$3,$4,$5)",
        [r.organization_id, r.unit_id, r.project_id, r.device_id, r.linked_by],
      );
    }
  });
});
