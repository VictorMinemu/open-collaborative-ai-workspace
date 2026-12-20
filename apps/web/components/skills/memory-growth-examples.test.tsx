import type { GrowthExampleSet } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ExamplesForm } from "./growth-examples";

const show = (set: GrowthExampleSet, shared = false, conflict = false) =>
  renderToStaticMarkup(
    <ExamplesForm
      saved={set}
      shared={shared}
      busy={false}
      failure={conflict ? "changed" : null}
      onSave={async () => false}
      onReload={() => {}}
    />,
  );
it("explains the private empty state, explicit examples and visible audience", () => {
  const html = show({ revision: 0, examples: [] });
  for (const label of ["Saved examples", "Add example", "Only you", "comparison", "0 of 8"])
    expect(html).toContain(label);
  expect(html).not.toContain("Remove example");
});
it("retains all eight cases on conflict, names checks and offers recovery", () => {
  const html = show(
    {
      revision: 7,
      examples: Array.from({ length: 8 }, (_, i) => ({
        id: crypto.randomUUID(),
        label: `Case ${i + 1}`,
        prompt: "Release notes",
        required: ["ship"],
        forbidden: ["later"],
      })),
    },
    true,
    true,
  );
  for (const label of [
    "maintainers",
    "8 of 8",
    "Case 8",
    "Release notes",
    "Remove example 7",
    "Required",
    "Forbidden",
    "Save examples",
    "Cancel",
    "latest",
  ])
    expect(html).toContain(label);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Add example/u);
});
