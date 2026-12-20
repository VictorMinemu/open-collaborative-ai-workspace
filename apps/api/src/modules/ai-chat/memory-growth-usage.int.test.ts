import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { createModelGateway } from "../model-gateway";
import { recordStandaloneUsage, runOneShot } from "./index";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const ref = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;
const style = (text: string) => ({
  purpose: "memory_review" as const,
  stage: "style" as const,
  sources: [{ id: "s1", scopeId: null, text }],
});

it("bills each independent purpose and arm once, preserves estimates and isolates both reports", async () => {
  const core = s.stack.built.core;
  const tenant = { organizationId: s.orgA, userId: s.anaId };
  const resolved = await core.db.withTenant(tenant, (tx) =>
    createModelGateway(core).resolve(tx, ref, s.anaId),
  );
  const example = { id: randomUUID(), prompt: "Summarize." };
  for (const stage of ["style", "baseline", "candidate"] as const) {
    const build =
      stage === "style"
        ? style("A clean sent example.")
        : {
            purpose: "skill_evaluation" as const,
            stage,
            skill: [{ path: "SKILL.md", text: "Start with Done." }],
            examples: [example],
          };
    const response = await runOneShot(resolved, build, { timeoutMs: 5000 });
    expect(response.incomplete).toBeUndefined();
    expect(JSON.parse(response.text)).toBeTruthy();
    const subjectId = randomUUID();
    const store = () =>
      core.db.withTenant(tenant, (tx) =>
        recordStandaloneUsage(tx, {
          kind: build.purpose,
          subjectId,
          requesterUserId: s.anaId,
          model: ref,
          reported: stage === "candidate" ? null : { ...response.usage!, cachedInputTokens: 1 },
          promptText: response.promptText,
          outputText: response.text,
        }),
      );
    expect(await store()).toEqual(await store());
    const req = s.requests(stage);
    expect(req).toHaveLength(1);
    expect(req[0]?.body?.tools).toBeUndefined();
    expect(req[0]?.body?.max_tokens ?? req[0]?.body?.max_completion_tokens).toBe(4096);
  }
  const counts = (
    await s.su.query(
      "select kind,count(*)::int as n,count(*) filter (where estimated)::int as estimated from app.ai_usage_records where requester_user_id=$1 group by kind order by kind",
      [s.anaId],
    )
  ).rows;
  expect(counts).toEqual([
    { kind: "memory_review", n: 1, estimated: 0 },
    { kind: "skill_evaluation", n: 2, estimated: 1 },
  ]);
  const report = "/ai-usage/report?days=30&groupBy=model";
  for (const [who, prefix] of [
    [s.ana, "/api/v1/me"],
    [s.sam, "/api/v1"],
  ] as const) {
    const rows = (await ok(who.request("GET", prefix + report))).rows;
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "memory_review" }),
        expect.objectContaining({ kind: "skill_evaluation" }),
      ]),
    );
    expect(JSON.stringify(rows)).not.toContain("Summarize.");
  }
  for (const who of [s.leo, s.mia])
    expect((await ok(who.request("GET", `/api/v1/me${report}`))).rows).toHaveLength(0);
});

it("returns bounded interrupted responses for accounting and never retries, routes to a plan or sends a string model", async () => {
  const core = s.stack.built.core;
  const model = await core.db.withTenant({ organizationId: s.orgA, userId: s.anaId }, (tx) =>
    createModelGateway(core).resolve(tx, ref, s.anaId),
  );
  const count = s.requests().length;
  for (const fault of ["oversize", "interrupted", "delay"]) {
    const response = await runOneShot(model, style(`[[growth:${fault}]]`), {
      timeoutMs: fault === "delay" ? 150 : 3000,
    });
    expect(response.incomplete).toBe(true);
    expect(Buffer.byteLength(response.text)).toBeLessThanOrEqual(24576);
  }
  await expect(
    runOneShot({ ...model, model: "fake/test" }, style("Blocked"), { timeoutMs: 1000 }),
  ).rejects.toThrow();
  expect(s.requests().length).toBe(count + 3);
});
