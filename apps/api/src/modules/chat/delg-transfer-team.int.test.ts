import { expect, it } from "vitest";
import { keysFixture, keysTask } from "../../testing-keys";
import { ok } from "../../testing-tool-approvals";
import { privateTransferSource, readyTeam, reviewTransfer, transferApi } from "../../testing-transfers";

const get = keysFixture();
it("rechecks the task and live selected team before committing, without moving ownership or reviving work", async () => {
  const f = get(),
    s = await privateTransferSource(f);
  await readyTeam(f);
  const draft = s.draft({ kind: "handoff", agentId: f.keeperId });
  const send = (body: unknown) => f.sam.request("POST", `${transferApi}/confirm`, body);
  const revoked = await reviewTransfer(f, draft);
  await f.su.query("update app.agents set status='disabled' where id=$1", [f.keeperId]);
  expect([404, 409]).toContain((await send(revoked.confirm)).status);
  await readyTeam(f);
  expect((await send(revoked.confirm)).status).toBe(409);
  const [turn] = (await f.su.query("select event_id from app.agent_turns where message_id=$1", [s.id])).rows;
  const taskId = await keysTask(f, {
    organizationId: f.orgA,
    eventId: turn.event_id,
    messageId: s.id,
    agentId: s.agentId,
    userId: f.samId,
    conversationId: s.dmId,
  });
  const stale = await reviewTransfer(f, { ...draft, source: { kind: "task", taskId } });
  await f.su.query(
    "update app.bot_tasks set status='stopped',outcome='stopped_by_person',finished_at=now() where id=$1",
    [taskId],
  );
  expect([404, 409]).toContain((await send(stale.confirm)).status);
  expect(
    (await f.su.query("select id from app.transfer_origins where organization_id=$1", [f.orgA])).rows,
  ).toEqual([]);
  const newBot = await ok(
    f.victor.request("POST", "/api/v1/agents", {
      name: "Second team",
      username: "teamsecond",
      modelProvider: "mock",
      modelId: "mock-1",
      instructions: "Check the facts.",
    }),
  );
  await f.su.query("update app.agents set status='ready' where id=$1 and scope='team'", [newBot.id]);
  const valid = await reviewTransfer(f, s.draft({ kind: "handoff", agentId: newBot.id }));
  const delivered = await ok(send(valid.confirm));
  const rows = await f.su.query(
    "select payload from app.stream_events where stream_id=$1 and type='agent.mention.v1' and payload->'message'->>'id'=$2",
    [`cell:${f.orgA}`, delivered.threadRootId],
  );
  expect(rows.rows).toHaveLength(1);
  expect(rows.rows[0].payload.threadHistory).toEqual([]);
  expect(JSON.stringify(rows.rows[0].payload)).not.toContain(s.dmId);
  expect(
    (await f.su.query("select status,requester_user_id,agent_id from app.bot_tasks where id=$1", [taskId]))
      .rows,
  ).toEqual([{ status: "stopped", requester_user_id: f.samId, agent_id: s.agentId }]);
}, 120000);
