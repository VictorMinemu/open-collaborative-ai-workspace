import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { insertConnectorAccount } from "../../testing-connectors";
import { type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import { markRunAnswered } from "../agent-channel";
import { recordBackgroundFailure } from "./automation-failure";
import { settleBlockedRun } from "./runner";

let s: SandboxStack;
let agent: string;
const automation = randomUUID(),
  server = randomUUID(),
  connection = randomUUID();
const canary = "PRIVATE_RECOVERY_CANARY";
const ctx = () => ({ organizationId: s.orgA, userId: s.samId });
const core = () => s.stack.built.core;
beforeAll(async () => {
  s = await startSandboxStack();
  agent = s.scoutId;
  await s.su.query(
    `insert into app.automations(id,organization_id,name,agent_id,run_as_user_id,created_by,instructions,trigger_kind,schedule_cron,time_zone,target_kind,next_run_at)
 values($1,$2,$3,$4,$5,$5,'Check','schedule','0 9 * * 1-5','UTC','dm',now()+interval '1 day')`,
    [automation, s.orgA, canary, agent, s.samId],
  );
  await s.su.query(
    `insert into app.mcp_servers (id,organization_id,name,safe_name,transport,url,auth_mode)
 values ($1,$2,'Books','books','streamable-http','https://test.invalid','per_member_secret')`,
    [server, s.orgA],
  );
  await insertConnectorAccount(s.su, {
    id: connection,
    organization_id: s.orgA,
    server_id: server,
    custody: "member",
    owner_user_id: s.samId,
    method: "secret",
    status: "needs_reconnect",
  });
}, 240000);
afterAll(async () => {
  await s?.stop();
});

async function attempt() {
  const eventId = randomUUID(),
    runId = randomUUID();
  await s.su.query(
    `insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,origin_kind,origin_ref)
 values($1,$2,$3,$4,$5,'dm',uuidv7(),'automation',$6)`,
    [eventId, s.orgA, agent, s.samId, s.samDm, runId],
  );
  await s.su.query(
    `insert into app.automation_runs(id,organization_id,automation_id,trigger,status,agent_event_id,delivered_at)
 values($1,$2,$3,'manual','delivered',$4,now())`,
    [runId, s.orgA, automation, eventId],
  );
  return { eventId, runId };
}
const row = async () =>
  (await s.su.query("select status,consecutive_failures from app.automations where id=$1", [automation]))
    .rows[0];
it("settles an unresolved credential failure once under concurrent late replies with no credential in notices or audit", async () => {
  const { eventId, runId } = await attempt();
  const failure = {
    cause: "connection_lost",
    connectionKind: "member",
    serverId: server,
    connectionId: connection,
  } as const;
  const record = (userId: string, organizationId: string = s.orgA) =>
    core().db.withTenant({ organizationId, userId }, (tx) =>
      recordBackgroundFailure(tx, { kind: "run", eventId, agentId: agent }, failure),
    );
  expect(await record(s.samId, s.orgB)).toBe(false);
  expect(await record(s.alexId)).toBe(false);
  expect(await record(s.samId)).toBe(true);
  expect(await record(s.samId)).toBe(false);
  await Promise.all([
    core().db.withTenant(ctx(), (tx) => settleBlockedRun(tx, core(), runId)),
    core().db.withTenant(ctx(), (tx) => markRunAnswered(tx, { core: core() }, runId)),
  ]);
  expect(await row()).toEqual({ status: "active", consecutive_failures: 1 });
  expect(
    (await s.su.query("select status,reason from app.automation_runs where id=$1", [runId])).rows,
  ).toEqual([{ status: "failed", reason: "connection_lost" }]);
  const notices = (await s.su.query("select * from app.notices where link_ref_id=$1", [automation])).rows;
  expect(notices).toHaveLength(1);
  const audit = (await s.su.query("select metadata from app.audit_events where resource_id=$1", [runId]))
    .rows;
  expect(audit).toHaveLength(1);
  for (const forbidden of [canary, server, connection])
    expect(JSON.stringify([notices, audit])).not.toContain(forbidden);
  const { runId: success } = await attempt();
  await core().db.withTenant(ctx(), (tx) => markRunAnswered(tx, { core: core() }, success));
  expect(await row()).toEqual({ status: "active", consecutive_failures: 0 });
});
it("counts three unique failures, preserves neutral outcomes and keys each resumed episode by the tripping run", async () => {
  const trips: string[] = [];
  for (let episode = 0; episode < 2; episode++) {
    for (let i = 1; i <= 3; i++) {
      const { eventId, runId } = await attempt();
      await core().db.withTenant(ctx(), (tx) =>
        recordBackgroundFailure(tx, { kind: "run", eventId, agentId: agent }, { cause: "outcome_unknown" }),
      );
      await Promise.all(
        [1, 2].map(() => core().db.withTenant(ctx(), (tx) => settleBlockedRun(tx, core(), runId))),
      );
      if (i === 3) trips.push(runId);
      expect(await row()).toEqual({
        status: i === 3 ? "needs_attention" : "active",
        consecutive_failures: i,
      });
    }
    if (episode === 0) {
      const resumed = await s.sam.request("POST", `/api/v1/automations/${automation}/resume`);
      expect(resumed.status).toBe(200);
    }
  }
  const notices = await core().db.withTenant(ctx(), (tx) =>
    tx.execute(
      sql`select source_ref_id,dedupe_key from app.notices where link_ref_id=${automation} and kind='automation.paused' order by created_at,id`,
    ),
  );
  expect(notices.rows).toEqual(
    trips.map((id) => ({ source_ref_id: id, dedupe_key: `automation:${automation}:paused:${id}` })),
  );
});
