import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { OCW_MCP_PROTOCOL, type OcwMcpResponse, workspaceCatalog } from "@ocw/contracts";
import { ocwMcpExamples } from "@ocw/contracts/testing/ocw-mcp";
import { expect, it } from "vitest";
import { createClaudeOcwServer } from "./claude-server.js";
import { shimFixture } from "./testing-shim.js";

for (const runtime of ["Claude", "Codex"]) {
  it(`keeps the installed ${runtime} catalog, refusals and all operation shapes in sync`, async () => {
    const { valid, invalid } = ocwMcpExamples();
    let next: OcwMcpResponse = { status: "denied" };
    const clean: Array<() => Promise<void>> = [];
    try {
      const fixture = await shimFixture(clean, () => next);
      const client = new Client({ name: "synthetic", version: "1.0.0" });
      if (runtime === "Claude") {
        const server = createClaudeOcwServer(fixture.handle.snapshot()!, { version: "1.0.0" });
        const [c, s] = InMemoryTransport.createLinkedPair();
        clean.push(() => server.instance.close());
        await server.instance.connect(s);
        await client.connect(c);
      } else {
        const cli =
          process.env.OCW_TEST_WORKSPACE_BUNDLE ??
          join(import.meta.dirname, "..", "..", "bin", "ocw-runtime");
        const stdio = new StdioClientTransport({
          command: process.execPath,
          args: [cli, "workspace-mcp"],
          env: { ...fixture.env, HOME: fixture.home },
          stderr: "pipe",
        });
        await client.connect(stdio);
      }
      clean.push(() => client.close());
      expect((await client.listTools()).tools).toEqual(workspaceCatalog());
      expect(OCW_MCP_PROTOCOL).toBe("2025-11-25");
      for (const { call, reply } of valid) {
        next = reply;
        expect((await client.callTool(call)).structuredContent).toEqual(reply);
        next = { status: "denied" };
        expect((await client.callTool(call)).structuredContent).toEqual(next);
      }
      const invoked = fixture.calls();
      for (const call of invalid) expect((await client.callTool(call)).isError).toBe(true);
      expect(fixture.calls()).toBe(invoked);
      fixture.next();
      expect((await client.callTool({ name: "whoami", arguments: {} })).isError).toBe(true);
      expect(fixture.calls()).toBe(invoked);
    } finally {
      for (const release of clean.reverse()) await release();
    }
  }, 30000);
}
