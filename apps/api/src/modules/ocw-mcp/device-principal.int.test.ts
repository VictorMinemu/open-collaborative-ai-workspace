import { expect, it } from "vitest";
import { mcpFixture } from "../../testing-workspace-mcp";
import { createPermissionService } from "../organization";
import { createOcwMcpModule, WORKSPACE_MCP_PROTOCOL } from "./index";

const setup = mcpFixture();
it("binds a sponsored prompt to its requester and sponsor, with independent device consent at every use", async () => {
  const { f, sponsored, ref, owner } = setup(),
    { core, workSession } = f.stack.built;
  const lease = await sponsored();
  const service = createOcwMcpModule(core, { perms: createPermissionService(core) });
  const call = () =>
    service.dispatch(
      {
        organizationId: f.orgA,
        userId: f.samId,
        resolve: (tx) => workSession.resolveMcpPrincipal(tx, ref, lease),
        retain: async () => true,
      },
      { name: "whoami", arguments: {} },
      { protocol: WORKSPACE_MCP_PROTOCOL },
    );
  const principal = await core.db.withTenant({ organizationId: f.orgA, userId: null }, (tx) =>
    workSession.resolveMcpPrincipal(tx, ref, lease),
  );
  expect(principal?.source).toMatchObject({ kind: "device", sponsorId: f.victorId, agentId: f.keeperId });
  expect(principal?.readers).toEqual([f.victorId, owner.userId, f.samId].sort());
  expect(await call()).toEqual({
    status: "ok",
    name: "whoami",
    result: { memberId: f.samId, operations: ["identity:read"] },
  });
  const revoke = await owner.client.request(
    "DELETE",
    `/api/v1/devices/${ref.deviceId}/bot-consents/${f.keeperId}`,
  );
  expect(revoke.status).toBe(200);
  expect(await call()).toEqual({ status: "denied" });
});
