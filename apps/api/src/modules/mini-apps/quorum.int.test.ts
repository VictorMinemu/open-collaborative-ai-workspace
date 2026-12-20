import { randomUUID } from "node:crypto";
import type { QuorumPolicy } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fails, type SkillsStack } from "../../testing-skills";
import { miniAppStack } from "./fixtures";
import {
  adminFixture,
  appRoute,
  approvalRoute,
  decideAs,
  draftAs,
  impactAs,
  inspectAs,
  proposeAs,
  voteAs,
} from "./review-fixtures";

let s: SkillsStack;
beforeAll(async () => {
  s = await miniAppStack();
  await adminFixture(s);
});
afterAll(async () => s?.stop());
const admin = { kind: "org_role", role: "admin" } as const;
const named = (userId: string) => ({ kind: "user" as const, userId });
const setPolicy = async (quorum: QuorumPolicy, unitId: string | null = null) => {
  await s.su.query(
    `insert into app.tool_approval_policies(organization_id,id,scope_unit_id,tool_pattern,mode,approver_kind,quorum)
    values($1,$2,$3,'mini_app.publish','always','admins',$4::jsonb)
    on conflict(organization_id,scope_unit_id,scope_user_id,tool_pattern)
    do update set quorum=excluded.quorum,version=app.tool_approval_policies.version+1`,
    [s.orgA, randomUUID(), unitId, JSON.stringify(quorum)],
  );
};

it("matches distinct live seats, refuses duplicate votes and serializes two final decisions", async () => {
  await setPolicy({
    version: 1,
    groups: [
      { seats: 1, selectors: [admin] },
      { seats: 1, selectors: [named(s.samId)] },
    ],
  });
  const review = await proposeAs(s.ana);
  const partial = await decideAs(s.sam, review);
  expect(partial.status).toBe("pending");
  expect(partial.quorum).toMatchObject({
    required: 2,
    completed: 1,
    canDecide: false,
    ownDecision: "approved",
  });
  expect(
    (await s.su.query("select id from app.mini_app_releases where app_id=$1", [review.appId])).rows,
  ).toHaveLength(0);
  await fails(voteAs(s.sam, review, partial.actionHash), 409);
  const { approval } = await inspectAs(s.mia, review);
  const finish = () => voteAs(s.mia, review, approval.actionHash);
  const responses = await Promise.all([finish(), finish()]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(responses.find((r) => r.status === 200)?.body?.status).toBe("applied");
  expect(
    (await s.su.query("select id from app.mini_app_releases where app_id=$1", [review.appId])).rows,
  ).toHaveLength(1);
  expect(
    (await s.su.query("select id from app.approval_votes where approval_id=$1", [approval.id])).rows,
  ).toHaveLength(2);
});

it("rejects impossible or amount-dependent rosters, excludes an unassigned administrator and closes on one refusal", async () => {
  await setPolicy({ version: 1, groups: [{ seats: 1, selectors: [named(s.samId)] }] });
  const review = await proposeAs(s.ana);
  await fails(s.mia.request("GET", approvalRoute(review)), 404);
  expect((await decideAs(s.sam, review, "denied")).status).toBe("denied");
  const required = { seats: 1, selectors: [admin] };
  for (const policy of [
    { version: 1 as const, groups: [{ seats: 2, selectors: [named(s.samId), named(s.anaId)] }] },
    {
      version: 1 as const,
      groups: [required],
      amount: { descriptorId: "payment-usd-v1" as const, tiers: [{ atLeastMinor: 1, groups: [required] }] },
    },
  ]) {
    await setPolicy(policy);
    const draft = await draftAs(s.ana);
    const review = await impactAs(s.ana, draft.appId, {
      kind: "release",
      versionId: draft.versionId,
      transforms: [],
    });
    await fails(
      s.ana.request("POST", appRoute(draft.appId) + "/reviews", { previewId: review.previewId }),
      409,
      "mini_app_quorum_unavailable",
    );
  }
});

it("refuses a pending vote after a parent or team policy changes", async () => {
  await setPolicy({ version: 1, groups: [{ seats: 1, selectors: [admin] }] });
  const review = await proposeAs(s.ana);
  const { approval } = await inspectAs(s.sam, review);
  await setPolicy({ version: 1, groups: [{ seats: 1, selectors: [named(s.miaId)] }] }, s.sales);
  expect((await voteAs(s.sam, review, approval.actionHash)).status).not.toBe(200);
  expect(
    (await s.su.query("select id from app.mini_app_releases where app_id=$1", [review.appId])).rows,
  ).toEqual([]);
});
