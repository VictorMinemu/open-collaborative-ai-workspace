import { MemoryIndexPage } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { salesChannel } from "./testing-growth-review";
import { growthWorker } from "./testing-growth-worker";
import { type GrowthWorld, startGrowthWorld } from "./testing-memory-growth";
import { ok } from "./testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});

it("keeps live person projections and a multi-purpose review within each reader's own authority", async () => {
  const { deps, enroll, asOwner, queue, drain, detail } = growthWorker(s);
  const path = `/api/v1/memory/scopes/${s.ids.anaScope}`;
  const team = `/api/v1/memory/scopes/${s.ids.teamScope}`;
  const create = async (name: string, content: string) =>
    ok(s.ana.request("POST", `${path}/files`, { path: name, content }));
  const person = await create(`people/${s.miaId}.md`, "zqmarigoldcontact");
  const main = await create("MEMORY.md", "- zqhollyowner");
  const peer = await ok(s.mia.request("GET", `/api/v1/memory/files/${s.ids.miaMemory}`));
  expect(peer).toMatchObject({ id: s.ids.miaMemory, scopeId: s.ids.miaScope });
  expect(peer.content.length).toBeGreaterThan(0);
  const imported = await asOwner((tx) =>
    deps.memory.writeFile(
      tx,
      { kind: "user", userId: s.anaId },
      {
        op: "create",
        scopeId: s.ids.anaScope,
        path: "topics/outside.md",
        content: "- zqorchidimport",
        outsideContent: true,
      },
    ),
  );
  expect((await ok(s.ana.request("GET", `/api/v1/memory/files/${imported!.id}`))).content).toContain(
    "zqorchidimport",
  );
  const index = () =>
    ok(s.ana.request("GET", `${path}/index?folder=people%2F`)).then((response) =>
      MemoryIndexPage.parse(response),
    );
  const card = await index();
  expect(card.entries).toContainEqual(
    expect.objectContaining({ personId: s.miaId, kind: "person", label: expect.stringMatching(/Mia/u) }),
  );
  const urls = [
    `${path}/index?folder=people%2F`,
    ...["", "/revisions", "/revisions/1"].map((suffix) => `/api/v1/memory/files/${person.id}${suffix}`),
  ];
  for (const url of urls) {
    expect((await s.ana.request("GET", url)).status).toBe(200);
    for (const who of [s.mia, s.lia, s.sam, s.leo]) {
      const r = await who.request("GET", url);
      expect(r.status).toBe(404);
      expect(JSON.stringify(r)).not.toMatch(/Mia|zqmarigoldcontact/);
    }
  }
  const folder = `${team}/index?folder=HR%2F`;
  expect(JSON.stringify(await ok(s.ana.request("GET", folder)))).toContain("compensation.md");
  await s.denyFolder("HR/");
  expect(JSON.stringify(await s.ana.request("GET", folder))).not.toMatch(/compensation|foldercanary/);
  expect(JSON.stringify(await ok(s.lia.request("GET", folder)))).toContain("compensation.md");
  await salesChannel(s);
  await enroll({ style: true, sharedScopeId: s.ids.teamScope });
  const privateId = await s.post("Project note zqbluebellprivate.", { conv: s.conv.dm });
  await s.su.query("update app.agent_turns set done_at=clock_timestamp() where message_id=$1", [privateId]);
  await s.post("Team meeting zqmapleteam.");
  await s.post("Draft zqbirchignored.", { fields: { learningInput: { kind: "excluded" } } });
  const job = await queue();
  await drain();
  const result = await detail(job.runId);
  expect(result).toMatchObject({ state: "completed", calls: 3 });
  expect(result.changes).toContainEqual(expect.objectContaining({ fileId: main.id, version: 2 }));
  const input = (purpose: string) => JSON.stringify(s.requests(purpose));
  expect(input("private")).toContain("zqhollyowner");
  expect(input("private")).toContain("zqbluebellprivate");
  expect(input("style")).toContain("zqbluebellprivate");
  expect(input("shared")).toContain("zqmapleteam");
  expect(input("shared")).not.toMatch(/zqbluebellprivate|zqhollyowner|zqmarigoldcontact/);
  expect(input("style")).not.toMatch(/zqhollyowner|zqmarigoldcontact/);
  for (const purpose of ["private", "style", "shared"]) {
    expect(s.requests(purpose)).toHaveLength(1);
    expect(input(purpose)).not.toMatch(/zqbirchignored|zqorchidimport|foldercanary/);
    expect(input(purpose)).not.toContain(peer.content);
  }
  const rows = async (organizationId: string, userId: string) =>
    deps.core.db.withTenant(
      { organizationId, userId },
      async (tx) =>
        (
          await tx.execute(sql`select r.id,t.id as step,e.id as evidence,g.id as suggestion from app.memory_growth_runs r
      join app.memory_growth_steps t on r.id=t.run_id
      join app.memory_growth_suggestions g on r.id=g.run_id
      join app.memory_growth_evidence e on e.id=any(g.evidence_ids)
      where r.id=${job.runId}`)
        ).rows,
    );
  const owned = await rows(s.orgA, s.anaId);
  expect(owned.length).toBeGreaterThan(0);
  expect(new Set(owned.map((row) => row.id))).toEqual(new Set([job.runId]));
  for (const [id, who, org] of [
    [s.miaId, s.mia, s.orgA],
    [s.liaId, s.lia, s.orgA],
    [s.samId, s.sam, s.orgA],
    [s.leoId, s.leo, s.orgB],
  ] as const) {
    expect(await rows(org, id)).toEqual([]);
    for (const suffix of ["", "/runs", `/runs/${job.runId}`]) {
      const response = await who.request("GET", `/api/v1/me/agents/${s.nova}/memory-review${suffix}`);
      expect(response.status).toBe(404);
      expect(JSON.stringify(response)).not.toMatch(/Mia|Nova|zqbluebellprivate/);
    }
  }
  await ok(
    s.sam.request("POST", "/api/v1/permission-rules", {
      scopeUnitId: null,
      subjectKind: "user",
      subjectId: s.anaId,
      permission: "member.read",
      effect: "deny",
    }),
  );
  for (const url of urls) {
    const response = await s.ana.request("GET", url);
    expect(JSON.stringify(response)).not.toContain(s.miaId);
    expect(JSON.stringify(response)).not.toMatch(/zqmarigoldcontact|Mia/);
  }
  const streams = (
    await s.su.query(
      "select stream_id,type,payload from app.stream_events where payload::text like '%zqbluebellprivate%'",
    )
  ).rows;
  expect(streams.length).toBeGreaterThan(0);
  for (const event of streams)
    expect([`conv:${s.conv.dm}`, `user:${s.anaId}`, `cell:${s.orgA}`]).toContain(event.stream_id);
  expect(s.logs.join("")).not.toMatch(/zqhollyowner|zqorchidimport|zqbluebellprivate|zqmapleteam/);
});
