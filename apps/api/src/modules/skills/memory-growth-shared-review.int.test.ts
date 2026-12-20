import { GrowthImprovement, GrowthImprovements } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { growthSkill } from "../../testing-growth-evaluation";
import { salesChannel } from "../../testing-growth-review";
import { growthWorker } from "../../testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { runGrowthWindow } from "../memory-growth/worker";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("keeps a team improvement isolated until a maintainer stages it, then requires an independent publish decision", async () => {
  const { enroll, queue, drain, detail } = growthWorker(s);
  await salesChannel(s);
  await enroll({ skills: true, memory: false, sharedScopeId: s.ids.teamScope });
  const { skill, extra, invocation } = await growthSkill(s, "team-brief", undefined, true);
  expect(
    (await s.su.query("select invoked_skill from app.messages where id=$1", [invocation])).rows[0]
      ?.invoked_skill,
  ).toMatchObject({ state: "used", skillId: skill.skillId });
  await s.post("Private drafts use an orange cover.", { conv: s.conv.dm });
  const { runId } = await queue();
  await drain();
  const run = await detail(runId);
  expect(run.steps).toContainEqual({ purpose: "shared", state: "completed", reason: null });
  expect(JSON.stringify(s.requests("shared"))).not.toContain("orange cover");
  expect(s.requests("baseline")).toHaveLength(1);
  expect(s.requests("candidate")).toHaveLength(1);
  const list = `/api/v1/skills/${skill.skillId}/improvements`;
  const { items } = GrowthImprovements.parse(await ok(s.lia.request("GET", list)));
  expect(items).toMatchObject([{ state: "pending" }]);
  const route = `${list}/${items[0]!.id}`;
  const view = async (client = s.lia) => GrowthImprovement.parse(await ok(client.request("GET", route)));
  const snapshot = await view();
  expect(snapshot).toMatchObject({
    shared: true,
    reviewId: null,
    approvalId: null,
    conversationId: null,
    messageId: null,
    canRequestReview: true,
    evaluation: { wins: 1, regressions: 0 },
  });
  expect(JSON.stringify(snapshot)).not.toMatch(
    /orange cover|Please give|private check|Draft a short update/iu,
  );
  const decide = (client = s.lia, digest = snapshot.digest) =>
    client.request("POST", `${route}/decision`, { action: "request_review", digest });
  for (const client of [s.mia, s.leo]) {
    expect((await client.request("GET", list)).status).toBe(404);
    expect((await client.request("GET", route)).status).toBe(404);
    expect((await decide(client)).status).toBeGreaterThanOrEqual(400);
  }
  const pointers = async () =>
    (
      await s.su.query("select stable_version_id,candidate_version_id from app.skills where id=$1", [
        skill.skillId,
      ])
    ).rows[0];
  expect((await decide(s.lia, "a".repeat(64))).status).toBe(409);
  expect(await pointers()).toEqual({ stable_version_id: skill.versionId, candidate_version_id: null });
  expect(
    (await s.su.query("select id from app.skill_versions where skill_id=$1", [skill.skillId])).rows,
  ).toHaveLength(1);
  await s.su.query(
    "insert into app.skill_working_copies (organization_id,skill_id,owner_user_id,base_version_id) values ($1,$2,$3,$4)",
    [s.orgA, skill.skillId, s.liaId, skill.versionId],
  );
  await s.su.query(
    "insert into app.skill_installs (organization_id,skill_id,subject,subject_id,channel,pinned_version_id,mandatory,installed_by) values($1,$2,'user',$3,'stable',$4,false,$3)",
    [s.orgA, skill.skillId, s.miaId, skill.versionId],
  );
  const results = await Promise.all([decide(), decide()]);
  expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  const staged = await view(s.sam);
  const before = await pointers();
  expect(before.stable_version_id).toBe(skill.versionId);
  expect(before.candidate_version_id).toBeTruthy();
  expect(staged).toMatchObject({
    reviewId: expect.any(String),
    approvalId: expect.any(String),
    canRequestReview: false,
    digest: snapshot.digest,
  });
  const review = `/api/v1/skill-reviews/${staged.reviewId}`;
  const current = await ok(s.sam.request("GET", review));
  expect(current).toMatchObject({
    growthSuggestionId: staged.id,
    status: "pending",
    mayDecide: true,
    manifestSha: staged.candidateHash,
  });
  expect((await ok(s.lia.request("GET", review))).mayDecide).toBe(false);
  const accept = (client = s.sam) =>
    client.request("POST", `${review}/decision`, { manifestSha: current.manifestSha, outcome: "approve" });
  expect((await accept(s.mia)).status).toBeGreaterThanOrEqual(400);
  await ok(accept());
  expect(
    (
      await s.su.query(
        "select base_version_id from app.skill_working_copies where skill_id=$1 and owner_user_id=$2",
        [skill.skillId, s.liaId],
      )
    ).rows,
  ).toEqual([{ base_version_id: skill.versionId }]);
  expect(
    (
      await s.su.query(
        "select pinned_version_id from app.skill_installs where skill_id=$1 and subject_id=$2",
        [skill.skillId, s.miaId],
      )
    ).rows,
  ).toEqual([{ pinned_version_id: skill.versionId }]);
  expect(await pointers()).toEqual({
    stable_version_id: before.candidate_version_id,
    candidate_version_id: null,
  });
  expect(
    (
      await s.su.query(
        "select text from app.skill_files where version_id=$1 and path='references/example.md'",
        [before.candidate_version_id],
      )
    ).rows,
  ).toEqual([{ text: extra }]);
  expect(
    (await s.su.query("select state from app.memory_growth_suggestions where id=$1", [snapshot.id])).rows,
  ).toEqual([{ state: "applied" }]);
});

