import { randomUUID } from "node:crypto";
import { McpPolicyUpdate, type McpSettings } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { permissionKeys } from "@/lib/permissions";
import { queryKeys } from "@/lib/queries";
import { ExternalMcpPolicyView, ExternalMcpSettings, policyChange } from "./external-mcp-settings";

it.each(["session", "permissions"])(
  "hides the administrative view when the last %s check failed",
  async (source) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const render = () =>
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <ExternalMcpSettings />
        </QueryClientProvider>,
      );
    try {
      qc.setQueryData(queryKeys.me, {
        sessionId: randomUUID(),
        organization: { id: randomUUID() },
        user: { id: randomUUID() },
      });
      qc.setQueryData(permissionKeys.mine, { externalMcpAdmin: true, permissions: ["mcp.manage"] });
      expect(render()).not.toBe("");
      const key = source === "session" ? queryKeys.me : permissionKeys.mine;
      await expect(
        qc.fetchQuery({
          queryKey: key,
          staleTime: 0,
          queryFn: async () => {
            throw new Error("Read refused");
          },
        }),
      ).rejects.toThrow("Read refused");
      expect(qc.getQueryData(key)).toBeDefined();
      expect(render()).toBe("");
    } finally {
      qc.clear();
    }
  },
);

const client = {
  id: "desktop-1",
  name: "Local editor",
  enabled: true,
  revision: 3,
  scopes: ["identity:read" as const],
  resources: [],
};
const configured = {
  status: "configured" as const,
  generation: 2,
  organizationId: randomUUID(),
  issuer: "https://issuer.ocw.test",
  resource: "https://workspace.ocw.test/api/v1/ocw-mcp",
  clients: [client],
} satisfies McpSettings;
it("keeps outbound setup separate and exposes no enabling control without an installed issuer", () => {
  const off = renderToStaticMarkup(
    <ExternalMcpPolicyView settings={{ status: "off" }} onUpdate={async () => {}} />,
  );
  expect(off).toContain("External access to OCW");
  expect(off).toContain("Off");
  expect(off).toContain("operator");
  expect(off).not.toMatch(/button|<input|client secret/i);
});
it("shows the pinned identity, operations and generation, and binds a disable to the last confirmed revision", () => {
  const html = renderToStaticMarkup(
    <ExternalMcpPolicyView settings={configured} onUpdate={async () => {}} />,
  );
  for (const label of [
    configured.issuer,
    configured.resource,
    "Local editor",
    "Generation 2",
    "Identify the acting member",
    "Read access",
    "Actions",
    "Disable access",
  ])
    expect(html).toContain(label);
  expect(html).toMatch(/checked/);
  const change = policyChange(configured, client, false, [], []);
  expect(change).toEqual({
    clientId: client.id,
    generation: 2,
    expectedRevision: 3,
    enabled: false,
    scopes: [],
    resources: [],
  });
  for (const extra of [
    { enabled: true },
    { enabled: true, scopes: ["chat:post", "chat:post"] },
    { scopes: ["identity:read"] },
    { resource: "*" },
  ])
    expect(McpPolicyUpdate.safeParse({ ...change, ...extra }).success).toBe(false);
});
