import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { taskRow } from "../../testing-tasks";
import { markSessionOutputRead } from "./claim";
import { promoteTaskMark } from "./private-budget";

const f = useBackground();
it("carries untrusted output and signed-in session restrictions to both siblings, the root, and a later helper", async () => {
  const { s, core, webPage } = f.get();
  await s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}/capabilities`, { internet: true });
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      a = await p.launch("Alpha"),
      b = await p.launch("Beta");
    const x = await dispatchTestHelper(core, p, a.helperId),
      y = await dispatchTestHelper(core, p, b.helperId);
    await x.accepted();
    await y.accepted();
    expect((await x.call("/web/read", { targets: [webPage] })).status).toBe(200);
    expect((await y.turn()).tainted).toBe(true);
    expect((await taskRow(s, p.taskId)).tainted).toBe(true);
    await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, async (tx) => {
      await markSessionOutputRead(tx, p.origin.eventId);
      await promoteTaskMark(tx, y.input.eventId, "memberData");
    });
    const c = await p.launch("Gamma");
    const z = await dispatchTestHelper(core, p, c.helperId);
    expect((await z.accepted()).turn.tainted).toBe(true);
    const { rows } = await s.su.query(
      "select tainted,member_data,session_output_read from app.agent_turns where task_id=$1 and (private_kind='helper' or event_id=$2)",
      [p.taskId, p.origin.eventId],
    );
    expect(rows).toHaveLength(4);
    for (const row of rows)
      expect(row).toEqual({ tainted: true, session_output_read: true, member_data: true });
  });
});
it("a lost lease or deleted source prevents subsequent reads even over the right connection", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      a = await p.launch("Source", { references: [p.reference] }),
      b = await p.launch("Timeout");
    const x = await dispatchTestHelper(core, p, a.helperId),
      y = await dispatchTestHelper(core, p, b.helperId);
    await x.accepted();
    await y.accepted();
    await s.su.query("update app.messages set deleted_at=now(),body='',mentions='[]' where id=$1", [
      p.reference.id,
    ]);
    await s.su.query(
      "update app.background_executions set lease_until=now()-interval '1 second' where event_id=$1",
      [y.input.eventId],
    );
    for (const h of [x, y]) {
      expect([403, 404]).toContain((await h.call("/search", { query: "private" })).status);
      expect([403, 404]).toContain((await h.call("/memory/list")).status);
      expect((await h.turn()).search_calls).toBe(0);
    }
  });
});
