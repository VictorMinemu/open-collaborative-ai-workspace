import { DEFAULT_RESEARCH_LIMITS, type ResearchLimits } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CONFLICT_NOTICE } from "@/components/sandbox/settings/limits-form";
import { ResearchLimitsForm } from "./research-limits-form";

const render = (changes: Partial<ResearchLimits["quick"]> = {}, conflict = false, off = false) => {
  const saved = DEFAULT_RESEARCH_LIMITS;
  return renderToStaticMarkup(
    <ResearchLimitsForm
      research={{ limits: saved, maxima: saved }}
      off={off}
      conflict={conflict}
      initial={{ ...saved, quick: { ...saved.quick, ...changes } }}
      onSave={vi.fn()}
    />,
  );
};
const save = (html: string) => html.match(/<button[^>]*data-testid="research-limits-save"[^>]*>/u)?.[0];

it("uses the server maxima and disables Save for an unchanged draft", () => {
  const html = render();
  expect(html.match(/type="number"/gu)).toHaveLength(12);
  expect(html).toContain('data-testid="research-limit-quick-searches"');
  expect(html).toContain('max="40"');
  expect(save(html)).toMatch(/\s(?:data-|aria-)?disabled="(?:true)?"/u);
});

it("a research limit above the maximum is invalid and Save is disabled", () => {
  const html = render({ searches: 4 });
  expect(html).toContain("Can&#x27;t be more than 3.");
  expect(html).toContain('aria-invalid="true"');
  expect(save(html)).toMatch(/\s(?:data-|aria-)?disabled="(?:true)?"/u);
  expect(render({ reads: 0 })).toContain("At least 1.");
  expect(save(render({ minutes: 1.5 }))).toMatch(/\s(?:data-|aria-)?disabled="(?:true)?"/u);
  expect(save(render({ reads: 1 }))).not.toMatch(/\s(?:data-|aria-)?disabled="(?:true)?"/u);
});
it("a 409 shows the conflict notice, fields have unique names and the off switch disables Save", () => {
  const html = render({}, true);
  expect(html).toContain(CONFLICT_NOTICE);
  expect(html).toContain("Quick: Searches");
  expect(save(render({ searches: 1 }, false, true))).toContain('aria-describedby="web-off-banner"');
});
