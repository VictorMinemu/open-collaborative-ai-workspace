import { AgentChannelSearchResponse } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  SEARCH_CANARIES,
  type SearchWorld,
  searchCall,
  searchTurn,
  startSearchWorld,
} from "../../testing-search";
import { startTestInference } from "../../testing-search-tei";
import { fails, ok } from "../../testing-skills";

let s: SearchWorld;
let tei: Awaited<ReturnType<typeof startTestInference>>;
beforeAll(async () => {
  tei = await startTestInference();
  s = await startSearchWorld({ index: true, env: { OCW_RERANKER_URL: tei.url } });
});
afterAll(async () => {
  await s?.stop();
  await tei?.close();
});
const run = async (args: unknown) =>
  AgentChannelSearchResponse.parse(await ok(searchCall(s, "/search", args)));

it("in Ana's DM with Nova a search finds her #ventas message and private memory by words, with snippets and ids", async () => {
  const r = await run({ ...(await searchTurn(s)), query: "forecast" });
  expect(r.hits.map((h) => h.id).sort()).toEqual([s.ids.salesMessage, s.ids.anaMemory].sort());
  expect(r.hits.find((h) => h.id === s.ids.salesMessage)?.where).toBe("#ventas");
  expect(r.hits.every((h) => h.snippet.length <= 400)).toBe(true);
  expect(r.hidden).toBe(0);
  expect(r.block).toContain(s.ids.salesMessage);
});
it("in #ventas drops the asker's private conversation and reports only a bare hidden count", async () => {
  const id = await s.message(s.conv.dm, "Private plan salesdeadline");
  await s.message(s.conv.ventas, "Team plan salesdeadline");
  const r = await run({
    ...(await searchTurn(s, { conversationId: s.conv.ventas, agentId: s.scout })),
    query: "salesdeadline",
    kinds: ["message"],
  });
  expect(r.block).toContain("1 hidden because not everyone here can read them");
  expect(r.hits).toHaveLength(1);
  expect(JSON.stringify(r)).not.toContain(id);
  expect(r.block).not.toContain("Private");
});
it("no unreadable match is returned, counted or logged", async () => {
  const turn = await searchTurn(s);
  for (const query of Object.values(SEARCH_CANARIES)) {
    const r = await run({ ...turn, query });
    expect(r.hits).toHaveLength(0);
    expect(r.hidden).toBe(0);
    expect(JSON.stringify(r)).not.toContain(query);
    expect(s.logs.join("")).not.toContain(query);
  }
});
it("the eleventh call of the turn is search_limit, shared across tools, with kinds and counts only in audit", async () => {
  const turn = await searchTurn(s);
  const calls = await Promise.all(
    Array.from({ length: 11 }, (_, i) =>
      searchCall(s, i === 0 ? "/search/memory" : "/search", { ...turn, query: "auditqueryprivate" }),
    ),
  );
  expect(calls.filter((r) => r.status === 200)).toHaveLength(10);
  await fails(calls.find((r) => r.status !== 200)!, 429, "search_limit");
  const { rows } = await s.su.query(
    "select action, metadata from app.audit_events where metadata->>'eventId'=$1",
    [turn.eventId],
  );
  expect(
    rows.some(
      (r) =>
        r.action === "search.bot_query" && r.metadata.count === 0 && r.metadata.kinds.includes("message"),
    ),
  ).toBe(true);
  expect(JSON.stringify(rows)).not.toContain("auditqueryprivate");
  const counters = await s.su.query("select search_calls,tool_calls from app.agent_turns where event_id=$1", [
    turn.eventId,
  ]);
  expect(counters.rows).toEqual([{ search_calls: 10, tool_calls: 0 }]);
});
it("the reranker sees only approved snippets and cannot restore a revoked result", async () => {
  await s.message(s.conv.miaDm, "rerankneedle inaccessible", s.miaId);
  await s.message(s.conv.ventas, "rerankneedle readable");
  const removed = await s.message(s.conv.dm, "rerankneedle gone");
  const before = tei.requests.length;
  tei.state.beforeReply = async (path) => {
    if (!path.endsWith("/rerank")) return;
    tei.state.beforeReply = undefined;
    await s.su.query("update app.messages set deleted_at=now() where id=$1", [removed]);
  };
  const r = await run({ ...(await searchTurn(s)), query: "rerankneedle" });
  const requests = tei.requests.slice(before);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body.texts).toHaveLength(2);
  expect(JSON.stringify(requests)).not.toContain("inaccessible");
  expect(r.hits.map((h) => h.snippet)).toEqual(["rerankneedle readable"]);
  expect(r.hidden).toBe(0);
});
it("a missing offer, done turn, wrong agent, departed reader or foreign turn is refused", async () => {
  const missing = await searchTurn(s, { tools: [] });
  await fails(searchCall(s, "/search", { ...missing, query: "forecast" }), 403);
  const turn = await searchTurn(s);
  await fails(searchCall(s, "/search", { ...turn, agentId: s.scout, query: "forecast" }), 403);
  await s.su.query("update app.agent_turns set done_at=now() where event_id=$1", [turn.eventId]);
  await fails(searchCall(s, "/search", { ...turn, query: "forecast" }), 403);
  const lost = await searchTurn(s, { agentId: s.scout, conversationId: s.conv.ventas });
  await s.su.query("delete from app.conversation_members where conversation_id=$1 and member_id=$2", [
    s.conv.ventas,
    s.anaId,
  ]);
  await fails(searchCall(s, "/search", { ...lost, query: "forecast" }), 403);
  const foreign = await searchTurn(s, { conversationId: s.conv.other, userId: s.leoId });
  await fails(searchCall(s, "/search", { ...foreign, query: "forecast" }), 403);
});
