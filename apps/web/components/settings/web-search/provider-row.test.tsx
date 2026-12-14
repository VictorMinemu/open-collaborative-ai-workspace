import type { WebProviderView } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ProviderRow } from "./provider-row";

const health = { calls: 0, answered: 0, empty: 0, blocked: 0, errors: 0 };
const provider: WebProviderView = {
  id: "searxng",
  label: "SearXNG",
  layer: "engines",
  serves: ["news", "general"],
  enabled: true,
  toggleable: true,
  state: "idle",
  health,
};
const render = (changes: Partial<WebProviderView> = {}) =>
  renderToStaticMarkup(<ProviderRow provider={{ ...provider, ...changes }} onToggle={vi.fn()} />);
it("a provider row shows Working, Failing often, Resting until {time}, No calls yet, Off or Not set up", () => {
  for (const [state, text] of [
    ["working", "Working"],
    ["failing", "Failing often"],
    ["resting", "Resting until"],
    ["idle", "No calls yet"],
    ["off", "Off"],
    ["not_set_up", "Not set up"],
  ] as const) {
    const html = render({ state, cooldownUntil: "2027-01-20T02:30:00Z" });
    expect(html).toContain(text);
    expect(html).toContain('aria-label="SearXNG"');
    expect(html).toContain("News, general");
    expect(html).toContain(`data-state="${state}"`);
  }
});

it("health says '1 call' and '2 calls' and an idle provider gets no bar", () => {
  expect(render()).toContain("No calls in the last 7 days.");
  expect(render()).not.toContain("bg-emerald-600");
  for (const n of [1, 2]) {
    const html = render({ health: { ...health, calls: n, answered: n } });
    expect(html).toContain(n === 1 ? "1 call" : "2 calls");
    expect(html).toContain("bg-emerald-600");
  }
});

it("the last provider on is not toggleable and says why", () => {
  const html = render({ toggleable: false, disabledReason: "last_on" });
  expect(html).toContain("Keep at least one provider on.");
  expect(html.match(/<[^>]*data-testid="web-provider-switch"[^>]*>/u)?.[0]).toMatch(
    /\s(?:data-|aria-)?disabled="(?:true)?"/u,
  );
  expect(
    render({ state: "not_set_up", toggleable: false, disabledReason: "not_set_up", engines: [] }),
  ).toContain("OCW_SEARXNG_URL");
});

it("engines over 7 collapse behind Show all engines, and their names stay text", () => {
  const engines = Array.from({ length: 8 }, (_, i) => ({
    id: String(i),
    label: i === 1 ? "<em>search</em>" : `Engine ${i}`,
    state: "working" as const,
    health,
  }));
  const html = render({ engines });
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("Show all engines");
  expect(html.match(/data-testid="web-engine"/gu)).toHaveLength(7);
  expect(html).toContain("&lt;em&gt;search&lt;/em&gt;");
  expect(html).not.toContain("truncate");
  expect(render({ engines, state: "not_set_up" })).not.toContain('data-testid="web-engines-toggle"');
});
