import { randomBytes } from "node:crypto";
import { type McpPolicyUpdate, mcpPolicyAction } from "@ocw/contracts";
import { afterAll, beforeAll } from "vitest";
import { reviewedMcp } from "./testing-mcp-profile";
import { type Fixture, startToolApprovalFixture, stopToolApprovalFixture } from "./testing-tool-approvals";
import { privateProof } from "./testing-vault";

export const adminPath = "/api/v1/settings/external-mcp";
export const ownerPath = "/api/v1/me/external-mcp";
export const syntheticMcpEnv = () => ({
  ...reviewedMcp().env,
  OCW_MCP_LINK_SECRET: randomBytes(32).toString("hex"),
  OCW_MCP_INTROSPECTION_SECRET: randomBytes(32).toString("hex"),
});
export function accessFixture(config: () => Record<string, string> = syntheticMcpEnv) {
  let f: Fixture;
  beforeAll(async () => {
    f = await startToolApprovalFixture(undefined, config());
  });
  afterAll(() => stopToolApprovalFixture(f));
  return () => f;
}
export const identityAccess = (): McpPolicyUpdate => ({
  clientId: "desktop-1",
  generation: 1,
  expectedRevision: 0,
  enabled: true,
  scopes: ["identity:read"],
  resources: [],
});
export async function setMcpAccess(f: Fixture, body: McpPolicyUpdate = identityAccess()) {
  const proof = await privateProof(f.victor, "correct-horse-battery", await mcpPolicyAction(f.orgA, body));
  return f.victor.request("PUT", adminPath, body, proof);
}
