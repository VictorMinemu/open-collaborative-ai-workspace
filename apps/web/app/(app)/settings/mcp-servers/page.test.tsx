import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

/**
 * Settings › MCP servers holds every company-wide connection setting an admin owns: the servers list, external
 * workspace access and, last, the advanced connections setup (moved from Settings › Connections). Each section is
 * stubbed with a marker so the page's own order is what the markup shows.
 */

vi.mock("@/components/mcp/mcp-servers-settings", () => ({
  McpServersSettings: () => <div data-section="servers" />,
}));
vi.mock("@/components/settings/external-mcp-settings", () => ({
  ExternalMcpSettings: () => <div data-section="external" />,
}));
vi.mock("@/components/connectors/advanced-connections-settings", () => ({
  AdvancedConnectionsSettings: () => <div data-section="advanced" />,
}));
vi.mock("@/components/shell/page-header", () => ({ PageHeader: () => <header /> }));

const { default: SettingsMcpServersPage } = await import("./page");

it("renders the advanced connections setup last, below the servers and external workspace access", () => {
  const html = renderToStaticMarkup(<SettingsMcpServersPage />);
  const servers = html.indexOf('data-section="servers"');
  const external = html.indexOf('data-section="external"');
  const advanced = html.indexOf('data-section="advanced"');
  expect(servers).toBeGreaterThanOrEqual(0);
  expect(external).toBeGreaterThan(servers);
  expect(advanced).toBeGreaterThan(external);
  expect(html.match(/data-section="advanced"/g)).toHaveLength(1);
});
