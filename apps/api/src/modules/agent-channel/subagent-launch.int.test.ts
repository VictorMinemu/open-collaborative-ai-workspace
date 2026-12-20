import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { taskRow } from "../../testing-tasks";

const f = useBackground();
it("allocates five permanent slots under concurrent launches and keeps the original event, task and authority", async () => {
  const { s } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      before = await taskRow(s, p.taskId);
    const requestId = randomUUID();
    const args = { requestId, references: [p.reference] };
    const [one, two] = await Promise.all([p.launch("Notes", args), p.launch("Notes", args)]);
    expect(one).toMatchObject({ ok: true, status: "queued" });
    expect(two).toEqual(one);
    expect((await p.launch("Other", args)).code).toBe("conflict");
    expect((await p.launch("ＮＯＴＥＳ")).code).toBe("name_conflict");
    const rest = await Promise.all(Array.from({ length: 5 }, (_, i) => p.launch(`Reviewer ${i}`)));
    expect(rest.filter((r) => r.ok)).toHaveLength(4);
    expect(rest.find((r) => !r.ok)?.code).toBe("limit");
    const rows = await p.rows();
    expect(rows.map((r) => r.slot)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.every((r) => r.parent_event_id === p.origin.eventId && r.sequence === 1)).toBe(true);
    expect((await p.stop(one.helperId)).status).toBe("stopped");
    expect((await p.launch("Replacement")).code).toBe("limit");
    expect(await p.rows()).toHaveLength(5);
    expect(await taskRow(s, p.taskId)).toMatchObject({
      turns_used: before.turns_used,
      current_event_id: p.origin.eventId,
    });
    expect(
      (
        await s.cell("/subagents/launch", {
          ...p.origin,
          agentId: randomUUID(),
          requestId: randomUUID(),
          name: "Fake",
          assignment: "Check",
        })
      ).status,
    ).toBe(404);
  });
});
