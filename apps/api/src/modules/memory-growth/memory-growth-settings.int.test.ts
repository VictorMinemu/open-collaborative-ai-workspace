import { randomUUID } from "node:crypto";
import { type GrowthSettingsUpdate, MemoryGrowthSettings } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const url = (id = s.nova) => `/api/v1/me/agents/${id}/memory-review`;
const get = async () => MemoryGrowthSettings.parse(await ok(s.ana.request("GET", url())));
const input: GrowthSettingsUpdate = {
  enabled: true,
  model: { backend: "mock", provider: "mock", modelId: "mock-1" },
  memory: true,
  style: false,
  patterns: false,
  skills: false,
  completions: false,
  sharedScopeId: null,
  timeZone: "America/Bogota",
  allowMetered: false,
  expectedVersion: 0,
};
const save = (patch: Record<string, unknown> = {}) => s.ana.request("PATCH", url(), { ...input, ...patch });

it("requires unchanged owner authority on every route including absent settings", async () => {
  // Two requests may straddle a second. Compare the entire wire response except the clock value.
  function projection({ status, headers, body }: Awaited<ReturnType<typeof s.ana.request>>) {
    const date = headers.get("date");
    expect(new Date(date ?? "").toUTCString()).toBe(date);
    const fields = new Headers(headers);
    fields.delete("date");
    return { status, headers: Object.fromEntries(fields), body };
  }
  const absent = projection(await s.ana.request("GET", url(randomUUID())));
  expect(absent.status).toBe(404);
  expect(projection(await s.ana.request("GET", url(s.scout)))).toEqual(absent);
  for (const actor of [s.mia, s.lia, s.sam, s.leo]) {
    expect(projection(await actor.request("GET", url()))).toEqual(absent);
    expect(projection(await actor.request("PATCH", url(), input))).toEqual(absent);
    expect(projection(await actor.request("DELETE", `${url()}?expectedVersion=0`))).toEqual(absent);
  }
});
it("never substitutes a provider or enrols another account", async () => {
  const initial = await get();
  expect(initial).toMatchObject({
    agentId: s.nova,
    agentName: "Nova",
    revision: 0,
    enabled: false,
    model: null,
    state: "disabled",
    dailyLimit: 5,
    models: [input.model],
    latest: null,
    enrolledAt: null,
    nextRun: null,
    allowMetered: false,
    payer: "Skills Co",
  });
  expect(initial.teams.map((x) => x.scopeId)).toContain(s.ids.teamScope);
  for (const patch of [
    { model: null },
    { model: { backend: "org_key", provider: "openai", modelId: "gpt-4o" } },
    { model: { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-4o" } },
    { ownerUserId: s.miaId },
    { completions: true },
    { timeZone: "nonsense" },
  ])
    expect((await save(patch)).status).toBe(400);
  for (const patch of [
    { model: { ...input.model, modelId: "not-set" } },
    { sharedScopeId: s.ids.miaScope },
    { sharedScopeId: s.ids.orgScope },
  ])
    expect((await save(patch)).status).toBe(403);
  expect((await get()).revision).toBe(0);
  expect(s.requests()).toHaveLength(0);
});
it("serializes concurrent edits, pauses and clears derived state while preserving ordinary memory", async () => {
  const results = await Promise.all([
    save({ sharedScopeId: s.ids.teamScope }),
    save({ sharedScopeId: s.ids.teamScope }),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const enrolled = await get();
  expect(enrolled).toMatchObject({
    revision: 1,
    enabled: true,
    sharedScopeId: s.ids.teamScope,
    style: false,
    skills: false,
  });
  expect(new Date(enrolled.nextRun!).getUTCHours()).toBe(7);
  await s.su.query(
    `insert into app.memory_growth_runs(organization_id,agent_id,owner_user_id,revision,trigger,window_start,window_end)
 values ($1,$2,$3,1,'nightly', now()-interval '24 hours',now())`,
    [s.orgA, s.nova, s.anaId],
  );
  expect((await get()).latest?.state).toBe("queued");
  const paused = await ok(save({ enabled: false, expectedVersion: 1 }));
  expect(paused).toMatchObject({
    revision: 2,
    state: "paused",
    nextRun: null,
    latest: { state: "stale", reason: "consent_changed" },
  });
  expect((await s.ana.request("DELETE", `${url()}?expectedVersion=1`)).status).toBe(409);
  expect((await s.ana.request("DELETE", url())).status).toBe(400);
  const cleared = await ok(s.ana.request("DELETE", `${url()}?expectedVersion=2`));
  expect(cleared).toMatchObject({
    revision: 3,
    state: "disabled",
    memory: false,
    model: null,
    latest: null,
    enrolledAt: null,
  });
  expect((await ok(s.ana.request("GET", `/api/v1/memory/files/${s.ids.anaMemory}`))).id).toBe(
    s.ids.anaMemory,
  );
  expect(s.requests()).toHaveLength(0);
});
it("shows lost capability and refuses an unauthorized enrollment", async () => {
  await ok(
    s.sam.request("POST", "/api/v1/permission-rules", {
      scopeUnitId: null,
      subjectKind: "user",
      subjectId: s.anaId,
      permission: "memory.read",
      effect: "deny",
    }),
  );
  expect((await save({ expectedVersion: 3 })).status).toBe(403);
  expect((await get()).reason).toBe("access_lost");
  await s.su.query("update app.org_members set deactivated_at=now() where user_id=$1", [s.anaId]);
  expect([401, 403, 404]).toContain((await s.ana.request("GET", url())).status);
});
