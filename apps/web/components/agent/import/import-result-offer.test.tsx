import type { ConnectorFindCandidate, ConnectorFindOffer, ConnectorFindPersonResponse } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { connectorFindKey } from "@/lib/import-queries";
import { addPrefillOf, keyDialogOf, offerViewOf, ServiceRow } from "./import-result";

/**
 * 07.26-33 Task 4 (D-18, D-25, C4; UI-SPEC § 4.12): a service row of the import result renders the same connector offer
 * body as the chat card, without the card frame, once the person's own search answered with an offer. The body is a
 * recorder here (its own suite is plan 20's); a static render shows what the person sees for a seeded answer.
 */

const h = vi.hoisted(() => ({ bodies: [] as Array<Record<string, unknown>> }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/agent/import",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/chat/connector-offer-body", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/chat/connector-offer-body")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    ConnectorOfferBody: (p: Record<string, unknown>) => {
      h.bodies.push(p);
      return createElement("div", { "data-testid": "offer-body-recorder" });
    },
  };
});

const AGENT = "0e4b6f9a-1c2d-4e3f-8a5b-6c7d8e9f0a1b";

const candidate = (over: Partial<ConnectorFindCandidate> = {}): ConnectorFindCandidate => ({
  source: "directory",
  name: "Holded",
  description: "Invoices and contacts.",
  host: "mcp.holded.com",
  url: "https://mcp.holded.com/mcp",
  auth: "oauth",
  transport: "streamable-http",
  docsUrl: "https://developers.holded.com/mcp",
  checked: true,
  directoryId: "holded",
  ...over,
});

const offer = (over: Partial<ConnectorFindOffer> = {}): ConnectorFindOffer => ({
  serviceName: "Holded",
  variant: "propose",
  candidates: [
    candidate(),
    candidate({
      source: "registry",
      name: "io.github.someone/holded",
      checked: false,
      directoryId: undefined,
    }),
  ],
  selectedIndex: 0,
  ...over,
});

function found(
  over: Partial<ConnectorFindPersonResponse["result"]> = {},
  withOffer: ConnectorFindOffer | null = offer(),
): ConnectorFindPersonResponse {
  return {
    query: "Holded",
    result: { catalog: [], directory: [], registry: [], keys: [], registryState: "ok", ...over },
    offer: withOffer,
  };
}

function render(result: ConnectorFindPersonResponse | null, node?: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  if (result) qc.setQueryData(connectorFindKey(AGENT, "Holded"), result);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      {node ?? <ServiceRow service={{ name: "Holded" }} agentId={AGENT} agentName="Nova" />}
    </QueryClientProvider>,
  );
  return html.replaceAll("&#x27;", "'").replaceAll("&quot;", '"').replaceAll("&amp;", "&");
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

beforeEach(() => {
  h.bodies.length = 0;
});

