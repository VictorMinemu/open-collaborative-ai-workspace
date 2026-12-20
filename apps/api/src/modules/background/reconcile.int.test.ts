import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper, helperRecords } from "../../testing-helper-delivery";
import { answerHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { taskRow } from "../../testing-tasks";
import { dueBackground } from "./occurrences";

const f = useBackground();
it("reclaims lost deliveries and admitted children once with no replay, cross-tenant effects, or second debit", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      a = await p.launch("Lost"),
      b = await p.launch("In flight");
    const x = await dispatchTestHelper(core, p, a.helperId),
      y = await dispatchTestHelper(core, p, b.helperId);
    await y.accepted();
    const task = await taskRow(s, p.taskId);
    const ids = [(await x.row()).id, (await y.row()).id];
    await s.su.query(
      "update app.background_executions set lease_until=now()-interval '1 second' where id=any($1::uuid[])",
      [ids],
    );
    const due = await dueBackground(core, new Date());
    expect(
      due
        .filter((r) => r.kind === "execution")
        .map((r) => r.id)
        .sort(),
    ).toEqual(ids.sort());
    const enqueue = async (organizationId: string) => {
      for (const executionId of ids)
        await core.db.withTenant({ organizationId }, (tx) =>
          core.jobs.sendInTx(tx, "background.reconcile", { organizationId, executionId }),
        );
      await core.jobs.drain("background.reconcile");
    };
    await enqueue(s.orgB);
    expect((await x.row()).state).toBe("queued");
    expect((await y.row()).state).toBe("admitted");
    await enqueue(s.orgA);
    await enqueue(s.orgA);
    expect((await p.rows()).map((h) => h.status)).toEqual(["interrupted", "interrupted"]);
    expect((await x.admit()).status).toBe(404);
    expect((await answerHelper(y)).status).toBe(404);
    for (const c of [x, y]) {
      expect((await c.turn()).stopped_at).toBeTruthy();
      expect((await c.row()).state).toBe("cancelled");
      expect(await helperRecords(p, c.input.laneId)).toHaveLength(1);
    }
    expect((await taskRow(s, p.taskId)).turns_used).toBe(task.turns_used);
  });
});
