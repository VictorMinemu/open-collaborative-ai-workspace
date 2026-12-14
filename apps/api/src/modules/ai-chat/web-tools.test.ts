import {
  AI_MAX_SEARCHES_PER_TURN,
  AI_MAX_WEB_READS_PER_TURN,
  type AiReadSource,
  WEB_RESEARCH_REFUSAL_SENTENCES,
} from "@ocw/contracts";
import type { Tool } from "ai";
import { expect, it, vi } from "vitest";
import { webCollector } from "./run-loop";
import { buildWebReadTool, buildWebSearchTool, sourceDomain, UNTRUSTED_PREFIX } from "./web-tools";

function run(tool: Tool, input: unknown) {
  const exec = tool.execute as (input: unknown, opts: unknown) => Promise<string>;
  return exec(input, { toolCallId: "web", messages: [], abortSignal: new AbortController().signal });
}
it("counts calls rather than queries and labels all search output as outside content", async () => {
  const search = vi.fn(async () => ({ block: "search block", results: [] }));
  const tool = buildWebSearchTool({ search, onSearch: vi.fn() });
  const ask = () => run(tool, { queries: ["a", "b", "c"] });
  const replies = await Promise.all(Array.from({ length: AI_MAX_SEARCHES_PER_TURN + 1 }, ask));
  expect(search).toHaveBeenCalledTimes(5);
  expect(replies[0]).toContain(UNTRUSTED_PREFIX);
  expect(replies[5]).toBe(WEB_RESEARCH_REFUSAL_SENTENCES.web_search_limit);
});
it("limits page targets even with overlapping calls and reports the outcome of each page", async () => {
  const onRead = vi.fn();
  const read = vi.fn(async () => ({
    block: "page",
    sources: [{ domain: "example.org", href: "https://example.org/", outcome: "read" as const }],
  }));
  const tool = buildWebReadTool({ read, onRead });
  const replies = await Promise.all(
    Array.from({ length: AI_MAX_WEB_READS_PER_TURN + 1 }, () => run(tool, { targets: ["S1"] })),
  );
  expect(replies[0]).toContain(UNTRUSTED_PREFIX);
  expect(replies[10]).toBe(WEB_RESEARCH_REFUSAL_SENTENCES.web_read_limit);
  expect(read).toHaveBeenCalledTimes(10);
  expect(onRead).toHaveBeenCalledTimes(10);
});
it("holds the read budget before fetching, including a three-page call and failures", async () => {
  const read = vi.fn(async () => {
    throw new Error("sensitive upstream data");
  });
  const tool = buildWebReadTool({ read, onRead: vi.fn() });
  for (let n = 0; n < 3; n++)
    expect(await run(tool, { targets: ["S1", "S2", "S3"] })).not.toContain("sensitive");
  expect(await run(tool, { targets: ["S1", "S2"] })).toBe(WEB_RESEARCH_REFUSAL_SENTENCES.web_read_limit);
  expect(read).toHaveBeenCalledTimes(3);
});
it("bounds domains and read outcomes, keeping only the latest result of each full URL", () => {
  const collector = webCollector();
  const entries: AiReadSource[] = Array.from({ length: 21 }, (_, i) => ({
    href: `https://example.org/${i}`,
    domain: "example.org",
    outcome: "read",
  }));
  collector.addReads(entries);
  collector.addReads([{ ...entries[0]!, outcome: "failed" }]);
  expect(collector.get().readSources).toHaveLength(20);
  expect(collector.get().readSources[0]?.outcome).toBe("failed");
  expect(sourceDomain("file:///private")).toBeNull();
  expect(sourceDomain("https://www.Example.com/path?q=1")).toBe("example.com");
});
