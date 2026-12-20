import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { workspaceProtocolVersion } from "./protocol";

async function negotiate(offer: string, acceptable: string[]) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "fixture", version: "1" });
  const server = new McpServer({ name: "ocw", version: "1" });
  const send = local.send.bind(local),
    reply = remote.send.bind(remote);
  let selected: unknown;
  local.send = async (message, options) =>
    send(
      "method" in message && message.method === "initialize"
        ? { ...message, params: { ...message.params, protocolVersion: offer } }
        : message,
      options,
    );
  remote.send = async (message, options) => {
    if ("result" in message && "protocolVersion" in message.result) selected = message.result.protocolVersion;
    await reply(message, options);
  };
  try {
    await server.connect(remote);
    await client.connect(local);
    return workspaceProtocolVersion(selected, acceptable);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
describe("installed MCP client and server negotiation", () => {
  it.each(["2025-11-25", "2026-07-28"])("requires a negotiated supported protocol for %s", async (offer) => {
    expect(await negotiate(offer, [offer, "2025-11-25"])).toBe("2025-11-25");
  });
  it("refuses an older revision or a client requiring only the newer offer", async () => {
    expect(await negotiate("2025-03-26", ["2025-03-26"])).toBeNull();
    expect(await negotiate("2026-07-28", ["2026-07-28"])).toBeNull();
    expect(workspaceProtocolVersion(undefined)).toBeNull();
  });
});
