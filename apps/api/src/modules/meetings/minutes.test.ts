import { expect, it } from "vitest";
import { parseMinutes } from "./minutes";

const line = { text: "Verify delivery", citations: ["r1"] };
const doc = {
  summary: [line],
  decisions: [],
  tasks: [{ ...line, owner: "Alex", due: null }],
  followUps: [],
  uncertainties: [],
};
it("refuses malformed provider output, invented citations, authority and side effects", () => {
  expect(parseMinutes(JSON.stringify(doc), 1)).toEqual(doc);
  for (const text of [
    "",
    "null",
    "```json\n" + JSON.stringify(doc) + "\n```",
    "[]",
    JSON.stringify({ ...doc, post: true }),
    JSON.stringify({ ...doc, summary: [{ ...line, citations: ["r2"] }] }),
    JSON.stringify({ ...doc, tasks: [{ ...doc.tasks[0], assigned: true }] }),
  ]) {
    expect(() => parseMinutes(text, 1)).toThrow(expect.objectContaining({ code: "meeting_invalid_output" }));
  }
});
