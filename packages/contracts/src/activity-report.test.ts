import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { TurnActivityReport } from "./agent-channel";
import { activityForTool } from "./sandbox";

it("accepts only identifiers, outcomes and bounded summaries", () => {
  const p = { agentId: randomUUID(), phase: "start", tool: "ocw_web_search", toolCallId: "a" };
  expect(TurnActivityReport.parse(p)).toEqual(p);
  for (const extra of [
    { arguments: { q: "secret" } },
    { result: "private" },
    { target: "forged" },
    { toolCallId: "a".repeat(201) },
  ])
    expect(TurnActivityReport.safeParse({ ...p, ...extra }).success).toBe(false);
  expect(
    TurnActivityReport.safeParse({ agentId: p.agentId, phase: "reasoning", text: "a".repeat(4001) }).success,
  ).toBe(false);
  expect(activityForTool("web_search").verb).toBe("searched");
  expect(activityForTool("ocw_web_search")).toEqual({ verb: "searched", target: "the web" });
  expect(activityForTool("ocw_web_read")).toEqual({ verb: "fetched", target: "a web page" });
  for (const tool of ["ocw_search", "ocw_recall", "ocw_memory_search"]) {
    expect(activityForTool(tool).verb).toBe("searched");
  }
  for (const action of ["start", "plan", "note", "finish"]) {
    expect(activityForTool(`ocw_research_${action}`).target).not.toBe("a tool");
  }
  expect(activityForTool("ocw_memory_read").verb).toBe("read_memory");
  expect(activityForTool("unknown_capability")).toEqual({ verb: "used_tool", target: "a tool" });
});
