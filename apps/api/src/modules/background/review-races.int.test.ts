import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms } from "../../testing-follow-ups";
import { ok, type Res } from "../../testing-sandbox";
import { startTaskFor } from "../../testing-tasks";
import { createPermissionService } from "../organization";
import { reviewOccurrence } from "./review";
import { queueFollowUp, sourceEvent } from "./source-events";

const f = useBackground();
it("collapses duplicate verified webhooks and a concurrent reminder while retaining the latest source version", async () => {
  const { s, core, feed } = f.get();
  const agentId = String(
    (await ok(s.victor.request("POST", "/api/v1/agents/personal", { name: "Iris" }) as Promise<Res>)).agent
      .id,
  );
  const actor = { organizationId: s.orgA, userId: s.victorId, agentId };
  const client = followClient(s.victor, agentId);
  const deps = { core, perms: createPermissionService(core) };
  const terms = followTerms({ kind: "webhook", id: feed.id });
  terms.criteria = [{ id: randomUUID(), label: "Received", test: "event_received" }];
  const row = await client.apply(await client.create(terms), "confirm");
  await s.su.query("update app.follow_ups set next_reminder_at=now() where id=$1", [row.id]);
  const receive = async () => {
    await feed.send();
    await core.jobs.drain("automation.inbound");
    const eventId = (
      await s.su.query(
        "select id from app.automation_events where result='accepted' and message_id is not null order by received_at desc,id desc limit 1",
      )
    ).rows[0].id;
    const wake = () => sourceEvent(deps, { organizationId: s.orgA, kind: "event", eventId }, new Date());
    await wake();
    return { eventId, wake };
  };
  const first = await receive();
  const second = await receive();
  await first.wake();
  const waiting = async () =>
    (
      await s.su.query("select id from app.background_occurrences where follow_up_id=$1 and state='queued'", [
        row.id,
      ])
    ).rows;
  expect(await waiting()).toHaveLength(1);
  await core.jobs.drain("background.review");
  const later = new Date(Date.now() + 6 * 60000);
  const pending = await core.db.withTenant(actor, (tx) =>
    queueFollowUp(tx, deps, row.id, later, { kind: "calendar" }),
  );
  expect(pending?.sourceVersion).toBe(second.eventId);
  await reviewOccurrence(deps, actor, pending!.id, later);
  await second.wake();
  expect(await waiting()).toHaveLength(0);
  const ready = await client.detail(row.id);
  expect(ready).toMatchObject({
    status: "ready",
    criteria: [{ outcome: "met" }],
    sourceVersion: second.eventId,
  });
  expect(
    (
      await s.su.query(
        "select id from app.notices where kind='follow_up.due' and link_ref_id=$1 and dedupe_key like '%T%Z'",
        [row.id],
      )
    ).rowCount,
  ).toBe(1);
  const third = await receive();
  expect(third.eventId).not.toBe(second.eventId);
  expect((await client.decide(ready, "close")).status).toBe(409);
  await core.jobs.drain("background.review");
  expect((await client.detail(row.id)).status).toBe("active");
});
it("keeps the current task and one durable new wake when a thread is busy and respects pause on retry", async () => {
  const { s, core, personal, dm } = f.get();
  const deps = { core, perms: createPermissionService(core) },
    actor = { organizationId: s.orgA, userId: s.samId, agentId: personal };
  await ok(
    s.sam.request("POST", `/api/v1/agents/${personal}/onboarding`, { action: "skip" }) as Promise<Res>,
  );
  const client = followClient(s.sam, personal);
  const row = await client.apply(await client.create(followTerms()), "confirm");
  const { taskId } = await startTaskFor(s, {
    who: s.sam,
    agentId: personal,
    conversationId: dm,
    handle: null,
  });
  const task = async () => (await s.su.query("select * from app.bot_tasks where id=$1", [taskId])).rows[0];
  const before = await task();
  const now = new Date("2027-03-01T10:00Z");
  const queue = (at: Date) =>
    core.db.withTenant(actor, (tx) => queueFollowUp(tx, deps, row.id, at, { kind: "calendar" }));
  const job = await queue(now);
  await reviewOccurrence(deps, actor, job!.id, now);
  expect(await task()).toEqual(before);
  const due = await client.detail(row.id);
  expect(due.lastResult).toBe("busy");
  expect(await queue(now)).toBeNull();
  const later = new Date(now.getTime() + 6 * 60000);
  const next = await queue(later);
  expect(next).not.toBeNull();
  const paused = await client.apply(due, "pause");
  await reviewOccurrence(deps, actor, next!.id, later);
  expect(await client.detail(row.id)).toEqual(paused);
  expect(await task()).toEqual(before);
  expect(
    (await s.su.query("select id from app.notices where kind='follow_up.due' and link_ref_id=$1", [row.id]))
      .rowCount,
  ).toBe(1);
});
