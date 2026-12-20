import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { followClient, followTerms } from "../../testing-follow-ups";
import { createPermissionService } from "../organization";
import { confirmFollowUp } from "./follow-up-decisions";

const f = useBackground();
it("keeps independent clocks, cancels selected work, rejects stale evidence and closes once after review", async () => {
  const { s, personal, core } = f.get();
  const c = followClient(s.sam, personal);
  const terms = followTerms({ kind: "date", date: "2025-10-20" });
  const draft = await c.create(terms);
  const now = new Date("2026-11-01T07:00:00Z");
  const active = await core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
    confirmFollowUp(
      tx,
      { core, perms: createPermissionService(core) },
      draft.id,
      {
        action: "confirm",
        requestId: randomUUID(),
        actionHash: draft.actionHash,
        expectedVersion: draft.version,
      },
      now,
    ),
  );
  expect(active.nextReviewAt).toBe("2026-11-03T07:00:00.000Z");
  expect(active.nextReminderAt).toBe("2026-11-08T07:00:00.000Z");
  const requestId = randomUUID();
  const review = await c.apply(active, "review", { requestId });
  expect(await c.apply(active, "review", { requestId })).toEqual(review);
  const paused = await c.apply(review, "pause");
  expect(paused).toMatchObject({ status: "paused", nextReminderAt: null, nextReviewAt: null });
  expect((await c.decide(paused, "review")).status).toBe(409);
  expect(
    (await s.su.query("select state from app.background_occurrences where follow_up_id=$1", [draft.id])).rows,
  ).toEqual([{ state: "cancelled" }]);
  const resumed = await c.apply(paused, "resume");
  expect(new Date(resumed.nextReviewAt ?? "").getTime()).toBeGreaterThan(Date.now());
  expect((await c.decide(resumed, "close")).status).toBe(409);
  const verdict = { criterionId: terms.criteria[0]?.id, met: true };
  expect((await c.decide(resumed, "criterion", { ...verdict, sourceVersion: "2" })).status).toBe(409);
  const ready = await c.apply(resumed, "criterion", { ...verdict, sourceVersion: "1" });
  expect(ready).toMatchObject({ status: "ready", criteria: [{ outcome: "met" }] });
  const close = { requestId: randomUUID() };
  const closed = await c.apply(ready, "close", close);
  expect(await c.apply(ready, "close", close)).toEqual(closed);
  expect(closed).toMatchObject({ status: "closed", nextReviewAt: null, nextReminderAt: null });
  expect((await s.su.query("select count(*)::int as n from app.bot_tasks")).rows[0].n).toBe(0);
});
it("a changed card invalidates a prior check, and Stop preserves the last checked outcome", async () => {
  const { s, personal, cardId } = f.get();
  const c = followClient(s.sam, personal);
  const terms = followTerms({ kind: "board", id: cardId });
  const active = await c.apply(await c.create(terms), "confirm");
  const ready = await c.apply(active, "criterion", {
    criterionId: terms.criteria[0]?.id,
    met: true,
    sourceVersion: "1",
  });
  await s.su.query("update app.board_cards set version=version+1 where message_id=$1", [cardId]);
  const changed = await c.detail(active.id);
  expect(changed.criteria[0]).toMatchObject({ outcome: "changed", evidence: [] });
  expect((await c.decide(ready, "close")).status).toBe(409);
  const pending = await c.apply(changed, "review");
  const stopped = await c.apply(pending, "stop");
  expect(stopped).toMatchObject({ status: "stopped", criteria: [{ outcome: "changed" }] });
  expect(
    (await s.su.query("select outcome from app.background_evidence where follow_up_id=$1", [active.id])).rows,
  ).toEqual([{ outcome: "met" }]);
  expect((await c.decide(stopped, "resume")).status).toBe(409);
});
