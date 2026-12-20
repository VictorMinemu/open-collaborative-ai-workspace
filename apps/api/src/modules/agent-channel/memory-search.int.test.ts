import { AgentChannelMemorySearchResponse } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type SearchWorld, searchCall, searchTurn, startSearchWorld } from "../../testing-search";
import { ok } from "../../testing-skills";

let s: SearchWorld;
beforeAll(async () => {
  s = await startSearchWorld({ index: true });
});
afterAll(async () => {
  await s?.stop();
});

const run = async (args: unknown) =>
  AgentChannelMemorySearchResponse.parse(await ok(searchCall(s, "/search/memory", args)));
it("the frozen memory answer gives scope, path, snippet and updatedAt, through the live agent decision", async () => {
  const turn = await searchTurn(s);
  const r = await run({ ...turn, query: "forecast", scopes: ["personal"] });
  expect(r.hits).toEqual([
    {
      scope: s.ids.anaScope,
      path: "projections.md",
      snippet: expect.stringContaining("forecast"),
      updatedAt: expect.any(String),
    },
  ]);
  expect(r.block).toContain("projections.md");
  for (const scope of [s.ids.miaScope, s.ids.teamScope, "agent"]) {
    expect((await run({ ...turn, query: "forecast", scopes: [scope] })).hits).toHaveLength(0);
  }
  const group = await searchTurn(s, { agentId: s.scout, conversationId: s.conv.group });
  expect((await run({ ...group, query: "forecast" })).hits).toHaveLength(0);
});
it("a folder deny wins for the reader of the turn, then for the asker too", async () => {
  const turn = await searchTurn(s, { agentId: s.scout, conversationId: s.conv.ventas });
  const query = { ...turn, query: "foldercanary", scopes: [s.ids.teamScope] };
  expect((await run(query)).hits).toHaveLength(1);
  for (const subjectId of [s.miaId, s.anaId]) {
    await ok(
      s.sam.request("POST", "/api/v1/permission-rules", {
        scopeUnitId: s.sales,
        subjectKind: "user",
        subjectId,
        permission: "memory.read",
        effect: "deny",
        pathPrefix: "hr/",
      }),
    );
    expect((await run(query)).hits).toHaveLength(0);
  }
});
it("a returned outside_content memory hit taints the turn", async () => {
  const turn = await searchTurn(s);
  await s.su.query("update app.memory_files set outside_content=true where id=$1", [s.ids.anaMemory]);
  expect((await run({ ...turn, query: "forecast" })).hits).toHaveLength(1);
  expect(
    (await s.su.query("select tainted from app.agent_turns where event_id=$1", [turn.eventId])).rows,
  ).toEqual([{ tainted: true }]);
});
