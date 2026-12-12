import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { slashCommands } from "@/lib/slash-commands";
import { SlashCommandMenu } from "./slash-command-menu";

/**
 * 07.26-18 (UI-SPEC § 3, § Accessibility): the Commands listbox in the mention box's frame. Static markup in node; the
 * key handling is the pure `slashMenuKey` (slash-commands.test.ts) and real presses are the W4 specs'.
 */

const noop = () => {};
const OWNER = { personalOwner: true };

function render(draft: string, active = 0) {
  return renderToStaticMarkup(
    <SlashCommandMenu
      id="slash-menu"
      matches={slashCommands(draft, OWNER)}
      active={active}
      onPick={noop}
      onHover={noop}
    />,
  );
}

/** The `<button …>` opening tags of the rows, in DOM order. */
const rowTags = (html: string) => html.match(/<button[^>]*data-testid="slash-option"[^>]*>/g) ?? [];

describe("SlashCommandMenu", () => {
  it("is a listbox named Commands with the heading and two rows, profile then import", () => {
    const html = render("/");
    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-label="Commands"');
    expect(html).toContain('data-testid="slash-menu"');
    expect(html).toContain('id="slash-menu"');
    expect(html).toContain(">Commands</p>");
    expect(html).toContain("absolute inset-x-0 bottom-full z-30 mb-2");
    const rows = rowTags(html);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('data-command="profile"');
    expect(rows[1]).toContain('data-command="import"');
    for (const row of rows) {
      expect(row).toContain('role="option"');
      expect(row).toContain("max-md:min-h-11");
    }
    expect(rows[0]).toContain('id="slash-menu-profile"');
    expect(rows[1]).toContain('id="slash-menu-import"');
  });

  it("marks only the active row selected, with bg-accent", () => {
    const rows = rowTags(render("/", 1));
    expect(rows[0]).toContain('aria-selected="false"');
    expect(rows[0]).not.toContain("bg-accent");
    expect(rows[1]).toContain('aria-selected="true"');
    expect(rows[1]).toContain("bg-accent text-accent-foreground");
  });

  it("shows the names, the muted aliases and the descriptions of UI-SPEC § 3", () => {
    const html = render("/");
    expect(html).toContain(">/profile</span>");
    expect(html).toContain(">/perfil</span>");
    expect(html).toContain(">Set up my profile</span>");
    expect(html).toContain(">/import</span>");
    expect(html).toContain(">/importar</span>");
    expect(html).toContain(">Import from another assistant</span>");
    expect(html).toContain("size-6");
    expect(html).toContain("rounded-md bg-muted");
  });

  it("names the row after the word being typed", () => {
    const html = render("/pe");
    expect(rowTags(html)).toHaveLength(1);
    expect(html.indexOf(">/perfil</span>")).toBeLessThan(html.indexOf(">/profile</span>"));
  });

  it("renders nothing without matches", () => {
    expect(render("/perfil now")).toBe("");
    expect(render("/x")).toBe("");
  });
});
