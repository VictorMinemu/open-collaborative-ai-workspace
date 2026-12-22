import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ExternalMcpScope,
  OCW_MCP_PROTOCOL,
  type OcwMcpResponse,
  type OcwMcpScope,
  workspaceCatalog,
} from "@ocw/contracts";
import { ocwMcpExamples } from "@ocw/contracts/testing/ocw-mcp";
import { expect, it } from "vitest";
import { createClaudeOcwServer } from "./claude-server.js";
import { shimFixture } from "./testing-shim.js";

type Shim = Awaited<ReturnType<typeof shimFixture>>;
/** Each runtime's own client: in process for Claude, over the bundled stdio shim for Codex. */
async function connected(runtime: string, fixture: Shim, clean: Array<() => Promise<void>>) {
  const client = new Client({ name: "synthetic", version: "1.0.0" });
  if (runtime === "Claude") {
    const server = createClaudeOcwServer(fixture.handle.snapshot()!, { version: "1.0.0" });
    const [c, s] = InMemoryTransport.createLinkedPair();
    clean.push(() => server.instance.close());
    await server.instance.connect(s);
    await client.connect(c);
  } else {
    const cli =
      process.env.OCW_TEST_WORKSPACE_BUNDLE ?? join(import.meta.dirname, "..", "..", "bin", "ocw-runtime");
    const stdio = new StdioClientTransport({
      command: process.execPath,
      args: [cli, "workspace-mcp"],
      env: { ...fixture.env, HOME: fixture.home },
      stderr: "pipe",
    });
    await client.connect(stdio);
  }
  clean.push(() => client.close());
  return client;
}

for (const runtime of ["Claude", "Codex"]) {
  it(`keeps the installed ${runtime} catalog, refusals and all operation shapes in sync`, async () => {
    const { valid, invalid } = ocwMcpExamples();
    let next: OcwMcpResponse = { status: "denied" };
    const clean: Array<() => Promise<void>> = [];
    try {
      const fixture = await shimFixture(clean, () => next);
      const client = await connected(runtime, fixture, clean);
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

  it(`lists the ${runtime} connect tools only when the grant carries their scopes`, async () => {
    const grants: Array<[readonly OcwMcpScope[], string[]]> = [
      [ExternalMcpScope.options, []],
      [["identity:read", "connectors:connect"], ["connect"]],
      [["identity:read", "connectors:manage"], ["connections"]],
    ];
    for (const [scopes, expected] of grants) {
      const clean: Array<() => Promise<void>> = [];
      try {
        const fixture = await shimFixture(clean, () => ({ status: "denied" }), scopes);
        const client = await connected(runtime, fixture, clean);
        const { tools } = await client.listTools();
        expect(tools).toEqual(workspaceCatalog(scopes));
        expect(tools.map((t) => t.name).filter((n) => n.startsWith("connect"))).toEqual(expected);
        for (const call of [
          { name: "connect", arguments: { service: "Notion" } },
          { name: "connections", arguments: { action: "list", service: "Notion" } },
        ]) {
          const before = fixture.calls();
          expect((await client.callTool(call)).structuredContent).toEqual({ status: "denied" });
          // Without the scope, the refusal is the device's own and nothing is sent.
          expect(fixture.calls() - before).toBe(expected.includes(call.name) ? 1 : 0);
        }
      } finally {
        for (const release of clean.reverse()) await release();
      }
    }
  }, 30000);
}
