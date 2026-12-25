import { expect, it } from "vitest";
import { AgentMentionEvent, type CellAgent } from "./agent-channel-protocol.js";
import { mapMention } from "./mention-mapper.js";

it("keeps authorized continuation metadata in the private data block and explains legacy overflow", () => {
  const agent: CellAgent = {
    id: "bot",
    handle: "sky",
    displayName: "Sky",
    avatarUrl: null,
    description: "Writer",
    instructions: "Keep it short",
    status: "ready",
    capabilities: { tools: ["ocw_memory_read"] },
    modelRef: "mock/mock-1",
    model: { provider: "mock", providerId: "mock", id: "mock-1" },
  };
  const author = { kind: "user", id: "user", displayName: "Ash" };
  const references = [{ kind: "continuation", label: "Open topic", path: "topics/part.md" }];
  const ev = (kind: string, extended: boolean) =>
    AgentMentionEvent.parse({
      eventId: "event",
      seq: 1,
      type: "agent.mention.v1",
      organizationId: "org",
      cellId: "org",
      agent: { id: agent.id, handle: "sky", displayName: "Sky" },
      conversation: { id: "conversation", kind, name: null },
      thread: { rootMessageId: "msg" },
      message: { id: "msg", author, createdAt: "2026-12-10T12:00:00.000Z", text: "Hi", mentions: [] },
      roster: [{ ...author, role: "member" }],
      threadHistory: [],
      turn: {
        tools: ["ocw_memory_read"],
        toolFlags: {},
        memory: [],
        maxToolCalls: 8,
        maxWebCalls: 5,
        now: null,
        memoryFiles: [
          {
            scopeId: "0199a6f0-0000-7000-8000-00000000a001",
            scopeKind: "personal",
            path: "MEMORY.md",
            content: "Open",
            truncated: true,
            version: 4,
            ...(extended ? { references, overflow: true } : {}),
          },
        ],
      },
    });
  expect(mapMention(ev("dm", true), agent).contextBlocks[0]?.payload).toMatchObject({
    references,
    overflow: expect.stringContaining("ocw_memory_read"),
  });
  expect(mapMention(ev("dm", false), agent).contextBlocks[0]?.payload).toMatchObject({
    truncated: expect.stringContaining("ocw_memory_read"),
  });
  expect(JSON.stringify(mapMention(ev("channel", true), agent).contextBlocks)).not.toContain(
    "topics/part.md",
  );
});
