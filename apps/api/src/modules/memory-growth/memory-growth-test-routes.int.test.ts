import { MemoryGrowthSettings } from "@ocw/contracts";
import Fastify from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { afterAll, beforeAll, expect, it } from "vitest";
import { skillProposal } from "../../testing-growth-pattern";
import { growthWorker } from "../../testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { registerGrowthRoutes } from "./routes";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const path = "/test/memory-growth/advance";

it("mounts the authenticated clock only on an explicitly enabled loopback fake in development or tests", async () => {
  const { deps } = growthWorker(s);
  const probe = async (patch: Partial<typeof deps.core.env>) => {
    const app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const core = { ...deps.core, env: { ...deps.core.env, ...patch } };
    registerGrowthRoutes(app as unknown as Parameters<typeof registerGrowthRoutes>[0], { ...deps, core });
    try {
      await app.ready();
      return app.hasRoute({ method: "POST", url: path });
    } finally {
      await app.close();
    }
  };
  for (const NODE_ENV of ["test", "development"] as const) {
    expect(await probe({ NODE_ENV, OCW_TEST_ROUTES: "on" })).toBe(true);
    expect(await probe({ NODE_ENV, OCW_TEST_ROUTES: "off" })).toBe(false);
  }
  expect(await probe({ NODE_ENV: "production", OCW_TEST_ROUTES: "on" })).toBe(false);
  expect(await probe({ OCW_MODEL_PROVIDER: null })).toBe(false);
  for (const base of [
    "http://fake-model:18999/v1",
    "http://localhost:1234/v1",
    "https://127.0.0.1:4321/v1",
    "http://127.0.0.1:1234/v1?x=y",
    "http://127.0.0.1:80/v1",
    "http://127.0.0.1:65536/v1",
    "http://user@127.0.0.1:1234/v1",
    "http://127.0.0.1.evil.test:1234/v1",
    "http://127.0.0.1:1234/other",
  ]) {
    expect(await probe({ OCW_AI_MOCK_BASE_URL: base })).toBe(false);
  }
});

it("advances only the caller's next genuine boundary and lets the registered worker bill it once", async () => {
  const { deps, enroll, detail, drain } = growthWorker(s);
  const url = `/api/v1${path}`;
  const body = { agentId: s.nova, expectedVersion: 1 };
  const advance = () => s.ana.request("POST", url, body);
  expect(
    (
      await fetch(s.stack.baseUrl + url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    ).status,
  ).toBe(401);
  expect((await advance()).status).toBe(409);
  const pref = MemoryGrowthSettings.parse(await enroll());
  for (const actor of [s.sam, s.mia, s.lia, s.leo])
    expect((await actor.request("POST", url, body)).status).toBe(404);
  for (const change of [
    { ownerUserId: s.miaId },
    { runId: s.nova },
    { now: pref.nextRun },
    { days: 20 },
    { skipUsage: true },
    { model: pref.model },
  ])
    expect((await s.ana.request("POST", url, { ...body, ...change })).status).toBe(400);
  expect((await s.ana.request("POST", url, { ...body, expectedVersion: 2 })).status).toBe(409);
  expect(s.requests()).toEqual([]);
  await s.post("Unfinished private turn.", { conv: s.conv.dm });
  await s.post("Record the planning milestone.");
  const responses = await Promise.all([advance(), advance()]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const { runId } = await ok(Promise.resolve(responses.find((r) => r.status === 200)!));
  expect(await detail(runId)).toMatchObject({
    state: "queued",
    window: { start: pref.enrolledAt, end: pref.nextRun },
  });
  const task = (
    await s.su.query("select data from pgboss.job where name='memory_growth.run' and data->>'runId'=$1", [
      runId,
    ])
  ).rows;
  expect(task).toEqual([{ data: { runId, agentId: s.nova, ownerUserId: s.anaId, organizationId: s.orgA } }]);
  await drain();
  expect(await detail(runId)).toMatchObject({ state: "completed", calls: 1 });
  expect(s.requests("private")).toHaveLength(1);
  const evidence = JSON.stringify(s.requests("private"));
  expect(evidence).toContain("Record the planning milestone.");
  expect(evidence).not.toContain("Unfinished private turn.");
  const { rows } = await s.su.query(
    "select day::text from app.memory_growth_steps t join app.ai_usage_records u on u.subject_id=t.id where t.run_id=$1",
    [runId],
  );
  expect(rows).toEqual([{ day: pref.nextRun!.slice(0, 10) }]);
  expect((await advance()).status).toBe(409);
  await deps.core.jobs.drain("memory_growth.run");
  expect(s.requests()).toHaveLength(1);
});

it("can reach only the next actual pending expiry on a local mock, preserving the approval path", async () => {
  const { enroll, detail } = growthWorker(s);
  const start = MemoryGrowthSettings.parse(
    await ok(s.ana.request("GET", `/api/v1/me/agents/${s.nova}/memory-review`)),
  );
  const before = s.requests().length;
  const { revision } = await enroll({ expectedVersion: start.revision, memory: false, patterns: true });
  const url = `/api/v1${path}`;
  const payload = { agentId: s.nova, expectedVersion: revision, until: "expiry" };
  const expire = () => s.ana.request("POST", url, payload);
  expect((await expire()).status).toBe(409);
  const draft = await skillProposal(s, "weekly-digest");
  const { rows } = await s.su.query("select run_id from app.memory_growth_suggestions where id=$1", [
    draft.suggestionId,
  ]);
  const runId = String(rows[0].run_id);
  expect((await detail(runId)).suggestions).toMatchObject([{ state: "pending", messageId: draft.messageId }]);
  for (const other of [s.mia, s.sam, s.leo])
    expect((await other.request("POST", url, payload)).status).toBe(404);
  for (const extra of [{ id: draft.suggestionId }, { now: new Date().toISOString() }, { until: "yesterday" }])
    expect((await s.ana.request("POST", url, { ...payload, ...extra })).status).toBe(400);
  expect((await s.ana.request("POST", url, { ...payload, expectedVersion: revision + 1 })).status).toBe(409);
  expect(await draft.state()).toBe("pending");
  const both = await Promise.all([expire(), expire()]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await detail(runId)).suggestions).toMatchObject([
    { state: "expired", messageId: null, approvalId: null },
  ]);
  expect(await draft.state()).toBe("expired");
  expect((await draft.decide()).status).toBeGreaterThanOrEqual(400);
  expect((await draft.edit()).status).toBeGreaterThanOrEqual(400);
  expect(s.requests()).toHaveLength(before);
});
