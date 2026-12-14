import type { AiReadSource } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { SourcesGroups } from "./sources-groups";

const read: AiReadSource = { domain: "boe.es", href: "https://boe.es/law", outcome: "read" };
const render = (readSources?: AiReadSource[], sourceDomains = ["boe.es", "news.example"]) =>
  renderToStaticMarkup(
    <SourcesGroups
      text="From [news](https://news.example/article)"
      sourceDomains={sourceDomains}
      readSources={readSources}
    />,
  );

it("Read comes before Searched, a read domain appears once, an old answer keeps the single Sources row", () => {
  const html = render([read]);
  expect(html).toContain('data-testid="ai-sources-read"');
  expect(html.indexOf("ai-sources-read")).toBeLessThan(html.indexOf("ai-sources-searched"));
  expect(html).toContain('href="https://boe.es/law"');
  expect(html).toContain('href="https://news.example/article"');
  expect(html.match(/data-testid="ai-source-chip"/gu)).toHaveLength(1);
  const old = render();
  expect(old).toContain(">Sources</span>");
  expect(old.match(/data-testid="ai-source-chip"/gu)).toHaveLength(2);
  expect(old).not.toContain("ai-sources-searched");
});

it("read chips say blocked, needs a browser, archived or couldn't open and keep the domain in title", () => {
  const domain = `${"long".repeat(14)}.example`;
  const html = render(
    [
      { ...read, domain, outcome: "blocked" },
      { domain: "b.example", href: "https://b.example/read", outcome: "needs_browser" },
      {
        domain: "a.example",
        href: "https://a.example/read",
        outcome: "archived",
        archivedAt: "2026-10-01T12:00:00Z",
      },
      { domain: "c.example", href: "https://c.example/", outcome: "failed" },
    ],
    [],
  );
  for (const outcome of ["blocked", "needs a browser", "archived", "couldn&#x27;t open"])
    expect(html).toContain(` · ${outcome}`);
  expect(html).toContain(`title="${domain}"`);
  expect(html).toContain('class="truncate"');
  expect(html).toContain('aria-label="a.example, archived"');
  expect(html).toContain("Read from an archived copy of");
  expect(html).not.toContain("ai-sources-searched");
});

it("more than 8 chips in each group collapse behind +n", () => {
  const html = render(
    Array.from({ length: 10 }, (_, i) => ({
      domain: `domain${i}.example`,
      href: `https://domain${i}.example/page`,
      outcome: "read",
    })),
    Array.from({ length: 11 }, (_, i) => `result${i}.example`),
  );
  expect(html.match(/data-testid="ai-read-chip"/gu)).toHaveLength(8);
  expect(html.match(/data-testid="ai-source-chip"/gu)).toHaveLength(8);
  expect(html).toContain(">+2<");
  expect(html).toContain(">+3<");
  expect(html.match(/aria-expanded="false"/gu)).toHaveLength(2);
});
it("explicit empty reads show Searched, empty sources hide, and links stay safe", () => {
  expect(render([])).toContain("ai-sources-searched");
  expect(render([], [])).toBe("");
  expect(render([{ ...read, href: "javascript:alert(1)" }], [])).not.toContain("javascript:");
  expect(render([read], ["www.boe.es"])).not.toContain("ai-sources-searched");
});
