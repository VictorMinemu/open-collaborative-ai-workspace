import { expect, it } from "vitest";
import { composeResearchReport, researchSlug } from "./research-report";

const sources = [1, 3].map((n) => ({
  n,
  title: `Document ${n}`,
  url: `https://example.org/${n}`,
  host: "example.org",
  text: "The public record supports this statement.",
}));
const report = (findings: string) =>
  ["## Summary", "See [S3].", "## Findings", findings, "## Contradictions", "None found."].join("\n\n");
it("numbers repeated ids by first appearance and writes the actual sources last", () => {
  const out = composeResearchReport(
    report('- Verified: "The public record supports this statement." [S1]\n- Supported: B [S3]'),
    sources,
  );
  expect(out.body).toContain("See [1].");
  expect(out.body).toContain('statement." [2]');
  expect(out.body).toContain("B [1]");
  expect(out.body).toContain("## Unresolved\n\nNothing open.");
  expect(out.body.split("## Sources")[1]).toMatch(
    /Document 3.*https:\/\/example.org\/3[\s\S]*Document 1.*https:\/\/example.org\/1/u,
  );
  expect(out.cited).toEqual([3, 1]);
  expect(out.sources.map((s) => s.n)).toEqual([1, 2]);
  expect(JSON.stringify(out.sources)).not.toContain("public record");
});
it("strips typed URLs and Markdown links and reports how many were removed", () => {
  const out = composeResearchReport(
    report("- Supported: [See](https://lie.invalid/page) [S1] and https://lie.invalid/two"),
    sources,
  );
  expect(out.removedLinks).toBe(2);
  expect(out.body).not.toContain("lie.invalid");
});
it.each([
  "- Something [S3]",
  "- Supported: Foo",
  "- Verified: False [S99]",
  "- Inferred: A [2]",
  "- Unresolved: A [S0]",
])("refuses unlabelled or invented evidence %s", (line) => {
  expect(() => composeResearchReport(report(line), sources)).toThrow();
});
it("never lets a false quote count as verified and renders all four levels", () => {
  const out = composeResearchReport(
    report(
      [
        '- verified: "The public record supports this statement." [S3]',
        '- Verified: "invented" [S1]',
        "- Supported: Data [S1]",
        "- Inferred: Implication [S3]",
        "- Unresolved: More work.",
      ].join("\n"),
    ),
    sources,
  );
  expect(out.counts).toEqual({ verified: 1, supported: 1, inferred: 1, unresolved: 2 });
  expect(out.body).toContain('Unresolved: "invented" [2] (unverified quote)');
  expect(out.body).toContain("- Verified:");
});
it("accepts only ordered sections and never accepts a supplied Sources list", () => {
  const text = report("- Unresolved: Unknown.");
  expect(() => composeResearchReport(text.replace("## Summary", "## Contradictions"), sources)).toThrow();
  expect(() => composeResearchReport(`${text}\n## Sources\nFake`, sources)).toThrow();
});
it("makes a bounded filename even with accented, empty or long subjects", () => {
  expect(researchSlug("¿Qué pasó con la Ley de Costas?")).toBe("que-paso-con-la-ley-de-costas");
  expect(researchSlug("".padEnd(80, "á"))).toHaveLength(60);
  expect(researchSlug("...")).toMatch(/^[a-z0-9-]+$/u);
});

it.each([
  ["[label](/forged/path(nested))", "forged"],
  ["<https://forged.invalid/result>", "forged"],
  ["https&#58;&#47;&#47;forged.invalid/a", "forged"],
  ["[another]: /forged", "forged"],
  ["[label](project:forged)", "forged"],
  ["![icon](<poster(1).png>)", "poster"],
  ["https\\://forged.invalid", "forged"],
])("keeps only server links, including after Markdown decodes %s", (link, forbidden) => {
  const out = composeResearchReport(
    report("- Supported: Evidence [S1]").replace("See [S3].", `See [S3].\n${link}`),
    sources,
  );
  expect(out.body).not.toContain(forbidden);
  expect(out.body).not.toContain("<>");
  expect(out.removedLinks).toBe(1);
});
it("keeps the source id when a model wraps it in a link and checks the original quoted text", () => {
  const out = composeResearchReport(
    report('- Verified: "The public record supports this statement." [S1](https://forged.invalid)'),
    sources,
  );
  expect(out.body).toContain('statement." [2]');
  expect(out.counts.verified).toBe(1);
  expect(out.removedLinks).toBe(1);
});
it("rejects source ids in Markdown aliases even when a later renumber would make them valid", () => {
  expect(() => composeResearchReport(report("- Supported: See [S01] and [S3]"), sources)).toThrow();
});
it("displays plain text source titles without allowing a second destination", () => {
  const out = composeResearchReport(report("- Supported: A [S3]"), [
    { ...sources[1]!, title: "Source [site](https://forged.invalid) www.example.com" },
  ]);
  expect(out.body).not.toContain("forged.invalid");
  expect(out.body).not.toContain("www.example.com");
  expect(out.body).toContain("<https://example.org/3>");
});

it("preserves adjacent citations when removing a raw URL", () => {
  const out = composeResearchReport(report("- Supported: See https://forged.invalid/result[S1]"), sources);
  expect(out.removedLinks).toBe(1);
  expect(out.body).toContain("See [2]");
  expect(out.body).not.toContain("forged");
});
it("does not confer a verified label when stripping a destination changes the quotation", () => {
  const out = composeResearchReport(
    report('- Verified: "The public https://forged.invalid record supports this statement." [S1]'),
    sources,
  );
  expect(out.body).not.toContain("forged");
  expect(out.body).toContain("(unverified quote)");
  expect(out.counts).toMatchObject({ verified: 0, unresolved: 1 });
});
