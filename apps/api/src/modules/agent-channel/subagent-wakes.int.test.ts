import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { answerHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok } from "../../testing-sandbox";
import { drainTaskJobs, finishAs, reportTurnDone, taskEvents, taskRow } from "../../testing-tasks";
import { createPermissionService } from "../organization";
import { tickBotTasks } from "./task-wakes";

const f = useBackground();
it.each(["before", "after", "together"])(
  "releases one synthesis with the final result %s the parent done, across tick and duplicate jobs",
  (order) => {
    const { s, core } = f.get();
    return withPrivateCell(s, async () => {
      const p = await helperParent(s),
        a = await p.launch("One"),
        b = await p.launch("Two");
      const x = await dispatchTestHelper(core, p, a.helperId),
        y = await dispatchTestHelper(core, p, b.helperId);
      await x.accepted();
      await y.accepted();
      const before = await taskRow(s, p.taskId);
      expect((await ok(finishAs(s, p.turn, { outcome: "done", summary: "Too early" }))).code).toBe(
        "task_busy",
      );
      await ok(answerHelper(y));
      const parent = () => ok(reportTurnDone(s, p.origin.eventId));
      const last = () => ok(answerHelper(x));
      const tick = () => tickBotTasks(core, { perms: createPermissionService(core) });
      if (order === "together") await Promise.all([parent(), last()]);
      else {
        if (order === "after") await parent();
        else await last();
        await tick();
        await drainTaskJobs(s);
        expect(await taskEvents(s, p.taskId)).toHaveLength(1);
        expect(await taskRow(s, p.taskId)).toMatchObject({ nudged: false, turns_used: before.turns_used });
        if (order === "after") await last();
        else await parent();
      }
      await parent();
      await tick();
      await drainTaskJobs(s);
      await drainTaskJobs(s);
      const events = await taskEvents(s, p.taskId);
      expect(events).toHaveLength(2);
      expect(events[1]?.task).toMatchObject({ taskId: p.taskId, reason: "continue", helpersReady: true });
      expect(events[1]?.turn.tainted).toBe(true);
      expect(await taskRow(s, p.taskId)).toMatchObject({
        status: "running",
        current_event_id: events[1]?.eventId,
        turns_used: before.turns_used + 1,
        nudged: false,
      });
      expect(
        (await s.su.query("select consumed_at from app.helper_batches where task_id=$1", [p.taskId])).rows[0]
          ?.consumed_at,
      ).toBeTruthy();
      const visible = await ok(
        s.cell("/subagents/list", { agentId: s.scoutId, eventId: events[1]?.eventId }),
      );
      expect(visible.items.map((h: { claims: unknown[] }) => h.claims.length)).toEqual([1, 1]);
    });
  },
);
