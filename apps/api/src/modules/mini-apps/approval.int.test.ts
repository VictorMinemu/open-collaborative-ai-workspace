import { randomUUID } from "node:crypto";
import { sampleVisit } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fails, ok, type SkillsStack } from "../../testing-skills";
import { fixtureContext, grantedRelease, miniAppStack, privateInput } from "./fixtures";
import { approvalRoute, decideAs, inspectAs, proposeAs, reviewRoute, voteAs } from "./review-fixtures";
import { mutateMiniApp } from "./write";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
});
afterAll(async () => s?.stop());

it("keeps the approval human, independent, single-use and bound to full inspection", async () => {
  const review = await proposeAs(s.ana);
  const url = approvalRoute(review);
  const row = (
    await s.su.query(
      "select requested_by_agent_id,requested_for_user_id,event_id,card_message_id,mode,kind from app.approval_requests where id=$1",
      [review.approvalId],
    )
  ).rows[0];
  expect(row).toEqual({
    kind: "mini_app.publish",
    mode: "server_apply",
    requested_by_agent_id: null,
    requested_for_user_id: s.anaId,
    event_id: null,
    card_message_id: null,
  });
  for (const viewer of [s.lia, s.leo, s.mia]) {
    await fails(viewer.request("GET", url), 404);
    await fails(viewer.request("GET", reviewRoute(review)), 404);
  }
  const request = await ok(s.ana.request("GET", url));
  expect(request.viewerCan).toEqual([]);
  expect(request.requestedBy.userId).toBeNull();
  expect(request.headline.miniAppReview).toEqual({
    appId: review.appId,
    previewId: review.previewId,
    canWithdraw: true,
  });
  await fails(s.sam.request("POST", reviewRoute(review) + "/withdraw", {}), 404);
  await fails(voteAs(s.ana, review, request.actionHash), 403);
  const listed = await ok(s.sam.request("GET", url));
  expect(listed.headline.miniAppReview).toEqual({ appId: review.appId, previewId: review.previewId });
  expect(JSON.stringify(listed)).not.toContain("Inspection planner");
  await fails(voteAs(s.sam, review, listed.actionHash), 409);
  const { approval } = await inspectAs(s.sam, review);
  await fails(voteAs(s.sam, review, "a".repeat(64)), 409);
  await fails(
    s.sam.request("POST", url + "/decision", {
      outcome: "approved",
      actionHash: approval.actionHash,
      scope: "always",
    }),
    409,
  );
  const ctx = fixtureContext(s);
  await expect(
    ctx.core.db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      ctx.approvals.decide(tx, {
        id: approval.id,
        actionHash: approval.actionHash,
        deciderUserId: s.samId,
        outcome: "approved",
      }),
    ),
  ).rejects.toThrow();
  expect((await decideAs(s.sam, review)).status).toBe("applied");
  await fails(voteAs(s.sam, review, approval.actionHash), 409);
  expect(
    (await s.su.query("select * from app.mini_app_releases where app_id=$1", [review.appId])).rows,
  ).toHaveLength(1);
});

it("does not activate a guessed review, expired request, rejection or withdrawn version", async () => {
  const review = await proposeAs(s.ana);
  await fails(s.sam.request("GET", reviewRoute({ ...review, previewId: randomUUID() })), 404);
  expect((await decideAs(s.sam, review, "denied")).status).toBe("denied");
  const rejected = await ok(s.ana.request("GET", "/api/v1/mini-apps/drafts/" + review.versionId));
  expect(rejected.state).toBe("rejected");
  await fails(s.sam.request("GET", "/api/v1/mini-apps/drafts/" + review.versionId), 404);
  const expired = await proposeAs(s.ana);
  const { approval } = await inspectAs(s.sam, expired);
  await s.su.query("update app.approval_requests set expires_at=now()-interval '1 second' where id=$1", [
    expired.approvalId,
  ]);
  await fails(voteAs(s.sam, expired, approval.actionHash), 409);
  const withdrawn = await proposeAs(s.ana);
  const detail = await inspectAs(s.sam, withdrawn);
  await ok(s.ana.request("POST", reviewRoute(withdrawn) + "/withdraw", {}));
  expect((await voteAs(s.sam, withdrawn, detail.approval.actionHash)).status).not.toBe(200);
  expect(
    (
      await s.su.query("select * from app.mini_app_releases where app_id=any($1::uuid[])", [
        [review.appId, expired.appId, withdrawn.appId],
      ])
    ).rows,
  ).toEqual([]);
});

it("lets the human requester withdraw a stale preview without reading a stale impact or exposing an identity to the reviewer", async () => {
  const ctx = fixtureContext(s);
  const { scope } = await grantedRelease(s);
  const review = await proposeAs(s.ana, {
    ...privateInput(),
    base: scope,
    source: privateInput().source + "\n",
  });
  const { approval } = await inspectAs(s.sam, review);
  const user = { organizationId: s.orgA, userId: s.anaId };
  await ctx.core.db.withTenant(user, (tx) =>
    mutateMiniApp(
      tx,
      ctx,
      { userId: user.userId },
      scope,
      { op: "ocw.db.create", alias: "visits", values: sampleVisit },
      { id: randomUUID(), issuedAt: new Date().toISOString() },
    ),
  );
  await fails(voteAs(s.sam, review, approval.actionHash), 409);
  await fails(s.ana.request("GET", reviewRoute(review)), 409);
  const pending = await ok(s.ana.request("GET", approvalRoute(review)));
  expect(pending.status).toBe("pending");
  expect(pending.headline.miniAppReview.canWithdraw).toBe(true);
  expect(pending.viewerCan).toEqual([]);
  const other = await ok(s.sam.request("GET", approvalRoute(review)));
  expect(other.requestedBy.userId).toBeNull();
  expect(other.headline.miniAppReview).not.toHaveProperty("canWithdraw");
  await fails(s.sam.request("POST", reviewRoute(review) + "/withdraw", {}), 404);
  await ok(s.ana.request("POST", reviewRoute(review) + "/withdraw", {}));
  const draft = await ok(s.ana.request("GET", "/api/v1/mini-apps/drafts/" + review.versionId));
  expect(draft.state).toBe("private");
  await fails(s.ana.request("POST", reviewRoute(review) + "/withdraw", {}), 409);
  expect(
    (await s.su.query("select id from app.mini_app_releases where app_id=$1", [scope.appId])).rows,
  ).toEqual([{ id: scope.releaseId }]);
});
