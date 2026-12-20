import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS as T, TurnContext } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { withPrivateCell } from "../../testing-private";
import { continueAs, continuedTask, drainTaskJobs, reportTurnDone, taskEvents } from "../../testing-tasks";
import { createPermissionService } from "../organization";
import { privateTurnPolicy } from "./private-policy";

const f = useBackground();
it("rebuilds from an exact live task parent, retaining restrictions across a finished parent and rejecting policy or model drift", async () => {
  const { s, core } = f.get();
  const owner = { organizationId: s.orgA, userId: s.samId };
  await withPrivateCell(s, async () => {
    const { taskId } = await continuedTask(s, { who: s.sam, conversationId: s.samDm, handle: null });
    await drainTaskJobs(s);
    const [event] = await taskEvents(s, taskId);
    if (!event) throw new Error("No continuation");
    expect(event.turn.tools).toContain(T.subagentLaunch);
    const input = {
      kind: "helper" as const,
      taskId,
      agentId: s.scoutId,
      conversationId: s.samDm,
      parentEventId: event.eventId as string,
    };
    const read = (args = input, as = owner) =>
      core.db.withTenant(as, (tx) => privateTurnPolicy(tx, core, createPermissionService(core), args));
    const initial = await read();
    const turn = TurnContext.parse(initial?.turn);
    expect(turn.task).toBeUndefined();
    expect(turn.memory).toEqual([]);
    expect(turn.tools).toContain(T.subagentResult);
    for (const tool of turn.tools) if (tool !== T.subagentResult) expect(event.turn.tools).toContain(tool);
    expect(
      turn.tools.some((t) =>
        /ocw_(browser|sandbox|task|ask|chat|consult|agent_card|research|mission|work_)/.test(t),
      ),
    ).toBe(false);
    expect(await read({ ...input, agentId: randomUUID() })).toBeNull();
    expect(await read({ ...input, taskId: randomUUID() })).toBeNull();
    expect(await read(input, { organizationId: s.orgB, userId: s.eveId })).toBeNull();
    expect(await read(input, { ...owner, userId: s.alexId })).toBeNull();
    await s.su.query("update app.agent_turns set tainted=true,member_data=true where event_id=$1", [
      input.parentEventId,
    ]);
    expect((await continueAs(s, event, { afterSeconds: 600 })).body).toMatchObject({ ok: true });
    expect((await reportTurnDone(s, input.parentEventId)).status).toBe(200);
    expect(await read()).toMatchObject({ memberData: true, turn: { tainted: true } });
    await s.su.query(
      "update app.agents set capabilities=capabilities||jsonb_build_object('longTasks',false) where id=$1",
      [s.scoutId],
    );
    expect(await read()).toBeNull();
    await s.su.query(
      "update app.agents set capabilities=capabilities||jsonb_build_object('longTasks',true),model_id='different-test-model' where id=$1",
      [s.scoutId],
    );
    expect(await read()).toBeNull();
  });
});
