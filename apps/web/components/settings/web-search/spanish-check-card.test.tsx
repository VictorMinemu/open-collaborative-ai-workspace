import type { WebEvalLatest } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SpanishCheckCard } from "./spanish-check-card";

const render = (latest: Partial<WebEvalLatest> = {}) =>
  renderToStaticMarkup(
    <SpanishCheckCard
      latest={{ state: "never", startedBy: null, total: 50, ...latest }}
      providers={[]}
      onRun={vi.fn()}
    />,
  );

it("shows the cost before the Spanish check has ever run", () => {
  const html = render();
  expect(html).toContain("Not run yet.");
  expect(html).toContain("about 100 searches");
  expect(html).toContain("Run Spanish check");
  expect(html).not.toContain('role="progressbar"');
});

it("shows running progress n of 50, disables a second run and describes the progress", () => {
  const html = render({ state: "running", done: 24, startedBy: "Sam" });
  expect(html).toContain('role="progressbar"');
  expect(html).toContain('aria-valuemax="50"');
  expect(html).toContain('aria-valuetext="Question 24 of 50"');
  expect(html).toContain("You can leave this page.");
  expect(html.match(/<button[^>]*data-testid="web-eval-run"[^>]*>/)?.[0]).toMatch(
    /\s(?:data-|aria-)?disabled="(?:true)?"/u,
  );
});

it("renders both result tables, rounded scores, narrow rows and the failure count", () => {
  const html = render({
    state: "done",
    score: 41,
    startedBy: "Marta",
    finishedAt: "2026-12-01T20:00:00Z",
    byKind: { code: { questions: 10, good: 9 } },
    byProvider: { github: { questions: 3, good: 2 } },
    unsearchable: 2,
  });
  expect(html).toContain("41 of 50 questions found a good source in the top 5 (82%).");
  expect(html).toContain("2 questions couldn&#x27;t be searched");
  expect(html.match(/<caption/gu)).toHaveLength(2);
  expect(html).toContain("Questions it answered");
  expect(html).toContain("9 of 10 (90%)");
  expect(html).toContain("2 of 3 (67%)");
  expect(html).toContain("md:hidden");
});

it("renders a failure as text, never as an empty result or markup", () => {
  const html = render({ state: "failed", reason: "<script>timeout</script>" });
  expect(html).toContain("The check stopped: &lt;script&gt;timeout&lt;/script&gt;.");
  expect(html).not.toContain("web-eval-result");
});
