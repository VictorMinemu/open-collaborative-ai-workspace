import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { taskRow } from "../../testing-tasks";

const f = useBackground();
it("charges once only after lane entry, consumes its own mailbox and preserves the parent cursor and synthesis reserve", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async (offer) => {
    const p = await helperParent(s);
    const before = await taskRow(s, p.taskId);
    const usage = async () =>
      Number(
        (
          await s.su.query("select sum(turns) as turns from app.agent_usage_daily where agent_id=$1", [
            s.scoutId,
          ])
        ).rows[0]?.turns,
      );
    const prior = await usage();
    const { helperId } = await p.launch("Reader", { references: [p.reference] });
    const h = await dispatchTestHelper(core, p, helperId);
    expect(h.input).toMatchObject({ connectionId: offer.connectionId, laneId: helperId });
    expect(await p.send(helperId, "Follow the original source")).toMatchObject({ ok: true });
    expect(await usage()).toBe(prior);
    expect((await s.cell("/background/admit", h.input)).status).toBe(404);
    const competing = await Promise.all([h.admit(), h.admit()]);
    expect(competing.map((r) => r.status).sort()).toEqual([200, 404]);
    expect(competing.find((r) => r.status === 200)?.body).toMatchObject({
      eventId: h.input.eventId,
      mailbox: ["Follow the original source"],
      references: [p.reference],
      turn: { memory: [], now: null },
    });
    expect(await h.row()).toMatchObject({ state: "admitted", ordinal: 1 });
    expect((await p.rows())[0]).toMatchObject({ status: "running", mailbox: [] });
    expect((await h.admit()).status).toBe(404);
    expect(await taskRow(s, p.taskId)).toMatchObject({
      turns_used: Number(before.turns_used) + 1,
      wait_seq: before.wait_seq,
      current_event_id: before.current_event_id,
    });
    expect(await usage()).toBe(prior + 1);
    await p.stop(helperId);
    expect((await h.admit()).status).toBe(404);
    expect((await h.turn()).stopped_at).toBeTruthy();
    expect(await usage()).toBe(prior + 1);
  });
});
it("does not spend a stopped reservation or the last remaining parent turn", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      before = await taskRow(s, p.taskId);
    const a = await p.launch("Stopped"),
      b = await p.launch("Last");
    const one = await dispatchTestHelper(core, p, a.helperId),
      two = await dispatchTestHelper(core, p, b.helperId);
    await p.stop(a.helperId);
    expect((await one.admit()).status).toBe(404);
    await s.su.query("update app.bot_tasks set max_turns=turns_used+1 where id=$1", [p.taskId]);
    expect((await two.admit()).status).toBe(404);
    expect((await p.rows()).map((r) => r.status)).toEqual(["stopped", "interrupted"]);
    expect((await taskRow(s, p.taskId)).turns_used).toEqual(before.turns_used);
  });
});
