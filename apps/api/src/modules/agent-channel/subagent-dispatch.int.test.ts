import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper, helperRecords } from "../../testing-helper-delivery";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { taskRow } from "../../testing-tasks";
import { approvalParent } from "../approval";

const f = useBackground();
it("links the server slot before unique publication even across the wait between parent turns", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const { helperId } = await p.launch("Build reader");
    await s.su.query("update app.agent_turns set done_at=now() where event_id=$1", [p.origin.eventId]);
    await s.su.query("update app.bot_tasks set status='waiting',wait_seq=wait_seq+1 where id=$1", [p.taskId]);
    const before = await taskRow(s, p.taskId);
    const x = await dispatchTestHelper(core, p, helperId);
    const binding = await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      approvalParent(tx, x.input.eventId),
    );
    expect(binding).toMatchObject({
      id: helperId,
      name: "Build reader",
      turn: {
        eventId: p.origin.eventId,
        userId: s.samId,
        agentId: s.scoutId,
        taskId: p.taskId,
        conversationId: s.samDm,
      },
    });
    expect(
      await core.db.withTenant({ organizationId: s.orgB, userId: s.eveId }, (tx) =>
        approvalParent(tx, x.input.eventId),
      ),
    ).toBeNull();
    expect(JSON.stringify(x.event)).not.toMatch(/Build reader|approved delivery facts/);
    await core.db.withTenant({ organizationId: s.orgA }, (tx) =>
      core.jobs.sendInTx(tx, "background.helper", { organizationId: s.orgA, helperId }),
    );
    await core.jobs.drain("background.helper");
    expect(await helperRecords(p, helperId)).toHaveLength(1);
    await x.accepted();
    expect(await taskRow(s, p.taskId)).toMatchObject({
      wait_seq: before.wait_seq,
      current_event_id: before.current_event_id,
      status: "waiting",
    });
  });
});
it("neither dispatches nor charges a stopped anchor or a delivery through the wrong organization", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      { helperId } = await p.launch();
    const before = await taskRow(s, p.taskId);
    await s.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [p.origin.eventId]);
    await core.db.withTenant({ organizationId: s.orgB }, (tx) =>
      core.jobs.sendInTx(tx, "background.helper", { organizationId: s.orgB, helperId }),
    );
    await core.jobs.drain("background.helper");
    expect(await helperRecords(p, helperId)).toEqual([]);
    expect((await p.rows())[0]?.status).toBe("interrupted");
    expect((await taskRow(s, p.taskId)).turns_used).toBe(before.turns_used);
  });
});
