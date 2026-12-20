import { randomUUID } from "node:crypto";
import {
  AgentChannelWebReadResponse,
  AgentChannelWebSearchResponse,
  SEARCH_TOOL_NAMES,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { finishFixtureTurns, startTestStack, type TestClient, type TestStack } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { type FakeWeb, startFakeWeb, webTestOrigins } from "../web-research/testing";

const token = "test-web-tool-channel-token-0123456789-abc";
let fake: FakeWeb, stack: TestStack, admin: TestClient, db: pg.Client, agentId: string, dmId: string;
beforeAll(async () => {
  fake = await startFakeWeb();
  stack = await startTestStack({
    env: { ...webTestOrigins(fake), OCW_CELL_TOKEN: token, OCW_MODEL_PROVIDER: "mock" },
  });
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
  ({ client: admin } = await setupAdmin(stack));
  const personal = await admin.request("POST", "/api/v1/agents/personal", {});
  const agent = personal.body?.agent as { id: string };
  agentId = agent.id;
  dmId = String(personal.body?.dmId);
  expect(
    (
      await admin.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, {
        internet: true,
        longTasks: true,
      })
    ).status,
  ).toBe(200);
});
afterAll(async () => {
  await db?.end();
  await stack?.stop();
  await fake?.close();
});

