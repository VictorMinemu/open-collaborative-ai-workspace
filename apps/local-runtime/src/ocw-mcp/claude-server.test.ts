import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OCW_MCP_PROTOCOL, OcwMcpName, OcwMcpScope, type WorkspaceMcpCallFrame } from "@ocw/contracts";
import { expect, it } from "vitest";
import { createClaudeOcwServer } from "./claude-server.js";
import { WorkspaceMcpRelay } from "./relay.js";

it("runs all eight reviewed schemas with the installed SDK and a single prompt-bound relay", async () => {
  const sessionId = randomUUID(),
    promptId = randomUUID(),
    memberId = randomUUID();
  const scopes = OcwMcpScope.options.slice();
  const frames: WorkspaceMcpCallFrame[] = [];
  const relay = new WorkspaceMcpRelay({
    send: (frame) => {
      frames.push(frame);
      const { requestId, generation } = frame;
      relay.onServerFrame({
        type: "workspace.mcp.result",
        sessionId,
        promptId,
        generation,
        requestId,
        response:
          frame.call.name === "whoami"
            ? { status: "ok", name: "whoami", result: { memberId, operations: scopes } }
            : { status: "denied" },
      });
      return true;
    },
  });
  relay.onPrompt(sessionId, promptId, {
    version: 1,
    protocol: OCW_MCP_PROTOCOL,
    generation: randomUUID(),
    scopes,
  });
  relay.onTurnStarted(sessionId, promptId);
  const server = createClaudeOcwServer(relay.forSession(sessionId).snapshot()!, { version: "1.0.0" });
  expect(server.name).toBe("ocw");
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "synthetic-device", version: "1.0.0" });
  await server.instance.connect(s);
  await client.connect(c);
  try {
    const list = await client.listTools();
    expect(list.tools.map((t) => t.name)).toEqual(OcwMcpName.options);
    for (const tool of list.tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.outputSchema?.type).toBe("object");
    }
    const who = await client.callTool({ name: "whoami", arguments: {} });
    expect(who.structuredContent).toEqual({
      name: "whoami",
      status: "ok",
      result: { memberId, operations: scopes },
    });
    const denied = await client.callTool({
      name: "post",
      arguments: { body: "Synthetic message", conversationId: randomUUID(), clientMessageId: randomUUID() },
    });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toEqual({ status: "denied" });
    const forged = await client.callTool({ name: "whoami", arguments: { sessionId } });
    expect(forged.isError).toBe(true);
    expect(frames).toHaveLength(2);
    relay.disconnect();
    expect((await client.callTool({ name: "whoami", arguments: {} })).isError).toBe(true);
    expect(frames).toHaveLength(2);
  } finally {
    await client.close();
    await server.instance.close();
  }
});
