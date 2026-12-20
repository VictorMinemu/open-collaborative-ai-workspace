import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eventually } from "../../testing-device";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthDevice, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { loadGrowthEvidence } from "./evidence";
import { claimGrowthCompletion } from "./work-completion";

let s: GrowthWorld;
let d: Awaited<ReturnType<typeof startGrowthDevice>>;
beforeAll(async () => {
  s = await startGrowthWorld({ storage: true });
  d = await startGrowthDevice(s);
});
afterAll(async () => {
  await d?.device.close();
  await s?.stop();
});
it("requires a new completed sequence and acknowledged correction, independently of summaries", async () => {
  const { enroll, deps, asOwner } = growthContext(s);
  await enroll({ memory: false, skills: true, completions: true });
  const receipt = async () =>
    (
      await s.su.query(
        `select r.id,r.last_local_seq,j.data from app.memory_growth_completions r
  join pgboss.job j on j.name='memory_growth.completed' and j.data->>'receiptId'=r.id::text
  where r.work_session_id=$1`,
        [d.sessionId],
      )
    ).rows;
  const { id } = await ok(d.send("Always include the next step.", d.canaries.personal.versionId));
  await d.run(id);
  expect(await receipt()).toEqual([]);
  const sequence = ++d.device.seq;
  d.device.event(d.sessionId, { type: "session.state", status: "completed" }, sequence);
  await eventually(async () => (await receipt()).length === 1);
  const [row] = await receipt();
  const payload = { organizationId: s.orgA, workSessionId: d.sessionId, receiptId: row!.id };
  expect(row?.data).toEqual(payload);
  expect(Number(row?.last_local_seq)).toBe(sequence);
  d.device.event(d.sessionId, { type: "session.state", status: "completed" }, sequence);
  for (const invalid of [
    { ...payload, organizationId: s.orgB },
    { ...payload, receiptId: randomUUID() },
    { ...payload, workSessionId: randomUUID() },
  ])
    expect(await claimGrowthCompletion(deps, invalid)).toBeNull();
  const results = await Promise.all([
    claimGrowthCompletion(deps, payload),
    claimGrowthCompletion(deps, payload),
  ]);
  const claims = results.filter((r) => r !== null);
  expect(claims.length).toBe(1);
  const [run] = claims;
  expect(run).toMatchObject({
    trigger: "completion",
    lastLocalSeq: sequence,
    ownerUserId: s.anaId,
    workSessionId: d.sessionId,
  });
  const evidence = () => asOwner((tx) => loadGrowthEvidence(tx, deps, run!, "completion"));
  expect((await evidence())?.sources).toMatchObject([
    {
      workPromptId: id,
      signal: "correction",
      text: "Always include the next step.",
      skillId: d.canaries.personal.skillId,
    },
  ]);
  expect(await receipt()).toHaveLength(1);
  await s.su.query("update app.work_sessions set last_local_seq=last_local_seq+1,status='idle' where id=$1", [
    d.sessionId,
  ]);
  expect(await evidence()).toBeNull();
  expect(await claimGrowthCompletion(deps, payload)).toBeNull();
  expect(s.requests()).toHaveLength(0);
});
