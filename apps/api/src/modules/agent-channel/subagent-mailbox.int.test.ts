import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";

const f = useBackground();
it("bounds outstanding messages independently from lifetime execution ordinal and sibling slots", async () => {
  const { s } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const a = (await p.launch("A")).helperId,
      b = (await p.launch("B")).helperId;
    const existing = Array.from({ length: 7 }, (_, i) => `Instruction ${i}`);
    await s.su.query("update app.task_helpers set mailbox=$2::jsonb where id=$1", [
      a,
      JSON.stringify(existing),
    ]);
    expect((await p.send(a, "Last")).ok).toBe(true);
    expect((await p.send(a, "Excess")).code).toBe("limit");
    expect((await p.rows())[0].mailbox).toEqual([...existing, "Last"]);
    await s.su.query("update app.task_helpers set mailbox='[]',sequence=5,status='waiting' where id=$1", [a]);
    expect((await p.send(a, "Sixth")).code).toBe("limit");
    expect((await p.send(b, "Independent")).ok).toBe(true);
    expect((await p.rows())[1]).toMatchObject({ sequence: 1, mailbox: ["Independent"] });
  });
});
