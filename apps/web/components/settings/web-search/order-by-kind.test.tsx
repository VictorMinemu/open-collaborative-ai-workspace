import type { WebProviderView, WebResearchSettingsView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { OrderByKind } from "./order-by-kind";

const chain: WebResearchSettingsView["order"]["default"] = {
  quick_fact: [],
  news: [],
  code: [
    { providers: ["github", "npm"], parallel: true },
    { providers: ["duckduckgo"], parallel: false },
  ],
  legal_es: [],
  research: [],
  general: [],
};
const github: WebProviderView = {
  id: "github",
  layer: "direct",
  label: "GitHub",
  enabled: true,
  toggleable: true,
  serves: ["code"],
  state: "working",
  health: { calls: 2, answered: 2, empty: 0, blocked: 0, errors: 0 },
};
const providers: WebProviderView[] = [
  { ...github, moved: "up" },
  { ...github, label: "npm", id: "npm" },
  { ...github, label: "DuckDuckGo", id: "duckduckgo", layer: "engines" },
];
const render = (options: WebProviderView[] = providers) =>
  renderToStaticMarkup(<OrderByKind order={{ default: chain, learned: chain }} providers={options} />);

it("Learned and Default tabs show six question kinds", () => {
  const html = render();
  expect(html).toContain('data-testid="web-order-view"');
  expect(html).toContain(">Learned<");
  expect(html).toContain(">Default<");
  expect(html.match(/data-testid="web-order-row"/gu)).toHaveLength(6);
});

it("a moved provider shows its chip and a parallel group renders as one step", () => {
  const html = render();
  expect(html).toContain("together:");
  expect(html).toContain("moved up");
  expect(html).toContain("GitHub");
  expect(html).toContain("npm");
  expect(html.match(/lucide-arrow-right/gu)).toHaveLength(1);
});

it("leaves disabled providers out of Learned and lists them on the row", () => {
  const html = render(providers.map((p) => (p.id === "npm" ? { ...p, enabled: false, state: "off" } : p)));
  expect(html).toContain("Off: npm.");
  expect(html).not.toContain("together:");
});
