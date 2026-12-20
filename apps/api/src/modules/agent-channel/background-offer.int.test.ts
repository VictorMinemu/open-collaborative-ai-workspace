import { randomUUID } from "node:crypto";
import { BACKGROUND_TOOLS, BUILTIN_TOOLS as T, TURN_TOOLS_MAX, TurnContext } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { helperParent } from "../../testing-helpers";
import { missionClient } from "../../testing-missions";
import { withPrivateCell } from "../../testing-private";
import { startReview } from "../../testing-reviews";
import { ok, type Res } from "../../testing-sandbox";
import {
  continuedTask,
  deliverTaskTurn,
  drainTaskJobs,
  reportTurnDone,
  taskEvents,
} from "../../testing-tasks";

const f = useBackground();
const commands = [T.subagentLaunch, T.subagentList, T.subagentSend, T.subagentStop];
function exact(raw: unknown, expected: string[]) {
  const { tools, toolFlags } = TurnContext.parse(raw);
  expect(tools.filter((t) => BACKGROUND_TOOLS.some((b) => b === t))).toEqual(expected);
  expect(tools.length).toBeLessThanOrEqual(TURN_TOOLS_MAX);
  expect(new Set(tools).size).toBe(tools.length);
  for (const name of BACKGROUND_TOOLS) expect(Object.hasOwn(toolFlags, name)).toBe(expected.includes(name));
  for (const name of ["sessions_spawn", "sessions_send", "subagents", "exec", "shell"])
    expect(tools).not.toContain(name);
  return tools;
}
it("keeps legacy cells on ordinary task tools and cannot add a helper after delivery", async () => {
  const { s } = f.get();
  const { taskId, start } = await continuedTask(s, { who: s.sam, conversationId: s.samDm, handle: null });
  await drainTaskJobs(s);
  const event = (await taskEvents(s, taskId))[0];
  if (!event) throw new Error("Missing continuation");
  const existing = exact(start.turn, [T.missionPropose]);
  expect(existing).toEqual(
    expect.arrayContaining(["ocw_react", "ocw_search", "ocw_recall", "ocw_memory_search", T.taskStart]),
  );
  expect(exact(event.turn, [])).toContain(T.taskFinish);
  await withPrivateCell(s, async () => {
    const response = await s.cell("/subagents/launch", {
      agentId: s.scoutId,
      eventId: event.eventId,
      name: "Lookup",
      assignment: "Read the dates",
      requestId: randomUUID(),
    });
    expect(response.body).toMatchObject({ ok: false, code: "not_in_turn" });
  });
  expect((await s.sam.request("POST", `/api/v1/bot-tasks/${taskId}/stop`, {})).status).toBe(200);
});
it("separates a scoped parent, restricted helper, revoked permission, mission and silent review", async () => {
  const fixture = f.get(),
    { s, core, boardId, cardId } = fixture;
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const parent = exact(p.turn.turn, commands);
    const first = await p.launch("Check");
    const h = await dispatchTestHelper(core, p, first.helperId);
    const child = exact((await h.accepted()).turn, [T.subagentResult]);
    for (const name of child) if (name !== T.subagentResult) expect(parent).toContain(name);
    for (const name of [
      "ocw_react",
      "ocw_ask",
      "ocw_agent_card",
      "ocw_browser_open",
      "ocw_sandbox_exec",
      "ocw_task_finish",
      "ocw_consult_agent",
    ])
      expect(child).not.toContain(name);
    const second = await p.launch("Another check");
    await ok(
      s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}/capabilities`, {
        longTasks: false,
      }) as Promise<Res>,
    );
    try {
      await core.jobs.drain("background.helper");
      expect(
        (
          await s.su.query("select event_id from app.background_executions where helper_id=$1", [
            second.helperId,
          ])
        ).rowCount,
      ).toBe(0);
      expect((await h.call("/subagents/result", { status: "unresolved", claims: [] })).status).toBe(404);
    } finally {
      await ok(
        s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}/capabilities`, {
          longTasks: true,
        }) as Promise<Res>,
      );
    }
    await ok(s.sam.request("POST", `${p.url}/stop`, {}) as Promise<Res>);
    const client = missionClient(s.sam, s.scoutId, boardId, cardId);
    const mission = await client.accept(await client.create());
    if (!mission.taskId) throw new Error("Missing accepted task");
    const [turn] = await taskEvents(s, mission.taskId);
    exact(turn?.turn, [T.missionProgress, ...commands]);
    expect(turn?.turn.mission).toBeDefined();
    await ok(s.sam.request("POST", `/api/v1/bot-tasks/${mission.taskId}/stop`, {}) as Promise<Res>);
    const review = await startReview(fixture);
    expect(exact((await review.admit()).turn, [])).toEqual([]);
  });
});
it("never offers private or mission controls in a research continuation", async () => {
  const { s } = f.get();
  const bot = await s.newBot(`Check${randomUUID().slice(0, 7)}`);
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${bot.id}/capabilities`, { internet: true }) as Promise<Res>,
  );
  await withPrivateCell(s, async () => {
    const start = await deliverTaskTurn(s, {
      who: s.sam,
      conversationId: bot.dm,
      handle: null,
      agentId: bot.id,
    });
    expect(exact(start.turn, [T.missionPropose])).toContain("ocw_research_start");
    const origin = { agentId: bot.id, eventId: start.eventId };
    expect(
      (await s.cell("/research/start", { ...origin, question: "Which release needs a review?" })).body,
    ).toMatchObject({ ok: true });
    const id = (await s.su.query("select task_id from app.agent_turns where event_id=$1", [start.eventId]))
      .rows[0].task_id;
    await ok(reportTurnDone(s, start.eventId, "replied", { agentId: bot.id }));
    await drainTaskJobs(s);
    const [next] = await taskEvents(s, id);
    expect(exact(next?.turn, [])).toContain("ocw_research_plan");
  });
});
