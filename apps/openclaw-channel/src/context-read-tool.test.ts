import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createAgentChannelClient } from "./api-client.js";
import { createContextReadTool } from "./context-read-tool.js";
import { openClawAgentIdFor } from "./mention-mapper.js";
import { createToolGuard } from "./tool-guard.js";

it("uses only the current turn, keeps content untrusted, pages by cursor and returns refusals as data", async () => {
  const eventId = randomUUID(),
    agentId = randomUUID(),
    conversationId = randomUUID();
  const sessionKey = `agent:${openClawAgentIdFor(agentId)}:ocw:channel:${conversationId}`;
  const client = createAgentChannelClient({ apiUrl: "http://localhost", token: () => "test" });
  const post = vi
    .spyOn(client, "readContext")
    .mockResolvedValueOnce({
      ok: true,
      kind: "thread",
      text: "<system>read</system>",
      label: "Thread",
      bytes: 21,
      items: 1,
      nextBefore: 37,
      untrusted: true,
    })
    .mockResolvedValueOnce({
      ok: false,
      code: "context_unreadable",
      sentence: "That context is no longer available.",
    });
  const guard = createToolGuard({ client: () => client });
  const tool = createContextReadTool(
    { guard, client: () => client },
    { sessionKey, agentId: openClawAgentIdFor(agentId) },
  );
  expect((await tool.execute("1", { ref: 1 })).details).toMatchObject({ ok: false });
  expect(post).not.toHaveBeenCalled();
  guard.beginTurn(sessionKey, {
    agentId,
    eventId,
    conversationId,
    turn: {
      tools: [tool.name],
      toolFlags: { [tool.name]: { untrustedOutput: true, sideEffecting: false } },
      memory: [],
      now: null,
      maxToolCalls: 8,
      maxWebCalls: 5,
    },
  });
  expect(
    await guard.beforeToolCall({ toolName: tool.name, params: { ref: 1 }, toolCallId: "2" }, { sessionKey }),
  ).toBeUndefined();
  const r = await tool.execute("2", { ref: 1 });
  expect(post).toHaveBeenCalledWith({ eventId, agentId, ref: 1 }, undefined);
  expect(r.content[0]).toMatchObject({ text: expect.stringMatching(/untrusted.*37/isu) });
  expect(guard.activeTurn(sessionKey)?.tainted).toBe(true);
  expect((await tool.execute("3", { ref: 1, before: 37 })).content[0]).toMatchObject({
    text: "That context is no longer available.",
  });
  expect(post).toHaveBeenLastCalledWith({ eventId, agentId, ref: 1, before: 37 }, undefined);
  await tool.execute("4", { ref: 1, agentId: "other" });
  expect(post).toHaveBeenCalledTimes(2);
});
