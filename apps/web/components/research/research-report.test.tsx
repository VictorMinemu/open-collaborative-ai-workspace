import type { MessageResearch } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PartialBanner } from "./partial-banner";
import { ReportSources } from "./report-sources";
import { ResearchReportHeader } from "./research-report-header";

const report: MessageResearch = {
  taskId: "task",
  depth: "deep",
  partial: null,
  counts: { verified: 1, supported: 0, inferred: 0, unresolved: 2 },
  removedLinks: 0,
  sources: [{ n: 1, title: "The <terms>", host: "example.org", url: "https://example.org/terms?lang=en" }],
};

it("the report header counts sources, verified and unresolved with singular strings", () => {
  const html = renderToStaticMarkup(<ResearchReportHeader research={report} agentName="Nova" />);
  expect(html).toContain("Research report");
  expect(html).toContain("Deep · 1 source · 1 verified · 2 unresolved");
  expect(html).toContain("About the labels");
});

it("the partial banner names the exhausted budget or Stop and hides on completion", () => {
  const render = (partial: MessageResearch["partial"]) =>
    renderToStaticMarkup(<PartialBanner partial={partial} />);
  expect(render(null)).toBe("");
  expect(render({ reason: "reads" })).toContain(
    "Partial report: the page-read limit ran out before every question was answered.",
  );
  expect(render({ reason: "stopped", by: { id: "sam", name: "Sam" } })).toContain("Sam stopped it");
  expect(render({ reason: "minutes" })).toContain('role="note"');
});

it("Sources show title and domain, never the raw URL beyond the domain", () => {
  const html = renderToStaticMarkup(
    <ReportSources research={{ ...report, removedLinks: 1 }} messageId="m" agentName="Nova" />,
  );
  expect(html).toContain('href="https://example.org/terms?lang=en"');
  expect(html.replace(/<[^>]+>/gu, "")).not.toContain("?lang=");
  expect(html).toContain("The &lt;terms&gt;");
  expect(html).toContain("example.org");
  expect(html).toContain('id="research-m-src-1"');
  expect(html).toContain('tabindex="-1"');
  expect(html).toContain('rel="noopener noreferrer nofollow"');
  expect(html).toContain("1 link written by Nova was removed");
});
it("uses assigned source numbers, archived dates and inert text for invalid URLs", () => {
  const sources = [
    {
      n: 4,
      title: "Plain",
      host: "foo.example",
      url: "javascript:alert(0)",
      archivedAt: "2026-12-01T01:00:00Z",
    },
  ];
  const html = renderToStaticMarkup(
    <ReportSources research={{ ...report, sources }} messageId="m" agentName="Nova" />,
  );
  expect(html).toContain('value="4"');
  expect(html).toContain("archived copy of");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("research-removed-links");
});
