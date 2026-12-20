import { BUILTIN_TOOLS } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { missionClient } from "../../testing-missions";
import { taskEventId } from "./tasks";

const f = useBackground();
it("rolls back a metering refusal, then commits one real card, ledger turn, origin and durable first task event", async () => {
  const { s, boardId, cardId } = f.get();
  const client = missionClient(s.sam, s.scoutId, boardId, cardId);
  const draft = await client.create();
  await s.su.query(
    "insert into app.agent_usage_daily(organization_id,agent_id,day,turns) values ($1,$2,(now() at time zone 'UTC')::date,1000000) on conflict (organization_id,agent_id,day) do update set turns=1000000",
    [s.orgA, s.scoutId],
  );
  const count = async () =>
    (
      await s.su.query(
        "select (select count(*)::int from app.bot_tasks) as tasks,(select count(*)::int from app.message_cards where kind='task') as cards,(select count(*)::int from app.stream_events where type='agent.task.v1') as delivered",
      )
    ).rows[0];
  expect((await client.decide(draft)).status).toBe(409);
  expect(await count()).toEqual({ tasks: 0, cards: 0, delivered: 0 });
  expect((await client.detail(draft)).status).toBe("draft");
  await s.su.query("update app.agent_usage_daily set turns=0 where agent_id=$1", [s.scoutId]);
  const accepted = await client.accept(draft);
  const taskId = accepted.taskId;
  if (!taskId) throw new Error("Missing mission task");
  const eventId = taskEventId(taskId, 0);
  const task = (await s.su.query("select * from app.bot_tasks where id=$1", [taskId])).rows[0];
  expect(task).toMatchObject({
    kind: "task",
    requester_user_id: s.samId,
    started_event_id: eventId,
    current_event_id: eventId,
    thread_root_id: cardId,
    turns_used: 1,
    wait_seq: 1,
    status: "running",
    max_turns: accepted.maxTurns,
  });
  const turn = (
    await s.su.query(
      "select task_id,agent_id,user_id,origin_kind,origin_ref,message_id from app.agent_turns where event_id=$1",
      [eventId],
    )
  ).rows[0];
  expect(turn).toMatchObject({
    task_id: taskId,
    agent_id: s.scoutId,
    user_id: s.samId,
    origin_kind: "task",
    origin_ref: taskId,
    message_id: task.card_message_id,
  });
  const event = (
    await s.su.query("select payload from app.stream_events where type='agent.task.v1' and stream_id=$1", [
      `cell:${s.orgA}`,
    ])
  ).rows[0].payload;
  expect(event).toMatchObject({
    eventId,
    task: { taskId, reason: "continue" },
    thread: { rootMessageId: cardId },
    turn: { task: { goal: draft.plan.objective, turnsUsed: 1 } },
  });
  expect(event.turn.tools).toContain(BUILTIN_TOOLS.taskContinue);
  expect(event.turn.tools).not.toContain(BUILTIN_TOOLS.taskStart);
  expect(event.turn.approval).toBeUndefined();
  expect(await client.accept(draft)).toEqual(accepted);
  expect(await count()).toEqual({ tasks: 1, cards: 1, delivered: 1 });
});
