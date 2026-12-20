import { randomUUID } from "node:crypto";
import { MissionView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { exampleMission } from "../../testing-missions";
import { ok, type Res } from "../../testing-sandbox";
import { deliverTaskTurn } from "../../testing-tasks";

const f = useBackground();
it("posts one review link on an ordinary human request without starting or accepting a task", async () => {
  const { s } = f.get();
  const turn = await deliverTaskTurn(s, { who: s.sam, conversationId: s.samDm, handle: null });
  const input = {
    eventId: turn.eventId,
    agentId: s.scoutId,
    requestId: randomUUID(),
    plan: exampleMission(),
  };
  const send = () => s.cell("/missions/propose", input);
  const result = await ok(send());
  expect(result.ok).toBe(true);
  expect(await ok(send())).toEqual(result);
  const url = `/api/v1/missions/${result.missionId}`;
  const view = MissionView.parse(await ok(s.sam.request("GET", url) as Promise<Res>));
  expect(view).toMatchObject({
    agentId: s.scoutId,
    conversationId: s.samDm,
    rootMessageId: null,
    plan: input.plan,
    status: "draft",
    taskId: null,
    canDecide: true,
  });
  expect((await s.alex.request("GET", url)).status).toBe(404);
  expect((await s.eve.request("GET", url)).status).toBe(404);
  const links = (
    await s.su.query("select body from app.messages where conversation_id=$1 and body like $2", [
      s.samDm,
      `%${result.missionId}%`,
    ])
  ).rows;
  expect(links).toHaveLength(1);
  expect(links[0].body).toContain(`/agent/${s.scoutId}/missions/${result.missionId}`);
  expect((await s.su.query("select id from app.bot_tasks")).rowCount).toBe(0);
  expect((await s.cell("/missions/propose", { ...input, userId: s.samId })).status).toBe(400);
  await s.su.query("update app.agent_turns set origin_kind='automation' where event_id=$1", [turn.eventId]);
  expect((await ok(s.cell("/missions/propose", { ...input, requestId: randomUUID() }))).code).toBe(
    "not_in_turn",
  );
});
