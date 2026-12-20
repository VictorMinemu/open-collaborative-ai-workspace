import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { Markdown } from "./markdown";

const citations = {
  sources: new Map([[2, { title: "Agency report", host: "example.org" }]]),
  onCite: vi.fn(),
};
const render = (text: string, options: Partial<ComponentProps<typeof Markdown>> = {}) =>
  renderToStaticMarkup(createElement(Markdown, { text, ...options }));

it("[2] outside code becomes a CitationRef when source 2 is listed", () => {
  const html = render("Experts [2] agree.", { citations });
  expect(html).toContain('aria-label="Source 2: Agency report"');
  expect(html).toMatch(/<button[^>]*data-testid="research-cite"[^>]*data-n="2"[^>]*>\[2\]<\/button>/);
});

it("without the props the output is byte-identical to today's", () => {
  expect(render("- Verified: text [2] (unverified quote)")).toMatchInlineSnapshot(`
    "<div class="ocw-markdown chat-markdown text-[14.5px] leading-[1.55] text-foreground/95" data-variant="chat"><div class="whitespace-normal [&amp;&gt;*:first-child]:mt-0 [&amp;&gt;*:last-child]:mb-0 space-y-0"><ul class="my-1 list-disc pl-5">
    <li class="my-0.5 pl-0.5">Verified: text [2] (unverified quote)</li>
    </ul></div></div>"
  `);
});

it("[9] with no source and [2] inside code or links stay text", () => {
  const html = render("Unknown [9], [02], `[2]`, [see [2]](https://example.org).\n\n```\n[2]\n```", {
    citations,
  });
  expect(html).not.toContain("research-cite");
  expect(html).toContain("[9]");
  expect(html).toContain("[02]");
  expect(html).toContain("[2]");
});

it("keeps sources local to the report, even with a cached processor", () => {
  const other = { sources: new Map([[2, { title: "Other title", host: "other.example" }]]), onCite: vi.fn() };
  expect(render("See [2]", { citations })).toContain("Agency report");
  expect(render("See [2]", { citations: other })).toContain("Other title");
  expect(render("See [2]", { citations: { ...other, sources: new Map() } })).not.toContain("research-cite");
});

it("a leading 'Verified:' list item becomes an EvidenceBadge and '(unverified quote)' an UnverifiedQuoteMark only with evidence on", () => {
  const body =
    "Verified: outside.\n\n- Verified: fact [2] (unverified quote)\n- Supported: report\n- Inferred: guess\n- Unresolved: question\n- not Verified: fact\n\n`(unverified quote)`";
  const html = render(body, { citations, evidence: true });
  expect(html.match(/data-testid="research-level"/gu)).toHaveLength(4);
  for (const level of ["verified", "supported", "inferred", "unresolved"])
    expect(html).toContain(`data-level="${level}"`);
  expect(html.match(/data-testid="research-unverified"/gu)).toHaveLength(1);
  expect(html).toContain("Verified: outside.");
  expect(html).toContain("not Verified: fact");
  expect(render(body, { citations })).not.toMatch(/research-level|research-unverified/);
  expect(render(body, { evidence: true })).not.toContain("research-cite");
});

it("handles a loose list and keeps HTML inert", () => {
  const html = render(
    '- Verified: first\n\n  Verified: second\n\n- Unresolved: last\n\n<span data-citation="2" onclick="alert(1)">fake</span>',
    { citations, evidence: true },
  );
  expect(html.match(/data-testid="research-level"/gu)).toHaveLength(2);
  expect(html).toContain("Verified: second");
  expect(html).not.toMatch(/research-cite|<span[^>]*onclick/);
});

it("leaves all navigation in a research report to the server's citation list", () => {
  const body = "- Supported: [site](/unlisted) <https://other.example/> [2]";
  const report = render(body, { citations, evidence: true });
  expect(report).toContain("research-cite");
  expect(report).toContain("site");
  expect(report).not.toMatch(/href="(?:\/unlisted|https:\/\/other\.example)/u);
  expect(render(body, { citations })).toContain('href="https://other.example/"');
});
