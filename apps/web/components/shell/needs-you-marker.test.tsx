import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NeedsYouMarker } from "./needs-you-marker";

/**
 * 07.24-06 Task 2 (D-04; UI-SPEC § 4.1): one "Needs you" marker for agent chat rows and DM rows, in the Work Zone
 * "Approval" reason's look (amber 12/500 with `Hand`). Static markup in node.
 */

/**
 * amber-800 in light (07.24-40): amber-700 measured 4.22:1 on an active chat row (`bg-sidebar-accent`, #ebebee) in the
 * e2e axe run, under AA's 4.5:1 for 12 px text; amber-800 is the tone "Expires in" already uses for the same reason.
 */
const AMBER = ["text-amber-800", "dark:text-amber-400", "font-medium", "text-[12px]"];

/** The text a screen reader reads: every text node, minus `aria-hidden` subtrees (the icon). */
function accessibleText(html: string): string {
  return html
    .replace(/<svg[^>]*aria-hidden="true"[\s\S]*?<\/svg>/g, "")
    .replace(/<[^>]+>/g, "")
    .trim();
}

describe("NeedsYouMarker", () => {
  it("label variant renders the word", () => {
    const html = renderToStaticMarkup(<NeedsYouMarker variant="label" />);
    expect(accessibleText(html)).toBe("Needs you");
    expect(html).not.toContain("sr-only");
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
    expect(html).toContain("lucide-hand");
  });

  it("icon variant has an accessible name 'Needs you'", () => {
    const html = renderToStaticMarkup(<NeedsYouMarker variant="icon" />);
    expect(accessibleText(html)).toMatch(/^needs you$/i);
    // The only text is screen-reader-only; the visible content is the icon.
    expect(html).toMatch(/<span class="sr-only">needs you<\/span>/);
    expect(html.replace(/<span class="sr-only">needs you<\/span>/, "").replace(/<[^>]+>/g, "")).toBe("");
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
  });

  it("both variants carry the test id and the amber classes", () => {
    for (const variant of ["label", "icon"] as const) {
      const html = renderToStaticMarkup(<NeedsYouMarker variant={variant} />);
      expect(html).toContain('data-testid="needs-you-marker"');
      expect(html).toContain(`data-variant="${variant}"`);
      for (const cls of AMBER) expect(html).toContain(cls);
      expect(html).not.toContain("text-amber-700");
      expect(html).toMatch(/class="[^"]*size-3/);
    }
  });
});
