import { expect, it } from "vitest";
import type { AgentChannelClient } from "./api-client.js";
import { registerMemoryFileTools } from "./memory-files-tool.js";
import { createToolGuard } from "./tool-guard.js";

it("validates index pages locally, forwards only the trusted context and taints on outside names", async () => {
  const calls: unknown[] = [];
  const client = {
    memoryRead: async (request: unknown) => {
      calls.push(request);
      return { index: { folder: "topics/", entries: [], cursor: null }, outsideContent: true };
    },
  } as unknown as AgentChannelClient;
  const guard = createToolGuard({ client: () => client });
  const eventId = "0199a6f0-0000-7000-8000-00000000a001";
  const agentId = "0199a6f0-0000-7000-8000-00000000a002";
  const ctx = { sessionKey: "private" };
  guard.beginTurn(ctx.sessionKey, {
    eventId,
    agentId,
    turn: {
      tools: ["ocw_memory_read"],
      toolFlags: { ocw_memory_read: { untrustedOutput: false, sideEffecting: false } },
      memory: [],
      now: null,
      maxToolCalls: 8,
      maxWebCalls: 5,
    },
  });
  type Tool = {
    description: string;
    execute: (id: string, params: unknown) => Promise<{ content: Array<{ text: string }> }>;
  };
  const byName = new Map<string, Tool>();
  registerMemoryFileTools(
    {
      registerTool: (factory: (arg: typeof ctx) => Tool, opts: { name: string }) =>
        byName.set(opts.name, factory(ctx)),
    } as never,
    { guard, client: () => client },
  );
  const read = byName.get("ocw_memory_read")!;
  expect(read.description).toContain("ocw_memory_search");
  const params = { scope: "personal", path: "topics/INDEX.md", view: "index", cursor: "0".repeat(64) };
  for (const invalid of [
    { ...params, path: "MEMORY.md" },
    { ...params, view: "file" },
    { ...params, cursor: "opaque" },
  ])
    await read.execute("no", invalid);
  expect(calls).toEqual([]);
  const reply = await read.execute("yes", { ...params, agentId: "spoofed", userId: "spoofed" });
  expect(calls).toEqual([{ ...params, eventId, agentId }]);
  expect(reply.content[0]?.text).toContain("topics/");
  expect(guard.findTurn(ctx)?.tainted).toBe(true);
});
