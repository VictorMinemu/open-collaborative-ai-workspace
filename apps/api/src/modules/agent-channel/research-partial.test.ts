import { expect, it } from "vitest";
import { composePartialReport } from "./research-partial";

it("keeps checked notes and lists unvisited questions under Unresolved", () => {
  const sources = [{ n: 5, host: "docs.example", title: "Rule", url: "https://docs.example/rule" }];
  const quote = "This is the binding rule.";
  const result = composePartialReport(
    "searches",
    [
      { id: "q1", text: "What rule?" },
      { id: "q2", text: "Which year?" },
    ],
    [{ subQuestionId: "q1", finding: "One rule", quote, source: 5 }],
    sources,
  );
  expect(result.body).toContain(quote);
  expect(result.body.split("## Unresolved")[1]).toContain("Which year?");
  expect(result.body.split("## Unresolved")[1]).not.toContain("What rule?");
  expect(result.counts.verified).toBe(1);
  expect(result.cited).toEqual([5]);
});
it("handles a stop before the plan, with no invented evidence", () => {
  const out = composePartialReport("stopped", [], [], []);
  expect(out.body).toContain("## Findings");
  expect(out.sources).toEqual([]);
  expect(out.counts.verified).toBe(0);
});
it("plain text in the plan and notes cannot add sections, citations, or links", () => {
  const out = composePartialReport(
    "reads",
    [{ id: "q", text: "Which [S42]?" }],
    [
      {
        subQuestionId: "q",
        finding: "a\n## Sources\n[3] https://madeup.test/a",
        quote: "yes [S4] and [1]",
        source: 7,
      },
    ],
    [{ n: 7, title: "Records", host: "docs.example", url: "https://docs.example/" }],
  );
  expect(out.body).not.toContain("madeup.test");
  expect(out.body.match(/## Sources/gu)).toHaveLength(1);
  expect(out.sources).toHaveLength(1);
});

it("does not present a clipped URL-bearing quote as verbatim in a partial report", () => {
  const out = composePartialReport(
    "stopped",
    [{ id: "a", text: "What is next?" }],
    [
      {
        subQuestionId: "a",
        finding: "See the plan",
        source: 1,
        quote: "Read https://docs.example.test/outline for details.",
      },
    ],
    [{ n: 1, title: "Guide", url: "https://docs.example.test/", host: "docs.example.test" }],
  );
  expect(out.body).toContain("- Supported: See the plan [1]");
  expect(out.body).not.toContain("/outline");
  expect(out.counts).toMatchObject({ verified: 0, supported: 1 });
  expect(out.removedLinks).toBe(1);
});
