import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { proposeSchedule, skillProposal } from "../../testing-growth-pattern";
import { growthWorker } from "../../testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
async function pending(id: string) {
  return (
    await s.su.query(
      `select a.status,a.result_code,g.state,g.payload,g.evidence_ids,(select count(*)::int from app.automation_drafts d where d.growth_suggestion_id=g.id) as schedules,
 (select count(*)::int from app.skill_drafts d where d.growth_suggestion_id=g.id) as drafts
 from app.memory_growth_suggestions g join app.approval_requests a on a.id=g.approval_request_id
 where g.id=$1`,
      [id],
    )
  ).rows[0];
}
const reviewPath = () => `/api/v1/me/agents/${s.nova}/memory-review`;
const scope = () => `/api/v1/memory/scopes/${s.ids.anaScope}`;
const factCounts = async () =>
  (
    await s.su.query(
      `select (select count(*)::int from app.memory_growth_evidence where agent_id=$1) as sources,
 (select count(*)::int from app.memory_growth_runs where agent_id=$1 and cleared_at is null) as history,
 (select count(*)::int from app.memory_growth_suggestions where agent_id=$1 and payload is not null) as payloads,
 (select count(*)::int from app.ai_usage_records u join app.memory_growth_steps t on t.id=u.subject_id where t.agent_id=$1) as charged`,
      [s.nova],
    )
  ).rows[0];

it("pauses held approvals through their owning kinds and never revives the card", async () => {
  const { enroll } = growthWorker(s);
  await enroll({ memory: false, patterns: true });
  const skill = await skillProposal(s, "separate-draft");
  const schedule = await proposeSchedule(s, "Read release details");
  expect((await pending(schedule.suggestionId)).status).toBe("pending");
  await enroll({ expectedVersion: 1, enabled: false, patterns: true, memory: false });
  for (const id of [skill.suggestionId, schedule.suggestionId]) {
    expect(await pending(id)).toMatchObject({
      state: "stale",
      status: "failed",
      result_code: "memory_review_closed",
      payload: null,
      evidence_ids: [],
      schedules: 0,
      drafts: 0,
    });
  }
  await enroll({ expectedVersion: 2, patterns: true });
  expect((await skill.decide()).status).not.toBe(200);
  expect((await schedule.decide()).status).not.toBe(200);
  expect(
    (await s.su.query("select count(*)::int as n from app.automations where agent_id=$1", [s.nova])).rows[0]
      .n,
  ).toBe(0);
});
it("expires only due evidence and candidate bytes using the registered tick even with a future review", async () => {
  const { asOwner, deps } = growthWorker(s);
  const old = await proposeSchedule(s, "Expired one");
  const stay = await proposeSchedule(s, "Fresh one");
  await s.su.query(
    `update app.memory_growth_suggestions set expires_at=created_at+interval '1 microsecond' where id=$1`,
    [old.suggestionId],
  );
  // A later review can independently observe the same text. Expire exactly the original receipt.
  const expired = await s.su.query(
    `update app.memory_growth_evidence e set expires_at=created_at+interval '1 microsecond'
    where e.message_id=$1 and e.id=any((select evidence_ids from app.memory_growth_suggestions where id=$2)::uuid[]) returning e.id`,
    [old.messageIds[0], old.suggestionId],
  );
  expect(expired.rows.length).toBeGreaterThan(0);
  const oldId = expired.rows[0].id;
  const key = await asOwner((tx) =>
    tx.execute<{ id: string }>(sql`select agent_id as id from app.memory_growth_expired(10)`),
  );
  expect(key.rows).toEqual([]);
  const tick = async () => {
    await asOwner((tx) => deps.core.jobs.sendInTx(tx, "memory_growth.tick", {}));
    await deps.core.jobs.drain("memory_growth.tick");
  };
  await tick();
  await tick();
  expect(await pending(old.suggestionId)).toMatchObject({
    state: "expired",
    status: "failed",
    payload: null,
    evidence_ids: [],
    schedules: 0,
  });
  expect(await pending(stay.suggestionId)).toMatchObject({
    state: "pending",
    status: "pending",
    schedules: 1,
  });
  expect(
    (await s.su.query("select id from app.memory_growth_evidence where id=$1", [oldId])).rows,
  ).toHaveLength(0);
  const held = await pending(stay.suggestionId);
  expect(
    (
      await s.su.query("select id from app.memory_growth_evidence where id=any($1::uuid[])", [
        held.evidence_ids,
      ])
    ).rows,
  ).toHaveLength(held.evidence_ids.length);
  expect((await old.decide()).status).not.toBe(200);
  expect(s.requests()).toHaveLength(0);
});
it("clears transient sources and preferences during dispatch without losing accounting or saved notes", async () => {
  const { queue, drain, deliver } = growthWorker(s);
  const note = await ok(
    s.ana.request("POST", `${scope()}/files`, { path: "Keep.md", content: "A note I wrote." }),
  );
  await s.post("Before I change the settings. [[growth:delay]]");
  const job = await queue();
  const working = drain();
  await eventually(() => Promise.resolve(s.requests("private").length === 1));
  const cleared = await ok(s.ana.request("DELETE", `${reviewPath()}?expectedVersion=3`));
  await working;
  expect(cleared).toMatchObject({
    enabled: false,
    memory: false,
    patterns: false,
    model: null,
    enrolledAt: null,
    nextRun: null,
    latest: null,
    revision: 4,
  });
  expect(await factCounts()).toEqual({ sources: 0, history: 0, payloads: 0, charged: 1 });
  expect((await ok(s.ana.request("GET", `/api/v1/memory/files/${note.id}`))).content).toBe("A note I wrote.");
  await deliver(job.runId);
  await drain();
  expect(s.requests()).toHaveLength(1);
});
it("the existing Forget action removes the files too, closes drafts and consumes the generation", async () => {
  const { enroll, queue, drain } = growthWorker(s);
  await enroll({ expectedVersion: 4, patterns: true });
  const fresh = await proposeSchedule(s, "Before forgetting");
  await queue();
  await ok(s.ana.request("DELETE", scope()));
  await drain();
  expect(await ok(s.ana.request("GET", reviewPath()))).toMatchObject({
    enabled: false,
    enrolledAt: null,
    model: null,
    revision: 6,
  });
  expect(await pending(fresh.suggestionId)).toMatchObject({ status: "failed", payload: null, schedules: 0 });
  expect(await factCounts()).toEqual({ sources: 0, history: 0, payloads: 0, charged: 1 });
  expect((await s.ana.request("GET", `${scope()}/file?path=Keep.md`)).status).toBe(404);
  expect(s.requests()).toHaveLength(1);
});
