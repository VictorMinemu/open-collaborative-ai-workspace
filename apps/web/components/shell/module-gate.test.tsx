import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ModuleOff } from "./module-gate";

/**
 * The in-place off state of a denied module (ADR-0024, P-08): its one way on, Go to Chat, is a 44 px target below 1024
 * like every other control of a page (the 07.27-36 review of `/skills` at 390 measured it at 36 px).
 */
describe("ModuleOff", () => {
  it("names the module, and Go to Chat is a 44 px link on touch widths", () => {
    const html = renderToStaticMarkup(<ModuleOff module="skills" />);
    expect(html).toContain('data-testid="module-off"');
    expect(html).toContain("Skills is turned off for you");
    const link = /<a[^>]*href="\/chat"[^>]*>/.exec(html)?.[0] ?? "";
    expect(link).not.toBe("");
    expect(/class="([^"]*)"/.exec(link)?.[1]?.split(/\s+/)).toContain("max-lg:h-11");
  });
});
