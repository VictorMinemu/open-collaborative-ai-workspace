import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { ok } from "../../testing-sandbox";

const fixture = useBackground();

async function waitForBlock() {
  const { s } = fixture.get();
  await expect
    .poll(
      async () => {
        const blocked = await s.su.query(
          "select exists(select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) as waiting",
        );
        return blocked.rows[0].waiting;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
}

it("takes the task lock before a parent activity report can block a launch on its turn", async () => {
  const { s } = fixture.get();
  await withPrivateCell(s, async () => {
    const { origin, taskId } = await helperParent(s);
    const { agentId, eventId } = origin;
    // A launch or a Stop takes the task first. Hold it while the cell reports progress.
    await s.su.query("begin");
    let report: Promise<unknown> | undefined;
    try {
      const parent = await s.su.query("select id from app.bot_tasks where id=$1 for update", [taskId]);
      expect(parent.rowCount).toBe(1);
      report = ok(
        s.cell(`/turns/${eventId}/activity`, { agentId, phase: "reasoning", text: "Checking dates" }),
      ).catch((error: unknown) => error);
      await waitForBlock();
      // Fail deterministically on an inversion, without depending on the deadlock victim.
      const turn = await s.su.query(
        "select event_id from app.agent_turns where event_id=$1 and task_id=$2 and background_scope_hash is not null for update nowait",
        [eventId, taskId],
      );
      expect(turn.rowCount).toBe(1);
    } finally {
      await s.su.query("rollback");
      if (report) await expect(report).resolves.toMatchObject({ ok: true });
    }
  });
});

it("lets the task card publish while a reply waits on a message held as evidence", async () => {
  const { s, channelId } = fixture.get();
  await withPrivateCell(s, async () => {
    const parent = await helperParent(s, channelId);
    const { id } = parent.reference;
    const { eventId } = parent.origin;
    await s.su.query("begin");
    let reply: Promise<unknown> | undefined;
    try {
      // Admission keeps this lock from evidence validation through the card event.
      const root = await s.su.query(
        "select id from app.messages where id=$1 and conversation_id=$2 and thread_id is null for share",
        [id, channelId],
      );
      expect(root.rowCount).toBe(1);
      reply = ok(
        s.cell("/messages", {
          ...parent.origin,
          conversationId: channelId,
          threadRootMessageId: id,
          inReplyToMessageId: parent.turn.message.id,
          text: "The checks are in progress.",
          idempotencyKey: `evt:${eventId}:progress`,
        }),
      ).catch((error: unknown) => error);
      await waitForBlock();
      const stream = await s.su.query("select id from app.streams where id=$1 for update nowait", [
        `conv:${channelId}`,
      ]);
      expect(stream.rowCount).toBe(1);
    } finally {
      await s.su.query("rollback");
      if (reply)
        await expect(reply).resolves.toMatchObject({
          created: true,
          conversationId: channelId,
          threadRootMessageId: id,
        });
    }
    const after = await s.su.query("select reply_count from app.messages where id=$1", [id]);
    const actual = await s.su.query(
      "select count(*)::int as n from app.messages where thread_id=$1 and deleted_at is null",
      [id],
    );
    expect(actual.rows[0].n).toBeGreaterThan(0);
    expect(after.rows[0].reply_count).toBe(actual.rows[0].n);
  });
});
