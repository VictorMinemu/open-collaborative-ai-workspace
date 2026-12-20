import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { editNote, ReviewEditor, removeNote } from "./meeting-review";

const line = { text: "Confirm the date", citations: ["r1"] };
const document = {
  summary: [line],
  decisions: [],
  tasks: [{ ...line, owner: "Alex", due: "2026-12-28" }],
  followUps: [],
  uncertainties: [],
};
it("edits suggestions without introducing a task identity or losing evidence", () => {
  const changed = editNote(document, "tasks", 0, { text: "Check the date", owner: "Riley", due: null });
  expect(changed.tasks[0]).toEqual({ text: "Check the date", owner: "Riley", due: null, citations: ["r1"] });
  expect(document.tasks[0]?.owner).toBe("Alex");
  expect(removeNote(changed, "tasks", 0).tasks).toEqual([]);
});
it("requires deliberate review and keeps a generated candidate separate from publishing", () => {
  const ui = renderToStaticMarkup(
    <ReviewEditor
      document={document}
      rangeCount={1}
      onChange={vi.fn()}
      onSave={vi.fn()}
      onDiscard={vi.fn()}
      busy={false}
    />,
  );
  for (const label of [
    "Suggested only. No tasks have been assigned.",
    "Save reviewed draft",
    "Source 1",
    "Owner",
    "Due date",
    "Remove task",
  ])
    expect(ui).toContain(label);
  expect(ui).not.toContain("Publish to channel");
});
