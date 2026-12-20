import { afterAll, beforeAll, expect, it } from "vitest";
import { evaluationFixture } from "../../testing-growth-evaluation";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { improveGrowthSkill } from "./improvement";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("only stages an exactly evaluated personal change once, preserving siblings and the unedited frontmatter", async () => {
  const { deps, run, item, skill, prefix, extra, now } = await evaluationFixture(s);
  const improve = () => improveGrowthSkill(deps, run, item.id, { now });
  expect(await improve()).toMatchObject({ ok: true, recommend: true });
  await improve();
  const rows = (
    await s.su.query(
      `select g.state,g.approval_request_id,d.message_id,d.base_version_id,d.skill_id,a.kind,a.status,v.manifest_sha256 as base_hash,e.candidate_hash
 from app.memory_growth_suggestions g join app.skill_growth_evaluations e on e.suggestion_id=g.id
 join app.skill_drafts d on d.growth_suggestion_id=g.id join app.approval_requests a on a.id=g.approval_request_id and a.id=d.approval_request_id
 join app.skills k on k.id=g.skill_id join app.skill_versions v on v.id=k.stable_version_id where g.id=$1`,
      [item.id],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  const receipt = rows[0];
  expect(receipt).toMatchObject({
    state: "pending",
    kind: "skill.save",
    status: "pending",
    base_version_id: skill.versionId,
    base_hash: skill.manifestSha256,
    skill_id: skill.skillId,
  });
  expect(s.requests()).toHaveLength(3);
  const route = `/api/v1/cards/${receipt.message_id}`;
  const card = await ok(s.ana.request("GET", route));
  const save = () =>
    s.ana.request("POST", `${route}/decision`, { outcome: "approved", actionHash: card.approval.actionHash });
  const decisions = await Promise.all([save(), save()]);
  expect(decisions.filter((r) => r.status === 200)).toHaveLength(1);
  const after = (
    await s.su.query(
      `select f.path,f.text,v.manifest_sha256,v.author_agent_id from app.skills k join app.skill_versions v on v.id=k.stable_version_id join app.skill_files f on f.version_id=v.id where k.id=$1 order by f.path`,
      [skill.skillId],
    )
  ).rows;
  expect(after).toHaveLength(2);
  expect(after.find((r) => r.path === "SKILL.md")).toMatchObject({
    path: "SKILL.md",
    text: `${prefix}Lead with Done. Give the next step and review the dates.`,
    manifest_sha256: receipt.candidate_hash,
    author_agent_id: s.nova,
  });
  expect(after.find((r) => r.path === "references/example.md")).toMatchObject({
    path: "references/example.md",
    text: extra,
  });
});
it("keeps an unscored proposal away from the save path", async () => {
  const { deps, run, item, now } = await evaluationFixture(s, null, 1);
  const count = s.requests().length;
  expect(await improveGrowthSkill(deps, run, item.id, { now })).toMatchObject({
    ok: true,
    recommend: false,
    score: { status: "no_examples" },
  });
  expect(s.requests()).toHaveLength(count);
  expect(
    (await s.su.query("select id from app.skill_drafts where growth_suggestion_id=$1", [item.id])).rows,
  ).toEqual([]);
});
