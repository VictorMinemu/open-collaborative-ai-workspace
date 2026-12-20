import type { AgentCardResearch } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ResearchBody, ResearchQuestion } from "./research-body";

const research: AgentCardResearch = {
  question: "What is the law?",
  depth: "standard",
  phase: "planning",
  askedBy: { id: "u", name: "Ana" },
  plan: [],
  budgets: {
    turns: { used: 3, limit: 8 },
    searches: { used: 6, limit: 6 },
    reads: { used: 7, limit: 12 },
    minutes: { used: 1, limit: 3 },
  },
};
const render = (over: Partial<AgentCardResearch> = {}) =>
  renderToStaticMarkup(
    <ResearchBody
      research={{ ...research, ...over }}
      agentName="Nova"
      reportHref="/chat/sales?thread=root&m=report"
    />,
  );

it("shows the planning line with no plan list", () => {
  const html = render();
  expect(html).toContain("Making a plan…");
  expect(html).toContain("Standard · asked by Ana");
  expect(html).not.toContain('data-testid="research-plan"');
});

it("shows 6 sub-questions then Show more, preserving the state words and singular count", () => {
  const states = ["done", "active", "pending", "unresolved", "skipped", "done", "active", "pending"] as const;
  const html = render({
    phase: "researching",
    plan: states.map((state, i) => ({ id: String(i), text: `Sub-question ${i + 1}`, state, sources: i + 1 })),
  });
  expect(html.match(/data-testid="research-subq"/gu)).toHaveLength(6);
  expect(html).toContain('aria-label="Plan"');
  expect(html).toContain("Show 2 more");
  expect(html).not.toContain("Sub-question 7");
  for (const text of ["1 source", "Researching", "Not started", "Unresolved", "Not reached", "6 sources"])
    expect(html).toContain(text);
});

it("shows four meters with used of limit, amber and used up at the limit", () => {
  const html = render();
  expect(html.match(/role="progressbar"/gu)).toHaveLength(4);
  expect(html).toContain('aria-label="Page reads used"');
  expect(html).toContain('aria-valuetext="3 of 8"');
  expect(html).toContain('aria-valuetext="6 of 6"');
  expect(html).toContain('aria-description="Used up"');
  expect(html).toContain("6 of 6 · used up");
  expect(html).toContain("bg-amber-500");
  expect(html).toContain("@[26rem]:grid-cols-4");
});

it("done shows View report and a summary, partial and stopped show the reason", () => {
  const result = { reportMessageId: "report", counts: { sources: 1, unresolved: 2 } };
  const html = render({ ...result, phase: "done" });
  expect(html).toContain("View report");
  expect(html).toContain('href="/chat/sales?thread=root&amp;m=report"');
  expect(html).toContain("Report posted · 1 source · 2 unresolved");
  expect(render({ ...result, phase: "partial", endReason: "searches" })).toContain(
    "The search limit ran out. A partial report was posted.",
  );
  expect(render({ ...result, phase: "partial", endReason: "deadline" })).toContain("The time limit ran out.");
  expect(render({ ...result, phase: "stopped", stoppedBy: { id: "s", name: "Sam" } })).toContain(
    "Stopped by Sam. A partial report was posted.",
  );
  expect(render({ phase: "stopped", stoppedBy: { id: "s", name: "Sam" } })).toContain(
    "Nothing was found to report yet.",
  );
});

it("does not offer a report on failure or when missing", () => {
  const html = render({ phase: "failed", endReason: "error", reportMessageId: "stale" });
  expect(html).not.toContain("View report");
  expect(html).toContain("Ask Nova to try again.");
  expect(render({ phase: "done" })).not.toContain("View report");
});

it("the full question clamps to 3 lines and is plain text", () => {
  const question = "<em>Question</em>".repeat(20);
  const html = renderToStaticMarkup(<ResearchQuestion titleId="q" text={question} />);
  expect(html).toContain("line-clamp-3");
  expect(html).toContain('id="q"');
  expect(html).toContain("&lt;em&gt;Question&lt;/em&gt;".repeat(20));
});
