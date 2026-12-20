import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { answerHelper, doneHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok } from "../../testing-sandbox";
import { taskRow } from "../../testing-tasks";

const f = useBackground();
it.each(["helper", "parent", "turn"])(
  "stops only the selected live child through the %s route",
  async (via) => {
    const { s, core } = f.get();
    await withPrivateCell(s, async () => {
      const p = await helperParent(s);
      const { helperId: id } = await p.launch("Dates"),
        sibling = await p.launch("Names");
      const x = await dispatchTestHelper(core, p, id),
        y = await dispatchTestHelper(core, p, sibling.helperId);
      await x.accepted();
      await y.accepted();
      expect((await p.send(id, "Check one more date")).ok).toBe(true);
      const before = await taskRow(s, p.taskId);
      const path = `/api/v1/agent-turns/${x.input.eventId}/stop`;
      expect((await s.eve.request("POST", path)).status).toBe(404);
      expect((await p.stopAs(id, s.eve)).status).toBe(404);
      if (via === "parent") expect((await p.stop(id)).ok).toBe(true);
      else if (via === "turn")
        expect(await ok(s.sam.request("POST", path))).toEqual({ stopped: true, alreadyStopped: false });
      else expect((await p.stopAs(id)).status).toBe(200);
      expect(await ok(s.sam.request("POST", path))).toMatchObject({ alreadyStopped: true });
      expect((await x.turn()).stopped_at).toBeTruthy();
      expect((await x.row()).state).toBe("cancelled");
      expect((await answerHelper(x)).status).toBe(404);
      expect((await doneHelper(x)).status).toBe(200);
      expect(await p.rows()).toMatchObject([{ status: "stopped", mailbox: [] }, { status: "running" }]);
      expect(await taskRow(s, p.taskId)).toMatchObject({
        status: "running",
        current_event_id: p.origin.eventId,
        wait_seq: before.wait_seq,
        turns_used: before.turns_used,
      });
      expect((await answerHelper(y)).status).toBe(200);
    });
  },
);
it("refuses a stale generic Stop for an older ordinal after the same helper got new instructions", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const { helperId: id } = await p.launch();
    const x = await dispatchTestHelper(core, p, id);
    await x.accepted();
    expect((await p.send(id, "Read the last update")).ok).toBe(true);
    await ok(answerHelper(x));
    const y = await dispatchTestHelper(core, p, id);
    await y.accepted();
    expect((await s.sam.request("POST", `/api/v1/agent-turns/${x.input.eventId}/stop`)).status).toBe(409);
    expect((await y.row()).state).toBe("admitted");
    expect((await y.turn()).stopped_at).toBeNull();
  });
});
