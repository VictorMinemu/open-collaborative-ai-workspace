import { BACKGROUND_TOOLS, BUILTIN_TOOLS as T } from "@ocw/contracts";
import { expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import { useBackground } from "../../testing-background";
import { missionClient } from "../../testing-missions";
import { endInterviewForTest } from "../../testing-onboarding";
import { withPrivateCell } from "../../testing-private";
import { deliverTaskTurn, taskEvents } from "../../testing-tasks";

const f = useBackground();
it("limits proposal, progress and helper coordination to each eligible ordinary turn", async () => {
  const { s, personal, dm } = f.get();
  const interview = await deliverTaskTurn(s, {
    who: s.sam,
    conversationId: dm,
    agentId: personal,
    handle: null,
  });
  expect(interview.turn.tools).not.toContain(T.missionPropose);
  await endInterviewForTest(s.su, personal);
  await finishFixtureTurns(s.stack, s.su, dm);
  const person = await deliverTaskTurn(s, {
    who: s.sam,
    conversationId: dm,
    agentId: personal,
    handle: null,
  });
  const background = (tools: string[]) => tools.filter((t) => BACKGROUND_TOOLS.some((n) => n === t));
  expect(background(person.turn.tools)).toEqual([T.missionPropose]);
  await finishFixtureTurns(s.stack, s.su, dm);
  const c = missionClient(s.sam, personal, dm);
  const accepted = await c.accept(await c.create());
  const [first] = await taskEvents(s, accepted.taskId ?? "");
  expect(background(first?.turn.tools)).toEqual([T.missionProgress]);
  expect(first?.turn.mission).toMatchObject({ plan: accepted.plan, version: accepted.version, step: 1 });
  await finishFixtureTurns(s.stack, s.su, dm);
  const reader = await deliverTaskTurn(s, {
    who: s.sam,
    conversationId: dm,
    agentId: personal,
    handle: null,
  });
  expect(background(reader.turn.tools)).toEqual([]);
  expect(reader.turn.mission).toBeUndefined();
  await withPrivateCell(s, async () => {
    const client = missionClient(s.sam, s.scoutId, s.samDm);
    const linked = await client.accept(await client.create());
    const [main] = await taskEvents(s, linked.taskId ?? "");
    expect(background(main?.turn.tools)).toEqual(BACKGROUND_TOOLS.slice(1, 6));
    expect(main?.turn.tools).not.toContain(T.subagentResult);
  });
});