describe("ServiceRow › the connector offer body (07.26-33, UI-SPEC § 4.12, C4)", () => {
  it("renders ConnectorOfferBody once with the find result as its view, for the person, without the card frame", () => {
    const html = render(found());
    expect(h.bodies).toHaveLength(1);
    const p = h.bodies[0] ?? {};
    expect(p.view).toEqual(offerViewOf(offer()));
    expect(p.view).toMatchObject({
      serviceName: "Holded",
      variant: "propose",
      state: "ready",
      askerName: null,
    });
    expect(p.agentName).toBe("Nova");
    expect(p.canAct).toBe(true);
    expect(p.busy).toBe(false);
    expect(p.proposedAt).toBeNull();
    for (const fn of ["onPropose", "onAdd", "onAddKey", "onLetAgentUse"])
      expect(typeof p[fn]).toBe("function");
    expect(count(html, 'data-testid="offer-body-recorder"')).toBe(1);
    // No card frame (no header, pill or card wrapper) and no plain-text outcome.
    expect(html).not.toContain('data-testid="agent-card"');
    expect(html).not.toContain('data-testid="import-service-result"');
  });

  it("an explicit renderServiceOffer replaces the body", () => {
    const html = render(
      found(),
      <ServiceRow
        service={{ name: "Holded" }}
        agentId={AGENT}
        renderServiceOffer={({ service, result, agentId }) => (
          <p data-testid="explicit-offer">
            {service.name}:{result.query}:{agentId}
          </p>
        )}
      />,
    );
    expect(h.bodies).toHaveLength(0);
    expect(html).toContain(`<p data-testid="explicit-offer">Holded:Holded:${AGENT}</p>`);
  });

  it("nothing found still says No connector found for Holded. exactly once", () => {
    const html = render(found({}, null));
    expect(h.bodies).toHaveLength(0);
    expect(count(html, "No connector found for Holded.")).toBe(1);
  });

  it("the registry line shows once beside the body when the public registry failed", () => {
    const html = render(found({ registryState: "failed" }));
    expect(h.bodies).toHaveLength(1);
    expect(
      count(html, "Couldn't search the public registry. The organization's connectors were searched."),
    ).toBe(1);
  });

  it("a catalog server not connected: «Holded is available. Connect your own account.» and Connect to Connections", () => {
    const html = render(
      found(
        {
          catalog: [
            { name: "Holded", host: "mcp.holded.com", auth: "key", state: "not_connected", checked: true },
          ],
        },
        null,
      ),
    );
    expect(h.bodies).toHaveLength(0);
    expect(count(html, "Holded is available. Connect your own account.")).toBe(1);
    const connect = /<a [^>]*data-testid="connector-connect"[^>]*>Connect<\/a>/.exec(html)?.[0] ?? "";
    expect(connect).toContain('href="/settings/connections"');
    expect(html).not.toContain('data-testid="import-service-result"');
  });

  it("a catalog server already connected reads Connected; the organization's account says so; no Connect", () => {
    const connected = render(
      found(
        {
          catalog: [
            { name: "Holded", host: "mcp.holded.com", auth: "key", state: "connected", checked: true },
          ],
        },
        null,
      ),
    );
    expect(connected).toContain(">Connected<");
    expect(connected).not.toContain('data-testid="connector-connect"');
    const org = render(
      found(
        {
          catalog: [
            { name: "Holded", host: "mcp.holded.com", auth: "key", state: "organization", checked: true },
          ],
        },
        null,
      ),
    );
    expect(count(org, "Holded uses the organization's account.")).toBe(1);
    expect(org).not.toContain('data-testid="connector-connect"');
  });

  it("before the search, nothing renders under the row", () => {
    const html = render(null);
    expect(h.bodies).toHaveLength(0);
    expect(html).toContain('data-testid="import-service-find"');
  });
});

describe("the offer's acts for the person (D-25, D-27)", () => {
  it("offerViewOf: the server's offer as the card view, ready and for this person", () => {
    const view = offerViewOf(offer({ variant: "key", key: { label: "Holded API", botAllowed: false } }));
    expect(view).toMatchObject({
      serviceName: "Holded",
      variant: "key",
      selectedIndex: 0,
      state: "ready",
      askerName: null,
      key: { label: "Holded API", botAllowed: false },
    });
    expect(view.candidates[0]).toEqual({
      source: "directory",
      name: "Holded",
      description: "Invoices and contacts.",
      host: "mcp.holded.com",
      auth: "oauth",
      docsUrl: "https://developers.holded.com/mcp",
      checked: true,
    });
    // A docs address that is not https never reaches the body's link.
    expect(
      offerViewOf(offer({ candidates: [candidate({ docsUrl: "http://x.test" })] })).candidates[0],
    ).not.toHaveProperty("docsUrl");
    expect(offerViewOf(offer(), { state: "proposed" }).state).toBe("proposed");
  });

  it("Add to the organization opens the MCP server dialog prefilled from the candidate; none without an address", () => {
    expect(addPrefillOf(candidate())).toEqual({
      name: "Holded",
      url: "https://mcp.holded.com/mcp",
      transport: "streamable-http",
    });
    expect(addPrefillOf(candidate({ transport: "sse" }))?.transport).toBe("sse");
    expect(addPrefillOf(candidate({ transport: undefined }))?.transport).toBe("streamable-http");
    expect(addPrefillOf(candidate({ url: null }))).toBeNull();
  });

  it("Add a key opens the keychain dialog for the service's host with the agent checked", () => {
    const dialog = keyDialogOf(
      offer({ variant: "key", candidates: [candidate({ source: "key", host: "api.holded.com" })] }),
      { agentId: AGENT, agentName: "Nova" },
    );
    expect(dialog).toEqual({
      kind: "vault",
      mode: {
        kind: "new",
        scope: "personal",
        prefill: {
          name: "Holded API",
          hosts: ["api.holded.com"],
          header: "Authorization",
          scheme: "bearer",
          agentIds: [AGENT],
        },
      },
      context: { service: "Holded", agent: "Nova", host: "api.holded.com" },
    });
  });
});
