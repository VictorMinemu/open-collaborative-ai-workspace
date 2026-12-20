import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { answerHelper, doneHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok } from "../../testing-sandbox";
import { continueAs, reportTurnDone, taskRow } from "../../testing-tasks";

const f = useBackground();
it("separates private done and interruption from a running parent timer and from ordinary completion", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      a = await p.launch("First"),
      b = await p.launch("Second");
    const x = await dispatchTestHelper(core, p, a.helperId),
      y = await dispatchTestHelper(core, p, b.helperId);
    await x.accepted();
    await y.accepted();
    expect((await ok(continueAs(s, p.turn, { afterSeconds: 600 }))).ok).toBe(true);
    const before = await taskRow(s, p.taskId);
    expect((await reportTurnDone(s, x.input.eventId)).status).toBe(404);
    expect((await answerHelper(x)).status).toBe(200);
    for (const h of [x, y, y, x]) expect((await doneHelper(h)).status).toBe(200);
    expect((await p.rows()).map((r) => r.status)).toEqual(["complete", "interrupted"]);
    expect((await y.row()).state).toBe("cancelled");
    expect((await y.admit()).status).toBe(404);
    const after = await taskRow(s, p.taskId);
    expect(after).toMatchObject({
      status: "waiting",
      wait_kind: "timer",
      wake_at: before.wake_at,
      wait_seq: before.wait_seq,
      current_event_id: p.origin.eventId,
      turns_used: before.turns_used,
    });
    expect(
      (await s.su.query("select done_at from app.agent_turns where event_id=$1", [p.origin.eventId])).rows[0]
        ?.done_at,
    ).toBeNull();
  });
});