async function turn() {
  await finishFixtureTurns(stack, db, dmId, agentId);
  const message = await admin.request("POST", `/api/v1/conversations/${dmId}/messages`, {
    body: "Find a source for this question",
  });
  const rows = await db.query<{ event_id: string; tools: string[] }>(
    "select event_id,tools from app.agent_turns where agent_id=$1 and message_id=$2",
    [agentId, message.body?.id],
  );
  const row = rows.rows[0];
  if (!row) throw new Error("No turn delivered");
  return row;
}
async function call(path: string, eventId: string, body: Record<string, unknown>) {
  const reply = await fetch(`${stack.baseUrl}/agent-channel/v1/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ eventId, agentId, ...body }),
  });
  return { status: reply.status, body: await reply.json() };
}
const stats = (id: string) =>
  db
    .query("select tool_calls,web_searches,web_pages,tainted from app.agent_turns where event_id=$1", [id])
    .then((r) => r.rows[0]);
it("replaces native web tools, keeps the three internal lookups, and accepts only the dedicated routes", async () => {
  const { event_id: id, tools } = await turn();
  expect(tools).toEqual(
    expect.arrayContaining([...SEARCH_TOOL_NAMES, "ocw_web_search", "ocw_web_read", "ocw_research_start"]),
  );
  for (const tool of [
    "web_search",
    "web_fetch",
    "ocw_research_plan",
    "ocw_research_note",
    "ocw_research_finish",
  ])
    expect(tools).not.toContain(tool);
  for (const tool of ["web_search", "web_fetch", "ocw_web_search", "ocw_web_read", ...SEARCH_TOOL_NAMES]) {
    const result = await call("tool-calls", id, { tool, params: {} });
    expect(result.body).toMatchObject({
      allowed: false,
      reason: tool.startsWith("web_")
        ? "This tool was replaced: use ocw_web_search or ocw_web_read."
        : "not_in_turn",
    });
  }
  expect(await stats(id)).toEqual({ tool_calls: 0, web_searches: 0, web_pages: 0, tainted: false });
});
it("searches and reads a scoped id, taints on claim, and audits provider ids, outcomes and hosts only", async () => {
  const { event_id: id } = await turn();
  const query = "¿Quién fue Clara Campoamor? zqsecretlocal";
  const response = await call("web/search", id, { queries: [query] });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const answer = AgentChannelWebSearchResponse.parse(response.body);
  expect(answer.results[0]?.sourceId).toBe("S1");
  expect(answer.block).toContain("<web_content>");
  expect(await stats(id)).toEqual({ tool_calls: 0, web_searches: 1, web_pages: 0, tainted: true });
  const read = await call("web/read", id, { targets: ["S1"] });
  expect(read.status, JSON.stringify(read.body)).toBe(200);
  expect(AgentChannelWebReadResponse.parse(read.body).pages[0]).toMatchObject({
    outcome: "read",
    sourceId: "S1",
  });
  expect(await stats(id)).toMatchObject({ web_pages: 1 });
  const audits = (
    await db.query(
      "select action,metadata from app.audit_events where action in ('web.search','web.read') order by occurred_at",
    )
  ).rows;
  expect(audits.map((row) => row.action)).toEqual(["web.search", "web.read"]);
  expect(JSON.stringify(audits)).toContain("wikipedia");
  expect(JSON.stringify(audits)).not.toMatch(/zqsecretlocal|Clara|\/web\/pages|\?q=/iu);
  const another = await turn();
  expect((await call("web/read", another.event_id, { targets: ["S1"] })).body).toMatchObject({
    error: { code: "unknown_source" },
  });
});
it("counts queries separately from calls, rejects the sixth concurrent call and the eleventh page", async () => {
  const { event_id: id } = await turn();
  const all = await Promise.all(
    Array.from({ length: 6 }, () =>
      call("web/search", id, {
        queries: ["¿QUIÉN fue Clara Campoamor? zqsecretlocal", "¿Quién fue Clara Campoamor? zqsecretlocal"],
      }),
    ),
  );
  expect(all.filter((r) => r.status === 200)).toHaveLength(5);
  expect(all.find((r) => r.status !== 200)?.body).toMatchObject({ error: { code: "web_search_limit" } });
  for (const n of [3, 3, 3, 1]) {
    const read = await call("web/read", id, {
      targets: Array.from({ length: n }, () => fake.page("doc.md")),
    });
    expect(read.status).toBe(200);
  }
  expect((await call("web/read", id, { targets: [fake.page("doc.md")] })).body).toMatchObject({
    error: { code: "web_read_limit" },
  });
  expect(await stats(id)).toMatchObject({ tool_calls: 0, web_searches: 5, web_pages: 10 });
});
it("rechecks the live grant, current actor, HR and server switches and Stop before any request", async () => {
  const { event_id: id } = await turn();
  const run = () => call("web/search", id, { queries: ["zqempty"] });
  const start = fake.requests.length;
  expect((await call("web/search", id, { agentId: randomUUID(), queries: ["zqempty"] })).status).toBe(403);
  await admin.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, { internet: false });
  expect((await run()).status).toBe(403);
  await admin.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, { internet: true });
  stack.env.OCW_WEB_RESEARCH = "off";
  try {
    expect((await run()).body).toMatchObject({ error: { code: "web_research_off" } });
    const { tools } = await turn();
    expect(tools).not.toContain("ocw_web_search");
    expect(tools).not.toContain("ocw_web_read");
    expect(tools).toEqual(expect.arrayContaining([...SEARCH_TOOL_NAMES]));
  } finally {
    stack.env.OCW_WEB_RESEARCH = "on";
  }
  await db.query("update app.agent_turns set stopped_at=now() where event_id=$1", [id]);
  expect((await run()).body).toMatchObject({ error: { code: "turn_stopped" } });
  expect((await call("web/read", id, { targets: [fake.page("doc.md")] })).body).toMatchObject({
    error: { code: "turn_stopped" },
  });
  expect(fake.requests.length).toBe(start);
});
it("distinguishes an empty response from failed or blocked engines and reports each outcome", async () => {
  const { event_id: id } = await turn();
  const empty = await call("web/search", id, { kind: "news", queries: ["zqempty"] });
  expect(empty.body).toMatchObject({ status: "no_results" });
  const blocked = await call("web/search", id, { kind: "news", queries: ["zqblocked"] });
  expect(blocked.body).toMatchObject({
    status: "blocked_or_failing",
    block: expect.stringContaining("The web search is blocked or failing right now."),
  });
});
