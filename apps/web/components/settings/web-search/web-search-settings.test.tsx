import {
  DEFAULT_RESEARCH_LIMITS,
  WEB_DEFERRED_GROUPS,
  type WebProviderView,
  type WebResearchSettingsView,
} from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { WebSearchSettings } from "./web-search-settings";

const order = { quick_fact: [], news: [], code: [], legal_es: [], research: [], general: [] };
const provider: WebProviderView = {
  id: "wikipedia",
  label: "Wikipedia",
  layer: "direct",
  serves: ["quick_fact", "general"],
  enabled: true,
  toggleable: true,
  state: "working",
  health: { calls: 1, answered: 1, blocked: 0, errors: 0, empty: 0 },
};
const providers: WebProviderView[] = [
  provider,
  { ...provider, id: "duckduckgo", label: "DuckDuckGo", layer: "engines", serves: ["general"] },
];
const view: WebResearchSettingsView = {
  version: 3,
  off: false,
  directOff: false,
  summary: { searches: 1204, answeredPct: 96, failing: 1 },
  providers,
  firstEngine: "duckduckgo",
  botHostedSearch: "off",
  order: { default: order, learned: order },
  research: { limits: DEFAULT_RESEARCH_LIMITS, maxima: DEFAULT_RESEARCH_LIMITS },
};
const render = (over: Partial<WebResearchSettingsView> = {}, pending = new Set<string>()) =>
  renderToStaticMarkup(
    <WebSearchSettings
      view={{ ...view, ...over }}
      onPatch={vi.fn()}
      onRun={vi.fn()}
      latest={{ state: "never", startedBy: null, total: 50 }}
      pending={pending}
    />,
  );
it("three layers render in order with Direct sources, The model's own search and Search engines", () => {
  const html = render();
  const names = [
    "Direct sources",
    "The model&#x27;s own search",
    "Search engines",
    "Keyed and paid providers",
  ];
  const positions = names.map((label) => html.indexOf(`aria-label="${label}"`));
  expect(positions.every((n) => n >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(html).toContain("1,204 searches · 96% answered · 1 provider failing often");
});

const controls = (html: string) =>
  html.match(/<[^>]*data-testid="web-(?:first-engine|provider-switch)"[^>]*>/gu) ?? [];
it("the four deferred rows are aria-disabled with their reasons", () => {
  const html = render();
  expect(html.match(/data-testid="web-deferred"/gu)).toHaveLength(4);
  for (const { id, label } of WEB_DEFERRED_GROUPS) {
    expect(html).toMatch(new RegExp(`<li[^>]*aria-disabled="true"[^>]*data-group="${id}"`));
    expect(html).toContain(label);
  }
  expect(html).toContain("Goes against the search engines&#x27; terms.");
  expect(html).toContain("Bots: not used.");
});

it("off: the banner shows and every control is disabled", () => {
  const html = render({ off: true });
  expect(html).toContain("Web search is off on this server");
  expect(html).toContain("OCW_WEB_RESEARCH=off");
  expect(controls(html)).toHaveLength(3);
  for (const input of controls(html)) {
    expect(input).toMatch(/\s(?:data-|aria-)?disabled="(?:true)?"/u);
    expect(input).toMatch(/aria-describedby="[^"]*web-off-banner/);
  }
});

it("direct off leaves engines available", () => {
  const html = render({ directOff: true });
  expect(html).toContain("OCW_WEB_DIRECT_SOURCES=off");
  const rows = controls(html);
  expect(rows[0]).toMatch(/\s(?:data-|aria-)?disabled="(?:true)?"/u);
  expect(rows[2]).not.toContain('aria-disabled="true"');
});

it("a switch shows pending on its row only and reverts on failure", () => {
  const [wiki, , duck] = controls(render({}, new Set(["wikipedia"])));
  expect(wiki).toContain('aria-busy="true"');
  expect(wiki).toContain('aria-checked="true"');
  expect(duck).not.toContain('aria-busy="true"');
  const saved = controls(render())[0];
  expect(saved).toContain('aria-checked="true"');
  expect(saved).not.toContain('aria-busy="true"');
});

it("shows order, check and limits in sequence and disables their actions when off", () => {
  const html = render({ off: true });
  const ids = ["web-order-view", "web-eval-run", "research-limits-save"];
  const offsets = ids.map((id) => html.indexOf(`data-testid="${id}"`));
  expect(offsets.every((pos) => pos >= 0)).toBe(true);
  expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
  expect(html.match(/<button[^>]*data-testid="web-eval-run"[^>]*>/u)?.[0]).toMatch(
    /\s(?:data-|aria-)?disabled="(?:true)?"/u,
  );
});
