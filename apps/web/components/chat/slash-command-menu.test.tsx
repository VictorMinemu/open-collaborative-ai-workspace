import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { type SlashContext, type SlashSkillOption, slashCommands } from "@/lib/slash-commands";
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

/**
 * 07.27-09 Task 2 (D-31, D-32; UI-SPEC § 11.2, § 11.4, § 5.2): with skills the listbox holds two groups under sticky
 * headings; `/compact` has its own tile and, while a turn runs, is a disabled row with its reason; an AI chat with Skills
 * off shows one hint row that is not an option.
 */
describe("SlashCommandMenu: Commands and Skills", () => {
  const SKILLS: SlashSkillOption[] = [
    {
      name: "supplier-emails",
      title: "Supplier emails",
      description: "How we write to suppliers.",
      scope: "personal",
      required: false,
      lastUsedAt: null,
    },
    {
      name: "brand-voice",
      title: "Brand voice",
      description: "How to write like our brand.",
      scope: "company",
      required: true,
      lastUsedAt: null,
    },
  ];
  const BOT: SlashContext = { personalOwner: true, botChat: true, turnRunning: true, skills: SKILLS };
  const renderCtx = (draft: string, ctx: SlashContext, extra: { skillsOffHint?: boolean } = {}) =>
    renderToStaticMarkup(
      <SlashCommandMenu
        id="slash-menu"
        matches={slashCommands(draft, ctx)}
        active={0}
        onPick={noop}
        onHover={noop}
        {...extra}
      />,
    );

  it("sticky group headings and a disabled row with its reason", () => {
    const html = renderCtx("/", BOT);
    expect(html).toContain('aria-label="Commands and skills"');
    expect(html).toContain("max-h-80 overflow-y-auto");
    const headings = html.match(/<p[^>]*role="presentation"[^>]*>(Commands|Skills)<\/p>/g) ?? [];
    expect(headings).toHaveLength(2);
    for (const h of headings) expect(h).toContain("sticky top-0");
    expect(html.indexOf(">Commands</p>")).toBeLessThan(html.indexOf(">Skills</p>"));

    const rows = rowTags(html);
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row).toContain("max-md:min-h-11");
    const ids = rows.map((r) => /\sid="([^"]*)"/.exec(r)?.[1]);
    expect(new Set(ids).size).toBe(rows.length);
    expect(ids).toEqual([
      "slash-menu-profile",
      "slash-menu-import",
      "slash-menu-compact",
      "slash-menu-skill-brand-voice",
      "slash-menu-skill-supplier-emails",
    ]);

    const compact = rows[2] ?? "";
    expect(compact).toContain('data-command="compact"');
    expect(compact).toContain('aria-disabled="true"');
    expect(compact).toContain("data-disabled");
    expect(html).toContain("Wait for the current answer to finish.");

    const brand = rows[3] ?? "";
    expect(brand).toContain('data-command="skill"');
    expect(brand).toContain('data-skill="brand-voice"');
    const brandRow = /<button[^>]*data-skill="brand-voice"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? "";
    expect(brandRow).toContain(">/brand-voice</span>");
    expect(brandRow).toContain(">How to write like our brand.</span>");
    expect(brandRow).toContain(">Company</span>");
    expect(brandRow).toContain('<span class="sr-only">required</span>');
    expect(brandRow).toContain("lucide-lock");
    expect(brandRow).toContain("lucide-puzzle");
    const supplierRow =
      /<button[^>]*data-skill="supplier-emails"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? "";
    expect(supplierRow).toContain(">Personal</span>");
    expect(supplierRow).not.toContain("lucide-lock");

    // Each option names its group for assistive technology.
    const described = /aria-describedby="([^"]*)"/.exec(brand)?.[1] ?? "";
    expect(described).not.toBe("");
    expect(html).toContain(`id="${described}"`);
    expect(html).toMatch(new RegExp(`id="${described}"[^>]*>Skill, company, required<`));
  });

  it("the compact row has the FoldVertical tile and no alias; enabled it carries no disabled marks", () => {
    const html = renderCtx("/co", { personalOwner: false, botChat: true });
    expect(html).toContain('aria-label="Commands"');
    const [row] = rowTags(html);
    expect(row).toContain('data-command="compact"');
    expect(row).not.toContain("aria-disabled");
    expect(row).not.toContain("data-disabled");
    expect(html).toContain("lucide-fold-vertical");
    expect(html).toContain(">/compact</span>");
    expect(html).toContain(">Free up context in this chat</span>");
    expect(html).not.toContain("Wait for the current answer to finish.");
  });

  it("commands only keep the 07.26 name and row markup", () => {
    const html = renderCtx("/", { personalOwner: true });
    expect(html).toContain('aria-label="Commands"');
    expect(html).not.toContain("Skills");
    for (const row of rowTags(html)) expect(row).not.toContain("aria-describedby");
    expect(html).toContain('<span class="shrink-0 font-semibold text-[13px]">/profile</span>');
    expect(html).toContain('<span class="shrink-0 text-muted-foreground text-xs">/perfil</span>');
  });

  it("an AI chat with Skills off shows the hint row, which is not an option", () => {
    const html = renderCtx(
      "/",
      { personalOwner: false, aiChat: true, skillsOn: false, skills: SKILLS },
      {
        skillsOffHint: true,
      },
    );
    expect(html).toContain('role="listbox"');
    expect(rowTags(html)).toHaveLength(0);
    const hint = html.match(/<[a-z]+[^>]*data-testid="slash-skills-off"[^>]*>[^<]*</g) ?? [];
    expect(hint).toHaveLength(1);
    expect(hint[0]).toContain("Turn on Skills in Tools to use them here.");
    expect(hint[0]).not.toContain('role="option"');
    expect(renderCtx("/", { personalOwner: false, aiChat: true, skillsOn: false, skills: SKILLS })).toBe("");
  });
});
