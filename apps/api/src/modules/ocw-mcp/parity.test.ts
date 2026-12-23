import {
  ExternalMcpScope,
  mcpParameters,
  mcpReplySchema,
  mcpScope,
  OCW_MCP_PROTOCOL,
  OcwMcpCall,
  OcwMcpName,
  OcwMcpResponse,
  OcwMcpScope,
  WORKSPACE_ONLY_MCP_SCOPES,
  workspaceCatalog,
} from "@ocw/contracts";
import { ocwMcpExamples } from "@ocw/contracts/testing/ocw-mcp";
import { expect, it } from "vitest";
import type { Core } from "../../core";
import type { PermissionService } from "../organization";
import { createMcpDispatcher, type McpHandler } from "./dispatch";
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

it("supports a connectors scope only where its handler exists, so no grant can carry one without it", () => {
  const handler: McpHandler = async () => ({ response: { status: "denied" }, sources: [] });
  // The dispatcher reads neither before a call, and this case makes none.
  const core = {} as Core;
  const perms = {} as PermissionService;
  const talk = { search: handler, read: handler, post: handler, ask_agent: handler };
  const work = { tasks: handler, memory: handler, files: handler };
  const { supported } = createMcpDispatcher(core, { perms, handlers: { ...talk, ...work } });
  expect(supported).toEqual(ExternalMcpScope.options);
  for (const scope of WORKSPACE_ONLY_MCP_SCOPES) expect(supported).not.toContain(scope);
  expect(createMcpDispatcher(core, { perms, handlers: { connect: handler } }).supported).toEqual([
    "identity:read",
    "connectors:connect",
  ]);
});
