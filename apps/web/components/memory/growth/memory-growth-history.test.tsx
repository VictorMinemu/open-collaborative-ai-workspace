import type { GrowthRunDetail } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { growthKey, historyKey } from "@/lib/memory-growth-queries";
import { GrowthHistoryRows, ReviewDetail, weekAnchor } from "./growth-history";

const run: GrowthRunDetail = {
  id: "run",
  trigger: "nightly",
  createdAt: "2026-12-10T02:00:00Z",
  window: null,
  state: "completed",
  reason: null,
  calls: 1,
  skippedWindows: 0,
  model: { backend: "org_key", modelId: "writer", provider: "openai" },
  changes: [
    { fileId: "note", scopeId: "scope", path: "weekly-log.md", version: 2, week: "2026-W50" },
    { fileId: "main", scopeId: "scope", path: "MEMORY.md", version: 4 },
  ],
  suggestions: [],
  steps: [{ purpose: "private", state: "completed", reason: null }],
};
const render = (data: GrowthRunDetail) => renderToStaticMarkup(<ReviewDetail run={data} />);
it("links the visible weekly heading, exact revisions and previous versions without another restore action", () => {
  const html = render(run);
  expect(html).toContain("/memory/scope/weekly-log.md?week=2026-W50#week-2026-W50");
  expect(html).toContain("/memory/scope/MEMORY.md?tab=history&amp;v=4");
  expect(html).toContain("/memory/scope/MEMORY.md?tab=history&amp;v=3");
  expect(html).toContain("writer");
  expect(html).toContain("Metered");
  expect(html).not.toMatch(/<button|decline|save now/iu);
  expect(weekAnchor("2026-W50")).toBe("week-2026-W50");
  expect(weekAnchor("../elsewhere")).toBeNull();
  expect(render({ ...run, changes: [] })).not.toMatch(/weekly-log|MEMORY.md|changes?\s+\d/iu);
});
it("shows terminal reasons and no retry for uncertain dispatch", () => {
  const rows = renderToStaticMarkup(
    <GrowthHistoryRows
      rows={[
        { ...run, state: "incomplete", reason: "interrupted" },
        { ...run, id: "empty", state: "skipped", reason: "no_sources" },
        { ...run, id: "cancelled", state: "stale", reason: "consent_changed" },
      ]}
      zone="Europe/Madrid"
      selected={null}
      onSelect={() => {}}
    />,
  );
  expect(rows).toContain("This review was interrupted. It won’t be sent again.");
  expect(rows).toContain("No eligible messages in this period");
  expect(rows).toContain("Review settings changed");
  expect(rows).not.toMatch(/Try again|Retry|weekly-log/);
  expect(
    renderToStaticMarkup(<GrowthHistoryRows rows={[]} zone="UTC" selected={null} onSelect={() => {}} />),
  ).toContain("No reviews yet");
  const key = historyKey(growthKey("o", "m", "s", "a"), "run");
  for (const input of [
    ["o", "m2", "s", "a"],
    ["o2", "m", "s", "a"],
    ["o", "m", "s", "a2"],
    ["o", "m", "s2", "a"],
  ] as const)
    expect(key).not.toEqual(historyKey(growthKey(input[0], input[1], input[2], input[3]), "run"));
});
