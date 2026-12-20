import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { setTask, taskRow } from "../../testing-tasks";

const f = useBackground();
it("rejects an invalid source and a missing cell and reserves one synthesis turn before accepting another child", async () => {
  const { s } = f.get();
  const p = await withPrivateCell(s, () => helperParent(s));
  expect((await p.launch()).code).toBe("unsupported");
  await withPrivateCell(s, async () => {
    expect((await p.launch("Fact", { references: [{ ...p.reference, id: randomUUID() }] })).code).toBe(
      "invalid_evidence",
    );
    const row = await taskRow(s, p.taskId);
    await setTask(s, p.taskId, { turns_used: row.max_turns - 2 });
    expect((await p.launch()).ok).toBe(true);
    expect((await p.launch("Extra")).code).toBe("limit");
    expect((await taskRow(s, p.taskId)).turns_used).toBe(row.max_turns - 2);
    expect(await p.rows()).toHaveLength(1);
    await s.su.query("update app.bot_tasks set kind='research' where id=$1", [p.taskId]);
    expect((await p.launch("Not ordinary")).code).toBe("not_in_turn");
  });
});
