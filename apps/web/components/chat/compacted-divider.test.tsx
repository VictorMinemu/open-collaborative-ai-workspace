import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompactedDivider } from "./compacted-divider";

/**
 * 07.27-09 Task 1 (D-32; UI-SPEC § 11.4, U-23): when a conversation's context is compacted, every reader sees one system
 * line in the timeline with the day divider's look. Static markup in node.
 */

const AT = "2026-12-12T15:04:00.000Z";
/** The message timestamps' format (message-list.tsx `formatTime`). */
const time = (iso: string) =>
  new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(new Date(iso));

describe("CompactedDivider", () => {
  it("renders 'Context compacted' as a separator with the day-divider look", () => {
    const html = renderToStaticMarkup(<CompactedDivider at={AT} now={Date.parse(AT) + 60_000} />);
    expect(html).toMatch(/^<div[^>]*role="separator"/);
    expect(html).toContain('data-testid="compacted-divider"');
    expect(html).toContain(`aria-label="Context compacted at ${time(AT)}"`);
    expect(html).toContain(`>Context compacted · ${time(AT)}</span>`);
    // The DayDivider pill and rules (message-list.tsx).
    expect(html).toContain(
      'class="mx-3 rounded-full border bg-background px-3 py-0.5 font-medium text-[11.5px] text-muted-foreground"',
    );
    expect(html).toContain("relative my-3 flex items-center px-4 sm:px-5");
    expect(html.match(/h-px flex-1 bg-border/g)).toHaveLength(2);
  });

  it("names the day too when the compaction was on another day", () => {
    const html = renderToStaticMarkup(<CompactedDivider at={AT} now={Date.parse(AT) + 3 * 86_400_000} />);
    const day = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(new Date(AT));
    expect(html).toContain(`>Context compacted · ${day}, ${time(AT)}</span>`);
  });
});
