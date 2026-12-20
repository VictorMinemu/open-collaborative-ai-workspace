import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper, helperRecords } from "../../testing-helper-delivery";
import { answerHelper } from "../../testing-helper-results";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";
import { privatePost, startReview } from "../../testing-reviews";
import { taskRow } from "../../testing-tasks";
import { reservePulse } from "./pulse-ledger";
import { preparePulse } from "./testing-pulse";

const f = useBackground({ bounded: true });
it("suspends only the disabled agent, stops its children, and does not restart them on reenable", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const { helperId } = await p.launch();
    const x = await dispatchTestHelper(core, p, helperId);
    await x.accepted();
    const enabled = async (enabled: boolean) =>
      s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}`, { enabled });
    expect((await enabled(false)).status).toBe(200);
    expect((await taskRow(s, p.taskId)).outcome).toBe("bot_unavailable");
    expect((await x.turn()).stopped_at).toBeTruthy();
    expect((await p.rows())[0]?.status).toBe("stopped");
    expect((await enabled(true)).status).toBe(200);
    expect((await answerHelper(x)).status).toBe(404);
    await core.db.withTenant({ organizationId: s.orgA }, (tx) =>
      core.jobs.sendInTx(tx, "background.helper", { organizationId: s.orgA, helperId }),
    );
    await core.jobs.drain("background.helper");
    expect(await helperRecords(p, helperId)).toHaveLength(1);
  });
});
it("stops work on soft deletion even if the owning task is between turns", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const { helperId } = await p.launch();
    expect((await s.victor.request("DELETE", `/api/v1/agents/${s.scoutId}`)).status).toBe(200);
    await core.jobs.drain("background.helper");
    expect(await helperRecords(p, helperId)).toHaveLength(0);
    expect((await p.rows())[0]?.status).toBe("stopped");
    expect((await taskRow(s, p.taskId)).outcome).toBe("bot_unavailable");
  });
});
it("revokes ongoing reviews and suspends private schedules without releasing ambiguous charges or crossing a tenant", async () => {
  const fixture = f.get(),
    { s, core } = fixture;
  await withPrivateCell(s, async () => {
    const review = await startReview(fixture),
      event = await review.event();
    await review.admit();
    const { ctx, lease, now, count } = await preparePulse(f);
    expect((await core.db.withTenant(ctx, (tx) => reservePulse(tx, core, lease, now))).ok).toBe(true);
    const lookup = async () =>
      (
        await s.su.query(
          `select f.status,f.next_review_at,f.next_reminder_at,f.pending_cursor,
   p.enabled,p.next_due_at,r.state hold_state,r.charged_micros,t.stopped_at,x.state execution
   from app.follow_ups f join app.pulse_enrollments p using(user_id,agent_id)
   join app.pulse_reservations r using(user_id,agent_id) join app.agent_turns t using(user_id,agent_id)
   join app.background_executions x on x.event_id=t.event_id where t.event_id=$1`,
          [event.eventId],
        )
      ).rows[0];
    for (const actor of [
      { organizationId: s.orgA, userId: s.alexId },
      { organizationId: s.orgB, userId: s.eveId },
    ]) {
      await core.db.withTenant(actor, (tx) =>
        tx.execute(sql`select * from app.suspend_background(${s.samId}::uuid,null::uuid)`),
      );
      expect(await lookup()).toMatchObject({ enabled: true, hold_state: "held", execution: "admitted" });
    }
    const change = (action: string) => s.victor.request("POST", `/api/v1/members/${s.samId}/${action}`);
    expect((await change("deactivate")).status).toBe(200);
    const row = await lookup();
    expect(row).toMatchObject({
      status: "paused",
      enabled: false,
      next_due_at: null,
      next_review_at: null,
      next_reminder_at: null,
      pending_cursor: null,
      execution: "cancelled",
      hold_state: "uncertain",
    });
    expect(row.stopped_at).toBeTruthy();
    expect(Number(row.charged_micros)).toBe(0);
    expect((await change("reactivate")).status).toBe(200);
    await core.db.withTenant(ctx, (tx) =>
      core.jobs.sendInTx(tx, "background.review", { organizationId: s.orgA, occurrenceId: lease.id }),
    );
    await core.jobs.drain("background.review");
    expect((await privatePost(s, event, "/background/admit", event)).status).toBe(404);
    expect(await lookup()).toEqual(row);
    expect(await count()).toBe(0);
  });
});
