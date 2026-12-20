import { expect, it } from "vitest";
import { proposalDiffs, STALE_MEMORY_COPY } from "./proposal-view";

it("splits sensitive offsets at the byte-preserving boundary, keeps both labels and reuses a single decision", () => {
  const value = {
    path: "MEMORY.md",
    base: "before",
    proposed: "after",
    spill: { path: "topics/main-a.md", content: "new\ntext" },
  };
  expect(proposalDiffs(value, [{ start: 3, end: 8 }])).toEqual([
    { path: "MEMORY.md", base: "before", proposed: "after", highlights: [{ start: 3, end: 5 }] },
    { path: "topics/main-a.md", base: "", proposed: "new\ntext", highlights: [{ start: 0, end: 3 }] },
  ]);
  expect(proposalDiffs({ ...value, spill: undefined }, [])).toHaveLength(1);
  expect(STALE_MEMORY_COPY).toBe("This change is out of date. Review a new proposal.");
});
