import { GROWTH_POOL_MODEL, type MemoryGrowthSettings } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { growthKey } from "@/lib/memory-growth-queries";
import { callCeiling, initialReview, ReviewForm } from "./growth-controls";
import { growthModelLine } from "./growth-status";

const mock = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;
const metered = { backend: "org_key", provider: "openai", modelId: "gpt-4o" } as const;
const settings: MemoryGrowthSettings = {
  agentId: "a",
  agentName: "Nova",
  payer: "Northwind",
  models: [mock, metered],
  model: null,
  enabled: false,
  memory: false,
  style: false,
  patterns: false,
  skills: false,
  completions: false,
  sharedScopeId: null,
  allowMetered: false,
  teams: [],
  timeZone: "UTC",
  revision: 0,
  enrolledAt: null,
  nextRun: null,
  dailyLimit: 5,
  costLimitMicros: null,
  policyId: "a".repeat(64),
  state: "disabled",
  reason: null,
  latest: null,
};
const render = (patch: Partial<MemoryGrowthSettings> = {}, error: "changed" | null = null) =>
  renderToStaticMarkup(
    <ReviewForm
      settings={{ ...settings, ...patch }}
      onChange={() => {}}
      onRefresh={() => {}}
      busy={false}
      problem={error}
    />,
  );
it("separates identities and starts every purpose off without choosing a model", () => {
  expect(growthKey("o", "other", "s", "a")).not.toEqual(growthKey("o", "me", "s", "a"));
  expect(growthKey("o", "me", "s", "a")).not.toEqual(growthKey("o", "me", "other", "a"));
  const html = render();
  for (const name of [
    "Nova",
    "Northwind",
    "Review personal memory",
    "Suggest a writing style",
    "Propose changes for a team",
    "Suggest skills and automations",
    "Evaluate skill improvements",
    "Work Zone",
    "Save settings",
    "Choose a model",
  ])
    expect(html).toContain(name);
  expect(initialReview(settings).model).toBeNull();
  expect(html).not.toContain('aria-checked="true"');
  expect(render({ models: [] })).toContain("No eligible model is set up.");
});
it("offers the subscription pool as its own choice, names who pays and asks no metered consent", () => {
  expect(render()).not.toContain("ChatGPT subscription");
  const offered = render({ models: [GROWTH_POOL_MODEL] });
  expect(offered).toContain("Organization ChatGPT subscription (pool)");
  const enrolled = render({
    models: [GROWTH_POOL_MODEL],
    model: GROWTH_POOL_MODEL,
    enabled: true,
    memory: true,
    revision: 1,
    enrolledAt: "2026-12-14T01:00:00Z",
    state: "queued",
  });
  expect(enrolled).toContain("ChatGPT subscription (pool), not metered");
  expect(enrolled).toContain("Runs on Northwind’s ChatGPT subscription accounts.");
  expect(enrolled).not.toContain("Allow metered calls");
  expect(enrolled).not.toContain("Confirm metered calls");
  expect(growthModelLine(GROWTH_POOL_MODEL)).toBe("ChatGPT subscription (pool) · Not metered");
});
it("retains the owner's chosen review zone and shows the actual next local time", () => {
  const enrolled = {
    ...settings,
    enrolledAt: "2026-12-12T00:00:00Z",
    timeZone: "America/Bogota",
    nextRun: "2026-12-14T07:00:00Z",
  };
  expect(initialReview(enrolled).timeZone).toBe("America/Bogota");
  const html = render(enrolled);
  expect(html).toContain("Time zone");
  expect(html).toContain('data-testid="growth-review-zone"');
  expect(html).toContain('value="America/Bogota"');
  expect(html).toContain("Dec 14, 2:00 AM");
});
it("keeps the hint out of the switch name while its full label remains tappable", () => {
  const html = render();
  const switches = Array.from(html.matchAll(/<[^>]*data-slot="switch"[^>]*>/gu), ([tag]) => tag);
  expect(switches).toHaveLength(6);
  for (const tag of switches) {
    const id = tag.match(/aria-labelledby="([^"]+)-title"/u)?.[1];
    expect(id).toBeTruthy();
    expect(tag).toContain(`aria-labelledby="${id}-title"`);
    expect(html).toContain(`for="${id}"`);
    expect(html).toContain(`id="${id}"`);
    expect(html).toContain(`id="${id}-title"`);
    expect(tag).toContain(`aria-describedby="${id}-hint"`);
    expect(html).toContain(`id="${id}-hint"`);
  }
  expect(html).toContain(">Review personal memory</span>");
});
it("gives every mobile switch its own 44-pixel touch target in addition to the label", () => {
  const html = render();
  expect(html.match(/max-lg:after:-inset-x-1\.5/g)).toHaveLength(6);
  expect(html.match(/max-lg:after:-inset-y-3\.5/g)).toHaveLength(6);
});
it("reconfirms metered consent and constrains the combined purpose ceiling", () => {
  const selected = {
    ...settings,
    enabled: true,
    model: metered,
    memory: true,
    style: true,
    skills: true,
    patterns: true,
    completions: true,
    sharedScopeId: "team",
    allowMetered: true,
    revision: 3,
    state: "queued" as const,
  };
  expect(callCeiling(selected, 5)).toBe(5);
  expect(callCeiling(selected, 2)).toBe(2);
  expect(callCeiling({ ...settings, style: true }, 5)).toBe(1);
  expect(callCeiling({ ...settings, patterns: true, memory: true }, 5)).toBe(1);
  expect(initialReview(selected).allowMetered).toBe(false);
  const html = render(selected);
  for (const text of ["Allow metered calls", "5 calls", "Pause reviews", "Clear review data", "gpt-4o"])
    expect(html).toContain(text);
  expect(
    render({
      state: "paused",
      model: metered,
      revision: 2,
      memory: true,
      enrolledAt: "2026-12-14T01:00:00Z",
    }),
  ).toContain("Resume reviews");
  expect(render({ state: "unavailable", reason: "access_lost" })).toContain("access");
  expect(render({}, "changed")).toContain("latest");
});
