import { randomUUID } from "node:crypto";
import { BACKGROUND_TOOLS, BUILTIN_TOOLS, Id } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "./testing-background";
import { exampleMission, missionClient } from "./testing-missions";
import { withPrivateCell } from "./testing-private";
import { ok, type Res } from "./testing-sandbox";

const f = useBackground();
async function lifecycle() {
  const { s } = f.get();
  return (
    await s.su.query(`select (select count(*) from app.bot_tasks) as tasks,
 (select count(*) from app.missions) as missions,
 (select count(*) from app.task_helpers) as helpers,
 (select count(*) from app.background_executions) as private_runs,
 (select count(*) from app.approval_requests) as approvals,
 (select sum(turns) from app.agent_usage_daily) as charged`)
  ).rows[0];
}

it("a signed inbound delivery stays read-only even while a private cell and its registration are live", async () => {
  const { s, core, feed, channelId } = f.get();
  await withPrivateCell(s, async () => {
    const id = randomUUID();
    await feed.send({ id });
    expect(await core.jobs.drain("automation.inbound")).toBeGreaterThan(0);
    expect(await core.jobs.drain("automation.fire")).toBeGreaterThan(0);
    const { rows } = await s.su.query<{
      event_id: string;
      tools: string[];
      tainted: boolean;
      user_id: string;
    }>(
      "select event_id,tools,tainted,user_id from app.agent_turns where agent_id=$1 and conversation_id=$2 and origin_kind='automation'",
      [s.scoutId, channelId],
    );
    expect(rows).toHaveLength(1);
    const turn = rows[0];
    if (!turn) throw new Error("No inbound turn");
    expect(turn).toMatchObject({ tainted: true, user_id: s.victorId });
    for (const tool of [...BACKGROUND_TOOLS, BUILTIN_TOOLS.taskStart]) expect(turn.tools).not.toContain(tool);
    const before = await lifecycle();
    const caller = { agentId: s.scoutId, eventId: turn.event_id, requestId: randomUUID() };
    const proposal = await s.cell("/missions/propose", { ...caller, plan: exampleMission() });
    expect(proposal.body).toMatchObject({ ok: false, code: "not_in_turn" });
    const child = await s.cell("/subagents/launch", {
      ...caller,
      name: "Delivery",
      assignment: "Compare the delivery dates",
    });
    expect(child.body).toMatchObject({ ok: false, code: "not_in_turn" });
    await feed.send({ id });
    await core.jobs.drain("automation.inbound");
    await core.jobs.drain("automation.fire");
    await core.jobs.drain("background.source");
    expect(await lifecycle()).toEqual(before);
  });
});

it("a personal agent's separate chats do not share mission decisions, review state or access with team members", async () => {
  const { s, personal, dm } = f.get();
  const newChat = await ok(
    s.sam.request("POST", `/api/v1/agents/${personal}/chats`, {
      body: "Compare the delivery dates",
    }) as Promise<Res>,
  );
  const chat = Id.parse(newChat.chat.id);
  const first = missionClient(s.sam, personal, dm);
  const second = missionClient(s.sam, personal, chat);
  const a = await first.create(),
    b = await second.create();
  expect(a.id).not.toBe(b.id);
  expect(a.actionHash).not.toBe(b.actionHash);
  const before = await lifecycle();
  for (const member of [s.alex, s.victor, s.eve]) {
    for (const draft of [a, b]) {
      const other = missionClient(member, personal, draft.conversationId);
      const read = await member.request("GET", other.path(draft));
      expect(read.status).toBe(404);
      expect(JSON.stringify(read.body)).not.toContain(draft.plan.objective);
      expect((await other.decide(draft)).status).toBe(404);
    }
  }
  expect((await second.decide({ ...b, actionHash: a.actionHash })).status).toBe(409);
  expect(await first.detail(a)).toMatchObject({ status: "draft", taskId: null, conversationId: dm });
  expect(await second.detail(b)).toMatchObject({ status: "draft", taskId: null, conversationId: chat });
  expect(await lifecycle()).toEqual(before);
  const accepted = await second.accept(b);
  expect(accepted).toMatchObject({ status: "accepted", taskStatus: "running", conversationId: chat });
  expect((await s.sam.request("POST", `/api/v1/bot-tasks/${accepted.taskId}/stop`, {})).status).toBe(200);
  expect(await second.detail(b)).toMatchObject({ taskStatus: "stopped" });
  expect(await first.detail(a)).toMatchObject({ status: "draft", taskId: null, conversationId: dm });
});
