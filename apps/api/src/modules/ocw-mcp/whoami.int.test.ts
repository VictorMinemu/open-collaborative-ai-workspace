import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { keysFixture } from "../../testing-keys";
import { createPermissionService } from "../organization";
import { createOcwMcpModule, type McpAuthority } from "./index";
import { WORKSPACE_MCP_PROTOCOL } from "./protocol";

const setup = keysFixture();
it("uses the live trusted audience, exact operation and negotiated version for identity", async () => {
  const f = setup(),
    { core } = f.stack.built;
  const service = createOcwMcpModule(core, { perms: createPermissionService(core) });
  const member = { organizationId: f.orgA, userId: f.samId };
  const proof = {
    ...member,
    readers: [f.samId],
    scopes: ["identity:read"] as const,
    resources: [],
    source: {
      kind: "client" as const,
      linkId: randomUUID(),
      policyId: randomUUID(),
      generation: 1,
      revision: 1,
    },
  };
  const authority: McpAuthority = { ...member, resolve: async () => proof };
  const request = { name: "whoami", arguments: {} };
  const dispatch = (auth = authority, input: unknown = request, protocol: string = WORKSPACE_MCP_PROTOCOL) =>
    service.dispatch(auth, input, { protocol });
  expect(await dispatch()).toEqual({
    status: "ok",
    name: "whoami",
    result: { memberId: f.samId, operations: ["identity:read"] },
  });
  expect(await dispatch(authority, { ...request, arguments: { userId: f.victorId } })).toEqual({
    status: "invalid",
  });
  expect(await dispatch(authority, request, "2026-07-28")).toEqual({ status: "unavailable" });
  for (const resolve of [
    async () => null,
    async () => ({ ...proof, organizationId: f.orgB }),
    async () => ({ ...proof, scopes: [] }),
    async () => ({ ...proof, userId: f.victorId }),
    async () => ({ ...proof, readers: [f.samId, f.eveId] }),
  ])
    expect(await dispatch({ ...authority, resolve })).toEqual({ status: "denied" });
  let grants = 0;
  expect(await dispatch({ ...authority, resolve: async () => (++grants === 1 ? proof : null) })).toEqual({
    status: "denied",
  });
  expect(await dispatch(authority, { name: "read", arguments: { conversationId: f.dm } })).toEqual({
    status: "denied",
  });
  await f.su.query(
    "update app.org_members set deactivated_at=clock_timestamp() where organization_id=$1 and user_id=$2",
    [f.orgA, f.samId],
  );
  expect(await dispatch()).toEqual({ status: "denied" });
});
