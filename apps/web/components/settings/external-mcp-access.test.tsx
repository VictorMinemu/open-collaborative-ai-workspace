import { randomUUID } from "node:crypto";
import { McpAccess } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isReviewedReturn } from "@/lib/external-mcp";
import { ExternalMcpAccessView } from "./external-mcp-access";

const issuer = "https://issuer.ocw.test/realms/local";
const resource = "https://workspace.ocw.test/api/v1/ocw-mcp";
const client = {
  id: "desktop-1",
  name: "Local editor",
  enabled: true,
  revision: 1,
  scopes: ["chat:read", "chat:post"],
  resources: [{ kind: "conversation", id: randomUUID() }],
};
const now = Date.now();
const expiresAt = new Date(now + 300000).toISOString();
const pending = {
  id: randomUUID(),
  clientId: client.id,
  generation: 1,
  revision: 1,
  expiresAt,
  status: "verified",
};
function render(overrides: Record<string, unknown> = {}, revokedClientId: string | null = null) {
  const view = McpAccess.parse({
    status: "configured",
    organizationId: randomUUID(),
    issuer,
    resource,
    generation: 1,
    clients: [client],
    grants: [],
    pending: null,
    ...overrides,
  });
  return renderToStaticMarkup(
    <ExternalMcpAccessView
      revokedClientId={revokedClientId}
      view={view}
      workspace="Local studio"
      busy={false}
      onAction={async () => {}}
    />,
  );
}
describe("member access", () => {
  it("starts at a reviewed provider, without a token or a redirect editor", () => {
    const html = render();
    for (const text of [
      "Connected Tandem clients",
      "Connect a client",
      "Local editor",
      "Local studio",
      issuer,
    ])
      expect(html).toContain(text);
    expect(html).not.toMatch(/<input|token|secretRef|registration endpoint/i);
    expect(isReviewedReturn(issuer, `${issuer}/protocol/openid-connect/auth?state=synthetic`)).toBe(true);
    for (const url of [
      "http://issuer.ocw.test/realms/local/auth",
      `${issuer}-other/auth`,
      "https://other.ocw.test/",
      "https://user@issuer.ocw.test/realms/local/auth",
    ]) {
      expect(isReviewedReturn(issuer, url)).toBe(false);
    }
  });
  it("displays exact operations and target after verification with no default grant", () => {
    const html = render({ pending });
    expect(html).toContain("Read access");
    expect(html).toContain("Actions");
    expect(html).toContain("Read conversations");
    expect(html).toContain("Post messages");
    expect(html).toContain(client.resources[0]!.id);
    expect(html).toContain("Review access");
    expect(html).not.toMatch(/checked|memory|<textarea|subjectKey/);
    expect(html).toContain("Cancel");
    const interrupted = render({ pending: { ...pending, status: "failed" } });
    expect(interrupted).toContain("Start again");
    expect(interrupted).not.toContain("Review access");
  });
  it("explains the cutoff, precise grant and how to stop future activity", () => {
    const html = render({
      grants: [
        {
          id: randomUUID(),
          clientId: client.id,
          scopes: ["chat:read"],
          resources: client.resources,
          issuedAt: new Date(now).toISOString(),
          expiresAt,
        },
      ],
    });
    expect(html).toContain("Read conversations");
    expect(html).not.toContain("Post messages");
    expect(html).toContain("Revoke access");
    expect(html).toContain("Expires");
    expect(html).toContain("completed work");
  });
});

it("announces a completed withdrawal only for that matching client after the server drops its grant", () => {
  const status = "Access revoked. This client can no longer act for you.";
  expect(render()).not.toContain(status);
  expect(render({}, "other")).not.toContain(status);
  const revoked = render({}, client.id);
  expect(revoked).toContain(status);
  expect(revoked).toContain('role="status"');
  expect(revoked).toContain("Connect a client");
  const reference = revoked.match(/aria-describedby="([^"]+)"/u)?.[1];
  expect(reference).toBeTruthy();
  expect(revoked).toContain(`id="${reference}" role="status"`);
  expect(render({}, "other")).not.toContain("aria-describedby=");
  expect(render({ pending }, client.id)).not.toContain(status);
  expect(
    render(
      {
        grants: [
          {
            id: randomUUID(),
            clientId: client.id,
            scopes: ["chat:read"],
            resources: client.resources,
            issuedAt: new Date(now).toISOString(),
            expiresAt,
          },
        ],
      },
      client.id,
    ),
  ).not.toContain(status);
});
