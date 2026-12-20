import {
  mcpParameters,
  mcpReplySchema,
  mcpScope,
  OCW_MCP_PROTOCOL,
  OcwMcpCall,
  OcwMcpName,
  OcwMcpResponse,
  OcwMcpScope,
  workspaceCatalog,
} from "@ocw/contracts";
import { ocwMcpExamples } from "@ocw/contracts/testing/ocw-mcp";
import { expect, it } from "vitest";
import { workspaceProtocolVersion } from "./protocol";

it("advertises only the scope-specific SDK descriptors and accepts every matching request and result", () => {
  const { valid, invalid } = ocwMcpExamples();
  expect(new Set(valid.map((x) => x.call.name))).toEqual(new Set(OcwMcpName.options));
  expect(new Set(valid.map((x) => x.scope))).toEqual(new Set(OcwMcpScope.options));
  for (const { call, scope, reply } of valid) {
    expect(mcpScope(OcwMcpCall.parse(call))).toBe(scope);
    expect(OcwMcpResponse.parse(reply)).toEqual(reply);
    expect(mcpReplySchema(call.name, [scope]).parse(reply)).toEqual(reply);
    expect(mcpReplySchema(call.name, [scope]).parse({ status: "denied" })).toEqual({ status: "denied" });
    for (const allowed of OcwMcpScope.options) {
      const schema = mcpParameters(call.name, [allowed]);
      expect(schema?.safeParse(call.arguments).success ?? false).toBe(allowed === scope);
      const tools = workspaceCatalog([allowed]);
      expect(tools.map((t) => t.name)).toEqual([valid.find((e) => e.scope === allowed)?.call.name]);
    }
  }
  for (const item of invalid) expect(OcwMcpCall.safeParse(item).success).toBe(false);
  expect(workspaceCatalog([])).toEqual([]);
  expect(workspaceProtocolVersion(OCW_MCP_PROTOCOL, ["2026-07-28"])).toBeNull();
});
