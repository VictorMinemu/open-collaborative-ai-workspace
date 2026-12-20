import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms } from "../../testing-follow-ups";
import { createPermissionService } from "../organization";
import { reviewOccurrence } from "./review";
import { queueFollowUp } from "./source-events";

const f = useBackground();
it("advances weeks without a task, delivers one reminder per slot and only closes on live complete facts", async () => {
  const { s, core, personal } = f.get();
  const actor = { organizationId: s.orgA, userId: s.samId, agentId: personal },
    deps = { core, perms: createPermissionService(core) };
  const client = followClient(s.sam, personal);
  const terms = followTerms({ kind: "date", date: "2027-03-02" });
  terms.criteria = [{ id: randomUUID(), test: "date_reached", label: "The deadline has arrived" }];
  terms.requiresApproval = ["external_action"];
  const agreement = await client.apply(await client.create(terms), "confirm");
  const trigger = async (at: string) => {
    const now = new Date(at);
    const row = await core.db.withTenant(actor, (tx) =>
      queueFollowUp(tx, deps, agreement.id, now, { kind: "calendar" }),
    );
    if (!row) return false;
    await reviewOccurrence(deps, { ...actor, organizationId: s.orgB, userId: s.eveId }, row.id, now);
    await reviewOccurrence(deps, { ...actor, agentId: s.scoutId }, row.id, now);
    await Promise.all([
      reviewOccurrence(deps, actor, row.id, now),
      reviewOccurrence(deps, actor, row.id, now),
    ]);
    return true;
  };
  const reminders = async () =>
    (
      await s.su.query(
        "select title,body,link_ref_id from app.notices where kind='follow_up.due' and user_id=$1",
        [actor.userId],
      )
    ).rows;
  const count = async () => (await s.su.query("select count(*) from app.bot_tasks")).rows;
  const before = await count();
  expect(await trigger("2027-02-15T10:00Z")).toBe(true);
  expect(await trigger("2027-02-15T10:00Z")).toBe(false);
  expect(await reminders()).toEqual([
    { title: "A follow-up needs your attention.", body: null, link_ref_id: agreement.id },
  ]);
  expect(await trigger("2027-02-23T10:00Z")).toBe(true);
  expect(await reminders()).toHaveLength(2);
  expect((await client.detail(agreement.id)).status).toBe("active");
  expect(await trigger("2027-03-02T10:00Z")).toBe(true);
  const final = await client.detail(agreement.id);
  expect(final).toMatchObject({
    status: "closed",
    criteria: [{ outcome: "met" }],
    nextReviewAt: null,
    nextReminderAt: null,
  });
  expect(final.history).toHaveLength(3);
  expect(await reminders()).toHaveLength(2);
  expect(await count()).toEqual(before);
  expect((await s.alex.request("GET", client.item(agreement.id))).status).toBe(404);
});
it("coalesces an ambiguous check with a due reminder and keeps reviewed closure in the owner's hands", async () => {
  const { s, core, personal } = f.get();
  const client = followClient(s.sam, personal);
  const terms = followTerms({ kind: "date", date: "2026-01-01" });
  const row = await client.apply(await client.create(terms), "confirm");
  const now = new Date("2027-03-01T00:00Z");
  const actor = { organizationId: s.orgA, userId: s.samId, agentId: personal },
    deps = { core, perms: createPermissionService(core) };
  const job = await core.db.withTenant(actor, (tx) =>
    queueFollowUp(tx, deps, row.id, now, { kind: "calendar" }),
  );
  await reviewOccurrence(deps, actor, job!.id, now);
  const after = await client.detail(row.id);
  expect(after).toMatchObject({
    status: "active",
    lastResult: "needs_review",
    criteria: [{ outcome: "review" }],
  });
  expect((await client.decide(after, "close")).status).toBe(409);
  const ready = await client.apply(after, "criterion", {
    criterionId: terms.criteria[0]!.id,
    met: true,
    sourceVersion: after.sourceVersion,
  });
  expect(ready.status).toBe("ready");
  expect((await client.apply(ready, "close")).status).toBe("closed");
  expect(
    (await s.su.query("select id from app.notices where kind='follow_up.due' and link_ref_id=$1", [row.id]))
      .rowCount,
  ).toBe(1);
});
