import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusChip } from "./bot-bits";

/**
 * The bot's status chip (07.23-33, AGS-08): its small label sits on its own 10 % tint, where the green fill measured
 * 2.7:1 in light mode (axe on the bot settings sheet), so Ready uses the text tone (`text-success-text`, about 5:1).
 */
describe("StatusChip", () => {
  it("Ready uses the green text tone, never the fill, for its label", () => {
    const html = renderToStaticMarkup(<StatusChip status="ready" />);
    expect(html).toContain('data-status="ready"');
    expect(html).toContain("text-success-text");
    expect(html).not.toMatch(/(?:^|\s|")text-success(?:\s|")/);
    expect(html).toContain("bg-success/10");
    expect(html).toContain(">Ready<");
  });
});
