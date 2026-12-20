import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { answerHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok } from "../../testing-sandbox";
import { continueAs, drainTaskJobs, reportTurnDone, setTask, taskEvents, taskRow } from "../../testing-tasks";
import { createPermissionService } from "../organization";
import { linkTaskProcess, onProcessEvent } from "./task-process-wakes";
import { tickBotTasks } from "./task-wakes";

const f = useBackground();
it("keeps the requested timer, rechecks sources on the eligible parent event and never puts child text in its stream", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      a = await p.launch("Evidence");
    const x = await dispatchTestHelper(core, p, a.helperId);
    await x.accepted();
    expect((await ok(continueAs(s, p.turn, { afterSeconds: 600 }))).ok).toBe(true);
    const before = await taskRow(s, p.taskId);
    await ok(reportTurnDone(s, p.origin.eventId));
    await ok(answerHelper(x));
    await drainTaskJobs(s);
    expect(await taskRow(s, p.taskId)).toMatchObject({
      status: "waiting",
      wait_kind: "timer",
      wake_at: before.wake_at,
      wait_seq: before.wait_seq,
    });
    expect(await taskEvents(s, p.taskId)).toHaveLength(1);
    await s.su.query("update app.messages set deleted_at=now(),body='',mentions='[]' where id=$1", [
      p.reference.id,
    ]);
    // The lost-job scan only recovers waits that have been overdue for a minute.
    await setTask(s, p.taskId, { wake_at: new Date(Date.now() - 2 * 60_000) });
    await tickBotTasks(core, { perms: createPermissionService(core) });
    await drainTaskJobs(s);
    const events = await taskEvents(s, p.taskId);
    expect(events).toHaveLength(2);
    expect(events[1]?.task).toMatchObject({ reason: "timer", helpersReady: true });
    expect(JSON.stringify(events)).not.toContain("verified the timestamp");
    const visible = await ok(s.cell("/subagents/list", { agentId: s.scoutId, eventId: events[1]?.eventId }));
    expect(visible.items[0].claims).toEqual([]);
  });
});

it.each(["before", "after"])(
  "preserves the process result when the helper settles %s the process",
  async (order) => {
    const { s, core } = f.get();
    await withPrivateCell(s, async () => {
      const p = await helperParent(s);
      const a = await p.launch("Check delivery");
      const x = await dispatchTestHelper(core, p, a.helperId);
      await x.accepted();
      const processId = randomUUID();
      await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
        linkTaskProcess(tx, { turn: { ...p.origin, taskId: p.taskId }, processId, timeoutSeconds: 300 }),
      );
      expect(await ok(continueAs(s, p.turn, { waitFor: { processId } }))).toMatchObject({
        ok: true,
        next: "on_process",
      });
      await ok(reportTurnDone(s, p.origin.eventId));
      const finish = () =>
        core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
          onProcessEvent(tx, core, {
            seq: 1,
            at: new Date().toISOString(),
            type: "process",
            target: { orgId: s.orgA, agentId: s.scoutId },
            processId,
            status: "exited",
            exitCode: 75,
            durationMs: 40,
          }),
        );
      const settle = () => ok(answerHelper(x));
      const earlier = order === "before" ? settle : finish;
      const later = order === "before" ? finish : settle;
      const before = await taskRow(s, p.taskId);
      await earlier();
      await drainTaskJobs(s);
      expect(await taskEvents(s, p.taskId)).toHaveLength(1);
      expect(await taskRow(s, p.taskId)).toMatchObject({
        status: "waiting",
        wait_kind: "process",
        wait_ref: processId,
        wait_seq: before.wait_seq,
        ...(order === "before" ? { wake_at: before.wake_at } : {}),
      });
      await later();
      await finish();
      await core.jobs.drain("bot_task.continue");
      const events = await taskEvents(s, p.taskId);
      expect(events).toHaveLength(2);
      expect(events[1]?.task).toMatchObject({
        taskId: p.taskId,
        helpersReady: true,
        reason: "process",
        process: {
          processId,
          status: "exited",
          exitCode: 75,
          durationMs: 40,
        },
      });
      await drainTaskJobs(s);
      expect(await taskEvents(s, p.taskId)).toHaveLength(2);
    });
  },
);