async function teamChange(sequence: number) {
  const { enroll, queue, deps } = growthWorker(s);
  await enroll({ expectedVersion: sequence, skills: true, memory: false, sharedScopeId: s.ids.teamScope });
  const { skill, update } = await growthSkill(s, `team-steps-${sequence}`, undefined, true);
  const job = await queue();
  await runGrowthWindow(deps, job, { now: () => new Date(Date.now() + sequence * 86_400_000) });
  const base = `/api/v1/skills/${skill.skillId}/improvements`;
  const { items } = GrowthImprovements.parse(await ok(s.lia.request("GET", base)));
  const route = `${base}/${items[0]!.id}`;
  const view = async () => GrowthImprovement.parse(await ok(s.lia.request("GET", route)));
  const { digest } = await view();
  const decide = (action: "request_review" | "decline") =>
    s.lia.request("POST", `${route}/decision`, { action, digest });
  return { skill, update, view, decide, route };
}
it("rechecks the maintainer and the ordered example revision even after approval is offered", async () => {
  const { skill, update, view, decide, route } = await teamChange(1);
  await ok(decide("request_review"));
  const staged = await view();
  const review = `/api/v1/skill-reviews/${staged.reviewId}`;
  const publish = () =>
    s.sam.request("POST", `${review}/decision`, { outcome: "approve", manifestSha: staged.candidateHash });
  await s.su.query("update app.unit_memberships set role='member' where unit_id=$1 and user_id=$2", [
    s.sales,
    s.liaId,
  ]);
  expect((await publish()).status).toBeGreaterThanOrEqual(400);
  await s.su.query("update app.unit_memberships set role='lead' where unit_id=$1 and user_id=$2", [
    s.sales,
    s.liaId,
  ]);
  await update(1);
  expect((await s.sam.request("GET", route)).status).toBe(404);
  expect((await s.sam.request("GET", review)).status).toBe(404);
  expect((await publish()).status).toBeGreaterThanOrEqual(400);
  const receipt = await s.sam.request("GET", `/api/v1/approvals/${staged.approvalId}`);
  expect(JSON.stringify(receipt.body)).not.toContain(skill.name);
  expect(
    (await s.su.query("select stable_version_id from app.skills where id=$1", [skill.skillId])).rows[0]
      .stable_version_id,
  ).toBe(skill.versionId);
});
it("declines an isolated suggestion without creating a candidate or a publication request", async () => {
  const { skill, decide } = await teamChange(2);
  expect(await ok(decide("decline"))).toMatchObject({ state: "declined" });
  expect((await decide("request_review")).status).toBe(409);
  expect(
    (
      await s.su.query("select stable_version_id,candidate_version_id from app.skills where id=$1", [
        skill.skillId,
      ])
    ).rows,
  ).toEqual([{ stable_version_id: skill.versionId, candidate_version_id: null }]);
  expect(
    (await s.su.query("select id from app.skill_reviews where skill_id=$1", [skill.skillId])).rows,
  ).toEqual([]);
});
