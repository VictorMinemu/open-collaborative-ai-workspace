import type { GrowthRunSummary } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GrowthStatus } from "./growth-status";

const latest: GrowthRunSummary = {
  id: "id",
  trigger: "nightly",
  state: "incomplete",
  reason: "interrupted",
  calls: 1,
  createdAt: "2026-12-14T02:00:00Z",
  window: null,
  skippedWindows: 0,
};
const render = (run: GrowthRunSummary | null) =>
  renderToStaticMarkup(
    <GrowthStatus latest={run} nextRun="2026-12-15T02:00:00Z" timeZone="America/Bogota" />,
  );
it("distinguishes unavailable or interrupted reviews and never proposes a paid retry", () => {
  const html = render(latest);
  expect(html).toContain("This review was interrupted. It won’t be sent again.");
  expect(html).toContain("America/Bogota");
  expect(html).not.toMatch(/completed|retry/iu);
  expect(render(null)).toContain("No reviews yet");
  for (const [reason, label] of [
    ["no_sources", "No eligible messages in this period"],
    ["quota", "limit"],
    ["policy_changed", "limits"],
    ["source_changed", "changed"],
    ["access_lost", "access"],
    ["model_unavailable", "model"],
  ] as const)
    expect(render({ ...latest, reason, state: "skipped" })).toContain(label);
});
