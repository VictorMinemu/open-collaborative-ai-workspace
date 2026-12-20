import { isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { personalUsageKey } from "@/lib/ai-usage-queries";
import { agentPageFor } from "./agent-section";
import { resolveAgentRoute, usagePath } from "./model";
import { PersonalUsagePage, usagePeriod } from "./personal-usage";
import { UsageBudgets } from "./usage-budgets";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/agent/usage",
  useSearchParams: () => new URLSearchParams(),
}));
it("accepts the viewer-wide route only and uses the one section switch", () => {
  expect(usagePath).toBe("/agent/usage");
  const route = resolveAgentRoute(["usage"]);
  expect(route).toEqual({ kind: "usage" });
  expect(resolveAgentRoute(["usage", "extra"])).toEqual({ kind: "unknown" });
  const page = agentPageFor(route, null);
  expect(isValidElement(page) && page.type).toBe(PersonalUsagePage);
});
it("separates account and filter caches, uses half-open visible UTC periods", () => {
  const day = new Date("2026-01-01T23:59:59.000Z");
  const period = usagePeriod("today", day);
  expect(period).toEqual({ from: "2026-01-01", until: "2026-01-02" });
  expect(usagePeriod("week", day)).toEqual({ from: "2025-12-29", until: "2026-01-02" });
  expect(usagePeriod("month", day)).toEqual(period);
  const key = personalUsageKey("org", "first", period);
  expect(key).not.toEqual(personalUsageKey("org", "second", period));
  expect(key).not.toEqual(personalUsageKey("other", "first", period));
  expect(key).not.toEqual(personalUsageKey("org", "first", { ...period, activity: "private" }));
});
it("uses the server band with words, never derives it from a rounded progress bar", () => {
  const render = (
    band: 80 | 95 | null,
    used: string,
    state: "active" | "disabled" | "exhausted" | "unmeasured" | "no_budget" = "active",
  ) =>
    renderToStaticMarkup(
      <UsageBudgets
        today={{
          day: "2026-01-01",
          resetsAt: "2026-01-02T00:00:00Z",
          limits: [{ kind: "org_cost", used, limit: "10000", state, band }],
        }}
      />,
    ).replaceAll("&#x27;", "'");
  expect(render(null, "7999")).not.toContain("80%");
  expect(render(80, "8000")).toContain("80% of today's budget used");
  expect(render(95, "9500")).toContain("95% of today's budget used");
  expect(render(80, "9499")).toContain("At least 80% of today's budget used");
  expect(render(95, "10000", "exhausted")).toContain("At least 95% of today's budget used");
  for (const [state, text] of [
    ["disabled", "Disabled"],
    ["exhausted", "Limit reached"],
    ["no_budget", "No budget"],
    ["unmeasured", "Measurement unavailable"],
  ] as const)
    expect(render(null, "0", state)).toContain(text);
});

it("uses singular and plural counts independently for daily request limits", () => {
  const ui = renderToStaticMarkup(
    <UsageBudgets
      today={{
        day: "2026-01-01",
        resetsAt: "2026-01-02T00:00:00Z",
        limits: [
          { kind: "org_requests", used: "1", limit: "1", state: "exhausted", band: 95 },
          { kind: "plan_requests", used: "0", limit: "2", state: "active", band: null },
        ],
      }}
    />,
  );
  expect(ui).toContain("1 request of 1 request<");
  expect(ui).toContain("0 requests of 2 requests");
});
