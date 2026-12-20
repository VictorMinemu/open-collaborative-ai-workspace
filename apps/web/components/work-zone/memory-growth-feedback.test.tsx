import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { workInput } from "@/lib/growth-input";
import { WorkGrowthFeedback } from "./growth-feedback";

const choice = { id: "applied", title: "Briefing", version: "3012eca4" };
const selected = { ...choice, kind: "correction" as const };
const show = (choices = [choice], canPrompt = true) =>
  renderToStaticMarkup(
    <WorkGrowthFeedback choices={choices} canPrompt={canPrompt} selected={selected} onChange={() => {}} />,
  );
it("offers a keyboard-accessible applied version and a correction type just for this queued prompt", () => {
  const html = show();
  expect(html.match(/<select/g)).toHaveLength(2);
  expect(html.match(/(?:^|[ "])min-h-11\b/gu) ?? []).toHaveLength(2);
  for (const label of [
    "Feedback on a skill",
    "Briefing · 3012eca4",
    "Correction",
    "Always do this",
    "this prompt only",
  ])
    expect(html).toContain(label);
  expect(workInput("typed", selected, [choice])).toEqual({
    kind: "typed",
    feedback: { kind: "correction", skillVersionId: choice.id },
  });
});
it("hides stale or unavailable choices and cannot promote an excluded prompt", () => {
  const updated = [{ ...choice, version: "new" }];
  for (const html of [show([], true), show(updated), show([choice], false)]) expect(html).toBe("");
  expect(workInput("typed", selected, updated)).toEqual({ kind: "excluded" });
  expect(workInput("excluded", selected, [choice])).toEqual({ kind: "excluded" });
});
