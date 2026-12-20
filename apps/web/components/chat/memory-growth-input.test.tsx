import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FeedbackSelector } from "./feedback-selector";

it("renders a named and versioned feedback choice only for eligible skills", () => {
  const choice = { id: "secret-id", title: "Weekly brief", version: "1.0.0" };
  const component = (choices: (typeof choice)[], selected = false) =>
    renderToStaticMarkup(
      <FeedbackSelector
        choices={choices}
        selected={selected ? { ...choice, kind: "correction" } : null}
        onChange={() => {}}
      />,
    );
  expect(component([])).toBe("");
  const initial = component([choice]);
  expect(initial).toContain("Feedback on a skill");
  expect(initial).toContain("Weekly brief");
  expect(initial).toContain("1.0.0");
  expect(initial).not.toContain("Always do this");
  const options = component([choice], true);
  expect(options).toContain("Correction");
  expect(options).toContain("Always do this");
  expect(options.match(/(?:^|[ "])min-h-11\b/gu) ?? []).toHaveLength(2);
});
