import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fails, type SkillsStack } from "../../testing-skills";
import { seedDocument } from "./fixtures";
import { activateAs, publicExample, publicStack } from "./public-fixtures";
import { appRoute, decideAs, impactAs, inspectAs, requestAs, voteAs } from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await publicStack();
});
afterAll(async () => s?.stop());

it("binds the exact selected read projection to a second eligible administrator", async () => {
  const { appId, request, id } = await publicExample(s);
  const preview = await impactAs(s.sam, appId, request);
  expect(preview.projection).toMatchObject({
    mode: "read",
    rows: [{ site: "West annex", due: "2026-12-19" }],
  });
  expect(JSON.stringify(preview.projection)).not.toMatch(
    /PRIVATE|UNSELECTED|report|Follow-up|priority|status|requestedBy/,
  );
  expect(JSON.stringify(preview.projection)).not.toContain(id);
  const review = await requestAs(s.sam, preview);
  expect(review.projection).toEqual(preview.projection);
  expect((await activateAs(s, review)).status).not.toBe(200);
  const { inspected, approval } = await inspectAs(s.mia, review);
  expect(inspected.projection).toEqual(preview.projection);
  expect((await voteAs(s.sam, review, approval.actionHash)).status).not.toBe(200);
  expect((await decideAs(s.mia, review)).status).toBe("applied");
  const snapshots = await s.su.query("select payload::text from app.mini_app_snapshots where review_id=$1", [
    review.previewId,
  ]);
  expect(snapshots.rowCount).toBe(1);
  expect(JSON.parse(snapshots.rows[0].payload)).toEqual(preview.projection);
  expect(
    (await s.su.query("select count(*)::int n from app.mini_app_links where app_id=$1", [appId])).rows[0].n,
  ).toBe(0);
});

it("rejects row and schema swaps, mixed sources, non-public fields, and a decision after an edit", async () => {
  const { appId, request, collectionId } = await publicExample(s);
  const path = appRoute(appId) + "/impact";
  const propose = (patch: Record<string, unknown>) =>
    s.sam.request("POST", path, { ...request, proposal: { ...request.proposal, ...patch } });
  await fails(s.ana.request("POST", path, request), 404);
  await fails(s.leo.request("POST", path, request), 404);
  for (const variant of [
    { collectionId: randomUUID() },
    { fields: ["report"] },
    { fields: ["due", "note"] },
    { rows: [randomUUID()] },
    { mode: "submit" },
  ]) {
    expect((await propose(variant)).status).not.toBe(200);
  }
  const review = await requestAs(s.sam, await impactAs(s.sam, appId, request));
  const { approval } = await inspectAs(s.mia, review);
  await seedDocument(s, appId, collectionId, s.anaId, { site: "Later", due: "2027-02-01" });
  expect((await voteAs(s.mia, review, approval.actionHash)).status).not.toBe(200);
  expect((await activateAs(s, review)).status).not.toBe(200);
  expect(
    (await s.su.query("select * from app.mini_app_snapshots where review_id=$1", [review.previewId]))
      .rowCount,
  ).toBe(0);
});
it("approves only empty submission definitions, without making the approving admins recipients", async () => {
  const { appId, request } = await publicExample(s, true);
  const view = await impactAs(s.sam, appId, request);
  expect(view.projection).toMatchObject({
    mode: "submit",
    destination: "Contact requests",
    fields: [{ id: "message", label: "Message" }],
  });
  expect(JSON.stringify(view.projection)).not.toMatch(
    /default|values|rows|authorId|approvalId|handle|userId/,
  );
  await fails(
    s.sam.request("POST", appRoute(appId) + "/impact", {
      ...request,
      proposal: { ...request.proposal, defaults: { message: "prefilled" } },
    }),
    400,
  );
  const pending = await requestAs(s.sam, view);
  expect((await decideAs(s.mia, pending)).status).toBe("applied");
});
