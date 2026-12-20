import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { privatePost } from "../../testing-reviews";
import { taskRow } from "../../testing-tasks";

const f = useBackground();
it("binds the live connection and lane headers to the request’s event and bot", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      { helperId } = await p.launch();
    const h = await dispatchTestHelper(core, p, helperId);
    for (const patch of [
      { connectionId: randomUUID() },
      { laneId: randomUUID() },
      { agentId: randomUUID() },
      { eventId: randomUUID() },
    ]) {
      const forged = { ...h.input, ...patch };
      expect((await h.request("/background/admit", forged)).status).toBe(404);
      // The admit headers carry only the connection and lane. Agent and event
      // travel in the body, so changing those in the header source alone would
      // send the original, valid request and actually consume its single debit.
      if ("connectionId" in patch || "laneId" in patch)
        expect((await privatePost(s, forged, "/background/admit", h.input)).status).toBe(404);
      expect((await privatePost(s, forged, "/background/admit", forged)).status).toBe(404);
      expect((await h.row()).admitted_at).toBeNull();
    }
    await withPrivateCell(s, async (other) => {
      expect((await h.admit()).status).toBe(404);
      const replacement = { ...h.input, connectionId: other.connectionId };
      expect((await privatePost(s, replacement, "/background/admit", replacement)).status).toBe(404);
      expect((await h.row()).admitted_at).toBeNull();
    });
  });
});
it("revalidates the assigned reference, model and lease before a single debit", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      before = await taskRow(s, p.taskId);
    const a = await p.launch("Source", { references: [p.reference] }),
      b = await p.launch("Lease"),
      c = await p.launch("Model");
    const source = await dispatchTestHelper(core, p, a.helperId),
      lease = await dispatchTestHelper(core, p, b.helperId),
      model = await dispatchTestHelper(core, p, c.helperId);
    await s.su.query("update app.messages set deleted_at=now(),body='',mentions='[]' where id=$1", [
      p.reference.id,
    ]);
    await s.su.query(
      "update app.background_executions set lease_until=now()-interval '1 second' where event_id=$1",
      [lease.input.eventId],
    );
    await s.su.query("update app.background_executions set model_revision=repeat('0',64) where event_id=$1", [
      model.input.eventId,
    ]);
    for (const h of [source, lease, model]) expect((await h.admit()).status).toBe(404);
    expect((await taskRow(s, p.taskId)).turns_used).toEqual(before.turns_used);
    expect((await p.rows()).map((r) => r.status)).toEqual(["interrupted", "interrupted", "interrupted"]);
  });
});
