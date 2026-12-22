import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { ExternalMcpScope, OCW_MCP_TOOLS } from "@ocw/contracts";
import { expect, it } from "vitest";
import { workspaceCatalog } from "./protocol";

it("serializes the exact contracts through the installed SDK, with no eleventh method", () => {
  const { tools } = ListToolsResultSchema.parse({ tools: JSON.parse(JSON.stringify(workspaceCatalog())) });
  expect(tools.map((t) => t.name)).toEqual(Object.keys(OCW_MCP_TOOLS));
  expect(tools).toHaveLength(10);
  for (const tool of tools) {
    expect(tool.description).toBeTruthy();
    expect(tool.inputSchema.type).toBe("object");
    expect(tool.outputSchema?.type).toBe("object");
    expect(JSON.stringify(tool.inputSchema)).toContain('"additionalProperties":false');
  }
  expect(workspaceCatalog(["tasks:read"]).map((t) => t.name)).toEqual(["tasks"]);
  expect(JSON.stringify(workspaceCatalog(["tasks:read"]))).not.toContain('"stop"');
  expect(workspaceCatalog([])).toHaveLength(0);
  const external = workspaceCatalog(ExternalMcpScope.options);
  expect(external.map((t) => t.name)).toEqual(Object.keys(OCW_MCP_TOOLS).slice(0, 8));
  expect(JSON.stringify(external)).not.toContain("connect");
});
