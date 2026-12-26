import type { SkillPackView, SkillRowView } from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SkillList } from "./skill-list";
import { PACKS_COPY, PackCard, PackGrid, packStateWords } from "./skill-packs";
import type { SkillRowActions } from "./skill-row";

/**
 * 07.45-15 (D-18, D-19, D-20, D-21, D-22): the Explore Packs group, the pack page and the Part of line, rendered to
 * static markup in node from props (the containers own the queries). Widths, the sticky bar and real focus are the
 * e2e's (`e2e/tests/skill-packs.spec.ts`).
 */

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children}
    </a>
  ),
}));

const S1 = "5b0c9c56-2f6e-4a8e-9d1b-1f2e3d4c5b61";
const S2 = "5b0c9c56-2f6e-4a8e-9d1b-1f2e3d4c5b62";

function pack(over: Partial<SkillPackView> = {}): SkillPackView {
  return {
    id: "everyday-work",
    title: "Everyday work",
    description: "Meetings, email, summaries and weekly planning for anyone.",
    roles: ["everyone", "manager"],
    skillCount: 6,
    installedCount: 0,
    ...over,
  };
}

function catalogRow(over: Partial<SkillRowView> = {}): SkillRowView {
  return {
    id: S1,
    name: "meeting-notes",
    title: "Meeting notes",
    description: "Turns a meeting into notes with decisions and owners.",
    scope: { kind: "ocw" },
    owner: null,
    viewer: { state: "none", channel: "stable", maintainer: false, canInstall: true },
    stable: { seq: 1, version: "1.0.0", outsideContent: false, warnings: 0 },
    archived: false,
    ...over,
  } as SkillRowView;
}

const actions: SkillRowActions = {
  onInstall: vi.fn(),
  onChannel: vi.fn(),
  onPin: vi.fn(),
  onUnpin: vi.fn(),
  onUninstall: vi.fn(),
};

/** The opening tag of the card's Install pack button. */
const installButton = (out: string) => /<button[^>]*data-testid="pack-install"[^>]*>/.exec(out)?.[0] ?? "";

const html = (node: ReactElement) => renderToStaticMarkup(node);

describe("Explore › Packs: the grid of pack cards (D-18, D-22)", () => {
  it("a card names the pack, its description, its skill count, and Install pack with the title in its name", () => {
    const out = html(<PackCard pack={pack()} onInstall={vi.fn()} />);
    expect(out).toContain('data-testid="pack-card"');
    expect(out).toContain('data-pack-id="everyday-work"');
    expect(out).toContain('href="/skills/packs/everyday-work"');
    expect(out).toContain("Everyday work");
    expect(out).toContain("Meetings, email, summaries and weekly planning for anyone.");
    expect(out).toContain("6 skills");
    expect(out).toMatch(/aria-label="Install pack Everyday work"/);
    expect(installButton(out)).not.toMatch(/\sdisabled=""/);
  });

  it("says Installed (and disables Install pack) when every skill is in use, else ‘3 of 6 installed’", () => {
    expect(packStateWords(pack({ installedCount: 6 }))).toBe("Installed");
    expect(packStateWords(pack({ installedCount: 3 }))).toBe("3 of 6 installed");
    expect(packStateWords(pack({ installedCount: 0 }))).toBeNull();
    const full = html(<PackCard pack={pack({ installedCount: 6 })} onInstall={vi.fn()} />);
    expect(full).toContain("Installed");
    expect(installButton(full)).toMatch(/\sdisabled=""/);
    const part = html(<PackCard pack={pack({ installedCount: 3 })} onInstall={vi.fn()} />);
    expect(part).toContain("3 of 6 installed");
  });

  it("the grid is one column on a phone and more at wider widths, under its ‘Packs · N’ heading", () => {
    const out = html(
      <PackGrid
        packs={[pack(), pack({ id: "sales", title: "Sales" })]}
        skills={[]}
        query=""
        viewerId=""
        rowActions={actions}
        onInstall={vi.fn()}
      />,
    );
    expect(out).toContain('data-group="packs"');
    expect(out).toContain(PACKS_COPY.group(2));
    expect(out).toMatch(/class="[^"]*grid-cols-1[^"]*md:grid-cols-2[^"]*lg:grid-cols-3/);
    expect(out.match(/data-testid="pack-card"/g)).toHaveLength(2);
  });

  it("with a search, it also lists the matching catalog skills as standard rows; with nothing it renders nothing", () => {
    const out = html(
      <PackGrid
        packs={[pack()]}
        skills={[catalogRow()]}
        query="meeting"
        viewerId=""
        rowActions={actions}
        onInstall={vi.fn()}
      />,
    );
    expect(out).toContain('data-group="catalog"');
    expect(out).toContain('data-testid="skill-row"');
    expect(out).toContain('data-scope="ocw"');
    const none = html(
      <PackGrid packs={[]} skills={[]} query="zzz" viewerId="" rowActions={actions} onInstall={vi.fn()} />,
    );
    expect(none).toBe("");
  });

  it("the pending pack's button says Installing… and is disabled", () => {
    const out = html(<PackCard pack={pack()} onInstall={vi.fn()} busy />);
    expect(installButton(out)).toMatch(/\sdisabled=""/);
    expect(out).toContain("Installing…");
  });
});

describe("SkillList keeps its groups and puts the Packs group first, after the search (D-18)", () => {
  const base = {
    query: "",
    onQueryChange: vi.fn(),
    onExport: vi.fn(),
    state: "ready" as const,
    onRetry: vi.fn(),
    empty: <p>empty</p>,
    viewerId: "",
    rowActions: actions,
  };

  it("renders the lead before the existing groups", () => {
    const out = html(
      <SkillList
        {...base}
        groups={[
          {
            id: "available",
            title: "Available to you",
            rows: [catalogRow({ id: S2, scope: { kind: "company" } as never })],
          },
        ]}
        lead={{ node: <section data-group="packs">P</section>, skills: 0, packs: 1 }}
      />,
    );
    const packsAt = out.indexOf('data-group="packs"');
    const availableAt = out.indexOf('data-group="available"');
    const searchAt = out.indexOf('data-testid="skills-search"');
    expect(packsAt).toBeGreaterThan(searchAt);
    expect(availableAt).toBeGreaterThan(packsAt);
  });

  it("the count reads packs and skills the lead matched; no match keeps the existing sentence", () => {
    const withLead = html(
      <SkillList
        {...base}
        query="meeting"
        groups={[]}
        lead={{ node: <section>P</section>, skills: 1, packs: 2 }}
      />,
    );
    expect(withLead).toContain("1 skill · 2 packs");
    const none = html(
      <SkillList {...base} query="zzz" groups={[]} lead={{ node: null, skills: 0, packs: 0 }} />,
    );
    expect(none).toContain("No skills match “zzz”.");
  });
});
