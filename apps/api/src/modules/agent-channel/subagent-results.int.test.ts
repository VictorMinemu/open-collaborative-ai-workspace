import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { answerHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok } from "../../testing-sandbox";

const f = useBackground();
it("keeps only checked claims and prevents a sibling result or an arbitrary source entering the parent", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const a = await p.launch("A"),
      b = await p.launch("B"),
      c = await p.launch("C");
    const x = await dispatchTestHelper(core, p, a.helperId),
      y = await dispatchTestHelper(core, p, b.helperId),
      z = await dispatchTestHelper(core, p, c.helperId);
    for (const h of [x, y, z]) await h.accepted();
    expect(
      (await x.call("/subagents/result", { eventId: y.input.eventId, status: "unresolved", claims: [] }))
        .status,
    ).toBe(404);
    expect((await answerHelper(x, p.reference, "Visit https://example.test/")).status).toBe(400);
    expect(await ok(answerHelper(x))).toEqual({ ok: true, status: "complete" });
    expect((await answerHelper(x)).status).toBe(404);
    expect(
      await ok(answerHelper(y, { kind: "web", id: x.input.eventId, version: "S1", quote: "Other lane" })),
    ).toEqual({ ok: true, status: "unresolved" });
    expect(await ok(answerHelper(z, { ...p.reference, version: "42" }))).toEqual({
      ok: true,
      status: "unresolved",
    });
    const rows = await p.rows();
    expect(rows.map((r) => r.claims.length)).toEqual([1, 0, 0]);
    expect(rows[0]?.claims[0]).toMatchObject({ references: [p.reference] });
    expect((await p.list()).items.map((i: { claims: unknown[] }) => i.claims.length)).toEqual([1, 0, 0]);
    const {
      rows: [leaks],
    } = await s.su.query(
      "select count(*)::int as n from app.messages where body like '%verified the timestamp%'",
    );
    expect(leaks.n).toBe(0);
    expect((await x.row()).state).toBe("completed");
  });
});
it("delivers new instructions at the next ordinal and counts no sixth execution", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      a = await p.launch("One");
    for (let i = 1; i <= 5; i++) {
      const x = await dispatchTestHelper(core, p, a.helperId);
      const entry = await x.accepted();
      expect(entry.mailbox).toEqual(i === 1 ? [] : [`Instruction ${i}`]);
      expect((await x.row()).ordinal).toBe(i);
      if (i < 5) expect((await p.send(a.helperId, `Instruction ${i + 1}`)).ok).toBe(true);
      else expect((await p.send(a.helperId, "Sixth")).code).toBe("limit");
      expect(await ok(answerHelper(x))).toMatchObject({ status: i < 5 ? "queued" : "complete" });
    }
    const b = await p.launch("Two");
    const y = await dispatchTestHelper(core, p, b.helperId);
    await y.accepted();
    expect((await y.row()).ordinal).toBe(1);
    expect(
      (
        await s.su.query("select count(*)::int as n from app.background_executions where helper_id=$1", [
          a.helperId,
        ])
      ).rows[0]?.n,
    ).toBe(5);
  });
});
