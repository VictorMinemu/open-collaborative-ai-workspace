import { MAX_TOOL_CALLS_PER_TURN } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { dispatchTestHelper } from "../../testing-helper-delivery";
import { helperParent } from "../../testing-helpers";
import { withPrivateCell } from "../../testing-private";

const f = useBackground();
it("shares the last search, page, web query and memory call among parent and siblings", async () => {
  const { s, core, webPage } = f.get();
  await s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}/capabilities`, {
    internet: true,
    memory: true,
  });
  await withPrivateCell(s, async () => {
    const p = await helperParent(s);
    const a = await p.launch("Alpha"),
      b = await p.launch("Beta");
    const x = await dispatchTestHelper(core, p, a.helperId),
      y = await dispatchTestHelper(core, p, b.helperId);
    const admission = await x.accepted();
    await y.accepted();
    expect(admission.turn.tools).toEqual(
      expect.arrayContaining(["ocw_web_search", "ocw_web_read", "ocw_memory_list"]),
    );
    await s.su.query(
      "update app.agent_turns set search_calls=9,web_searches=4,web_pages=9,tool_calls=$2 where event_id=$1",
      [p.origin.eventId, MAX_TOOL_CALLS_PER_TURN - 1],
    );
    for (const [path, body] of [
      ["/search", { query: "project scope" }],
      ["/web/search", { queries: ["zqempty"] }],
      ["/web/read", { targets: [webPage] }],
    ] as const) {
      const results = await Promise.all([
        x.call(path, body),
        y.call(path, body),
        s.cell(path, { ...p.origin, ...body }),
      ]);
      expect(
        results.filter((r) => r.status === 200),
        path + JSON.stringify(results.map((r) => r.body?.error)),
      ).toHaveLength(1);
      expect(results.filter((r) => r.status === 429)).toHaveLength(2);
    }
    const memory = await Promise.all([x.call("/memory/list"), y.call("/memory/list")]);
    expect(memory.filter((r) => r.status === 200 && !r.body?.refused)).toHaveLength(1);
    expect(memory.some((r) => r.body?.refused === "cap_reached")).toBe(true);
    const parent = (await s.su.query("select * from app.agent_turns where event_id=$1", [p.origin.eventId]))
      .rows[0];
    expect(parent).toMatchObject({
      search_calls: 10,
      web_searches: 5,
      web_pages: 10,
      tool_calls: MAX_TOOL_CALLS_PER_TURN,
    });
  });
});
it("will not admit restricted tools by calling the public or generic cell routes", async () => {
  const { s, core } = f.get();
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      { helperId } = await p.launch(),
      x = await dispatchTestHelper(core, p, helperId);
    await x.accepted();
    const { agentId, eventId } = x.input;
    expect((await s.cell("/search", { eventId, agentId, query: "anything" })).status).toBe(404);
    expect((await x.call("/subagents/list")).status).toBe(404);
    expect(
      (await x.call("/memory/write", { path: "private.md", scope: "agent", content: "blocked" })).status,
    ).not.toBe(200);
    expect((await x.call("/tool-calls", { tool: "ocw_sandbox_exec" })).status).not.toBe(200);
    expect((await x.turn()).tool_calls).toBe(0);
  });
});

it("binds a memory completion to its granted private lane without trusting a call ID alone", async () => {
  const { s, core } = f.get();
  await s.victor.request("PATCH", `/api/v1/agents/${s.scoutId}/capabilities`, { memory: true });
  await withPrivateCell(s, async () => {
    const p = await helperParent(s),
      a = await p.launch("A"),
      b = await p.launch("B");
    const x = await dispatchTestHelper(core, p, a.helperId),
      y = await dispatchTestHelper(core, p, b.helperId);
    await x.accepted();
    await y.accepted();
    const gate = await x.call("/tool-calls", { tool: "ocw_memory_list" });
    expect(gate.body).toMatchObject({ allowed: true });
    const callId = String(gate.body?.callId);
    const path = `/tool-calls/${callId}/result`,
      body = { status: "ok", durationMs: 7 };
    expect((await s.cell(path, body)).status).toBe(404);
    expect((await y.request(path, body)).status).toBe(404);
    expect((await x.request(path, body)).status).toBe(200);
    expect(
      (await s.su.query("select status,duration_ms from app.agent_tool_calls where id=$1", [callId])).rows[0],
    ).toMatchObject({ status: "ok", duration_ms: 7 });
  });
});
