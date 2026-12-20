import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok, type Res } from "../../testing-sandbox";
import { reportTurnDone } from "../../testing-tasks";

const world = useBackground();
it("never offers a private helper as the conversation's running turn or steering target", async () => {
  const { s, core } = world.get();
  await withPrivateCell(s, async () => {
    const parent = await helperParent(s);
    const { helperId } = await parent.launch("Research");
    const helper = await dispatchTestHelper(core, parent, helperId);
    await helper.accepted();
    const queue = () =>
      ok(s.sam.request("GET", `/api/v1/conversations/${s.samDm}/bot-queue`) as Promise<Res>);
    expect(await queue()).toMatchObject({ running: true, runningEventId: parent.origin.eventId });
    expect((await reportTurnDone(s, parent.origin.eventId)).status).toBe(200);
    const after = await queue();
    expect(JSON.stringify(after)).not.toContain(helper.input.eventId);
    expect(after).toMatchObject({ running: false, runningEventId: null, items: [] });
    expect((await parent.rows())[0]).toMatchObject({ status: "running" });
  });
});

it("allows queue recovery when only a private helper remains live", async () => {
  const { s, core } = world.get();
  await withPrivateCell(s, async () => {
    const parent = await helperParent(s);
    const { helperId } = await parent.launch("Reading");
    const helper = await dispatchTestHelper(core, parent, helperId);
    await helper.accepted();
    const message = await ok(
      s.sam.request("POST", `/api/v1/conversations/${s.samDm}/messages`, {
        body: "Please read the next update.",
      }) as Promise<Res>,
    );
    const due = () =>
      core.db.pool.query(
        "select * from app.due_bot_chat_queues(null,200) where organization_id=$1 and agent_id=$2 and conversation_id=$3",
        [s.orgA, s.scoutId, s.samDm],
      );
    expect(
      (await s.su.query("select state from app.bot_chat_queue where message_id=$1", [message.id])).rows,
    ).toEqual([{ state: "queued" }]);
    expect((await due()).rowCount).toBe(0);
    // Simulate losing the controlling public turn before its completion callback.
    await s.su.query("update app.agent_turns set created_at=now()-interval '31 minutes' where event_id=$1", [
      parent.origin.eventId,
    ]);
    expect((await due()).rowCount).toBe(1);
    expect((await parent.rows())[0]).toMatchObject({ status: "running" });
  });
});
