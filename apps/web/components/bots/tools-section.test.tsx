import type { BotCapabilityView, CatalogTool } from "@ocw/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { bulkGrants, matchingSources, ToolsSection, toolGroupsOf } from "./tools-section";

/**
 * The bot's Tools section (owner report 2026-11-11): per-source "Turn on: Read-only tools / All, including changes /
 * Turn all off", and a warning when more tools are on than one bot turn carries (`toolsOverLimit`).
 */

const AGENT = "00000000-0000-4000-8000-0000000000aa";
const ERP = "00000000-0000-4000-8000-0000000000e1";
const DOCS = "00000000-0000-4000-8000-0000000000d1";

function tool(sourceId: string, name: string, over: Partial<CatalogTool> = {}): CatalogTool {
  return {
    sourceKind: "mcp",
    sourceId,
    sourceName: sourceId === ERP ? "ERP" : "Docs",
    tool: `${sourceId === ERP ? "erp" : "docs"}__${name}`,
    title: null,
    description: null,
    sideEffecting: false,
    granted: false,
    effective: false,
    reason: null,
    ...over,
  } as CatalogTool;
}

const erp = [
  tool(ERP, "listar_expedientes"),
  tool(ERP, "quien_soy"),
  tool(ERP, "crear_pedido", { sideEffecting: true }),
  tool(ERP, "borrar_pedido", { sideEffecting: true, granted: true, effective: true }),
  tool(ERP, "bloqueada", { reason: "denied_for_you" }),
];
const docs = [tool(DOCS, "search", { granted: true, effective: true })];
const all = [...erp, ...docs];
const names = (g: Array<{ tool: string }>) => g.map((t) => t.tool).sort();

describe("bulkGrants", () => {
  it("read: the source's read-only tools on, its tools that change data off, other sources kept", () => {
    expect(names(bulkGrants(all, erp, "read"))).toEqual(
      ["docs__search", "erp__listar_expedientes", "erp__quien_soy"].sort(),
    );
  });

  it("all: every available tool of the source on, never a blocked one", () => {
    expect(names(bulkGrants(all, erp, "all"))).toEqual(
      [
        "docs__search",
        "erp__borrar_pedido",
        "erp__crear_pedido",
        "erp__listar_expedientes",
        "erp__quien_soy",
      ].sort(),
    );
  });

  it("none: the source's tools off, other sources kept", () => {
    expect(names(bulkGrants(all, erp, "none"))).toEqual(["docs__search"]);
  });
});

function view(over: Partial<BotCapabilityView> = {}): BotCapabilityView {
  return {
    agentId: AGENT,
    scope: "team",
    tools: all,
    viewerCan: ["bot.read", "bot.configure"],
    ...over,
  } as BotCapabilityView;
}

function render(v: BotCapabilityView, readOnly = false): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ToolsSection view={v} readOnly={readOnly} />
    </QueryClientProvider>,
  );
}

describe("ToolsSection", () => {
  it("starts each source folded with its own effective count and unavailable grants", () => {
    const html = render(
      view({ tools: [...all, tool(ERP, "offline", { granted: true, reason: "denied_for_you" })] }),
    );
    expect(html.match(/data-testid="tool-source-toggle"/g)).toHaveLength(2);
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
    expect(html.match(/data-testid="tool-source-list" hidden/g)).toHaveLength(2);
    expect(html).toContain("1 of 6 on");
    expect(html).toContain("2 can change data");
    expect(html).toContain("1 enabled but unavailable");
    expect(html).toContain("1 of 1 on");
  });

  it("offers a single search across a large catalog and keeps source grants intact", () => {
    const catalog = [...all, tool(ERP, "report"), tool(DOCS, "update", { title: "Edit workbook" })];
    const html = render(view({ tools: catalog }));
    expect(html).toContain('aria-label="Search sources and tools"');
    const sources = toolGroupsOf(view({ tools: catalog }));
    const result = matchingSources(sources, " workbook ");
    expect(result).toHaveLength(1);
    expect(result[0]?.group).toBe(sources[1]);
    expect(result[0]?.matches.map((t) => t.tool)).toEqual(["docs__update"]);
    expect(matchingSources(sources, "ERP")[0]?.matches).toHaveLength(6);
    expect(matchingSources(sources, "unknown")).toEqual([]);
  });

  it("offers a named search within large sources", () => {
    const html = render(view({ tools: Array.from({ length: 25 }, (_, i) => tool(ERP, String(i))) }));
    expect(html).toContain('aria-label="Search ERP tools"');
    expect(render(view())).not.toContain('type="search"');
  });

  it("offers the bulk actions on a source with several tools, not on a single-tool source", () => {
    const html = render(view());
    expect(html.match(/data-testid="tool-source-bulk"/g)).toHaveLength(1);
    expect(html).toContain("Read-only tools");
    expect(html).toContain("All, including changes");
    expect(html).toContain("Turn all off");
  });

  it("no bulk actions for someone who cannot configure the bot", () => {
    expect(render(view(), true)).not.toContain('data-testid="tool-source-bulk"');
  });

  it("warns when tools that are on do not fit in a turn, and stays quiet when they fit", () => {
    const html = render(view({ toolsOverLimit: 12 }));
    expect(html).toContain('data-testid="tools-over-limit"');
    expect(html).toContain("12 tools that are on do not fit in a bot turn");
    // Organization tools have a share of the turn, so the platform's own tools always keep their slots (quick 261113-e6s).
    // 07.24 (D-19, D-31): five more platform tools (question, notice, reminders) keep their own slots: 128 - 32.
    // 07.26 (D-36): `ocw_profile_propose`, `ocw_skill_read` and `ocw_connector_find` take three more slots, so 92.
    // 07.28 reserves three search and four research tools. Projects, reactions and context reserve five more.
    // 07.41-07 reserves `ocw_connect` and `ocw_connections` (the bootstrap pair): two more slots, so 65.
    expect(html).toContain("at most 64 tools from MCP servers and plugins");
    expect(html).toContain("own tools always fit");
    // Connectors with a member's or the organization's account are proxied: their tools are never limited (261116-k3p).
    expect(html).toContain(
      "connectors that use a member&#x27;s or the organization&#x27;s account never count",
    );
    expect(render(view({ toolsOverLimit: 0 }))).not.toContain("tools-over-limit");
    expect(render(view())).not.toContain("tools-over-limit");
  });
});

it("explains eligible and withheld mini app tools separately from external tool grants", () => {
  const html = render(
    view({ miniApps: { available: true, tools: ["ocw_app_draft", "ocw_app_query"], approval: null } }),
  );
  for (const name of ["ocw_app_draft", "ocw_app_query", "ocw_app_change"]) expect(html).toContain(name);
  expect(html).toContain("Private draft");
  expect(html).toContain("Read approved fields");
  expect(html).toContain("Unavailable");
  expect(html).not.toContain("Enable ocw_app");
  const off = render(view({ tools: [], miniApps: { available: false, tools: [], approval: null } }));
  expect(off).toContain("Separate viewer and object storage required");
  expect(render(view())).not.toContain("ocw_app_change");
});
