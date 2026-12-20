import { randomUUID } from "node:crypto";
import { inspectionExample, type MiniAppScope, miniAppToolRefused, sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SandboxStack } from "../../testing-sandbox";
import { bindSubagentApprovalTurn } from "../approval";
import { seedDocument } from "../mini-apps/fixtures";
import { agentRelease, appTurn, miniAppAgentStack } from "./mini-app-fixtures";

let s: SandboxStack;
let scope: MiniAppScope;
beforeAll(async () => {
  s = await miniAppAgentStack();
  scope = (await agentRelease(s)).scope;
  await seedDocument(s, scope.appId, inspectionExample.manifest.collections[0]!.id, s.samId, sampleVisit);
});
afterAll(async () => s?.stop());
const tainted = async (id: string) =>
  (await s.su.query("select tainted from app.agent_turns where event_id=$1", [id])).rows[0].tainted;
const read = async (eventId: string) =>
  (
    await s.cell("/mini-apps/query", {
      scope,
      eventId,
      call: { op: "ocw.db.query", alias: "visits", query: { limit: 1 } },
    })
  ).body;
const append = async (eventId: string) =>
  (
    await s.cell("/mini-apps/change", {
      scope,
      eventId,
      call: { op: "ocw.db.create", alias: "visits", values: sampleVisit },
    })
  ).body;
const denied = miniAppToolRefused("app_unavailable");

it("taints the source before disclosure and withholds both change and draft on that turn", async () => {
  const { eventId } = await appTurn(s);
  expect(await tainted(eventId)).toBe(false);
  expect(await read(eventId)).toMatchObject({ ok: true, page: { rows: [{ untrusted: true }] } });
  expect(await tainted(eventId)).toBe(true);
  expect(await append(eventId)).toEqual(denied);
  expect((await s.cell("/mini-apps/draft", { eventId, kind: "draft", ...inspectionExample })).body).toEqual(
    denied,
  );
});

it("carries taint into an active consultation return on the existing chain", async () => {
  const other = await s.newBot("Auditor");
  const source = await appTurn(s),
    back = await appTurn(s);
  const chain = (
    await s.su.query(
      `insert into app.agent_chains(organization_id,conversation_id,thread_root_id,root_event_id,root_agent_id,human_user_id)
    values ($1,$2,$3,$4,$5,$6) returning id`,
      [s.orgA, s.samDm, source.message.id, source.eventId, s.scoutId, s.samId],
    )
  ).rows[0].id;
  const hop = (
    await s.su.query(
      `insert into app.agent_chain_hops(organization_id,chain_id,root_agent_id,source_agent_id,target_agent_id,depth,mode,status,source_event_id,question_message_id,idempotency_key,deadline_at)
    values ($1,$2,$3,$3,$4,1,'consult','answered',$5,$6,$7,now()+interval '1 minute') returning id`,
      [s.orgA, chain, s.scoutId, other.id, source.eventId, source.message.id, randomUUID()],
    )
  ).rows[0].id;
  await s.su.query("update app.agent_turns set chain_id=$1,returning_hop_id=$2 where event_id=$3", [
    chain,
    hop,
    back.eventId,
  ]);
  await s.su.query("update app.agent_turns set done_at=null where event_id=$1", [source.eventId]);
  expect(await tainted(back.eventId)).toBe(false);
  expect(await read(source.eventId)).toMatchObject({ ok: true });
  expect(await tainted(back.eventId)).toBe(true);
  expect(await append(back.eventId)).toEqual(denied);
});

it("propagates a server-bound child's read to its task and prevents a stopped parent from lending authority", async () => {
  const parent = await appTurn(s),
    child = await appTurn(s);
  const id = randomUUID();
  await s.su.query(
    `insert into app.bot_tasks(id,organization_id,agent_id,conversation_id,requester_user_id,started_event_id,current_event_id,goal,max_turns,deadline_at)
    values ($1,$2,$3,$4,$5,$6,$6,'Inspect visits',10,now()+interval '1 hour')`,
    [id, s.orgA, s.scoutId, s.samDm, s.samId, parent.eventId],
  );
  await s.su.query("update app.agent_turns set task_id=$1,done_at=null where event_id=any($2::uuid[])", [
    id,
    [parent.eventId, child.eventId],
  ]);
  await s.stack.built.core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
    bindSubagentApprovalTurn(tx, {
      eventId: child.eventId,
      parentEventId: parent.eventId,
      subagent: { id: randomUUID(), name: "Inspector" },
    }),
  );
  expect(await read(child.eventId)).toMatchObject({ ok: true });
  expect(await tainted(parent.eventId)).toBe(true);
  expect((await s.su.query("select tainted from app.bot_tasks where id=$1", [id])).rows[0].tainted).toBe(
    true,
  );
  expect(await append(parent.eventId)).toEqual(denied);
  await s.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [parent.eventId]);
  expect(await read(child.eventId)).toEqual(denied);
});

it("never releases data into an imported turn or after the turn has stopped", async () => {
  const { eventId } = await appTurn(s);
  await s.su.query("update app.agent_turns set origin_kind='import',tainted=true where event_id=$1", [
    eventId,
  ]);
  expect(await read(eventId)).toEqual(denied);
  expect(await append(eventId)).toEqual(denied);
});
