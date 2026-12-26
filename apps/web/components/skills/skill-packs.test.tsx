import {
  SkillDetailView,
  type SkillDetailView as SkillDetailViewType,
  type SkillPackDetailResponse,
  type SkillPackView,
  type SkillRowView,
} from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PACK_PAGE_COPY, PackPage, type PackPageProps } from "./pack-page";
import { RequireDialog } from "./require-dialog";
import { SkillHeader } from "./skill-header";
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

vi.mock("@/components/ai-chat/ai-chat-header", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    AiChatMenu: (p: { trigger?: ReactElement; children: ReactNode }) =>
      createElement(Fragment, null, p.trigger, p.children),
    AiChatMenuItem: (p: { testId?: string; children: ReactNode }) =>
      createElement("button", { "data-testid": p.testId }, p.children),
    AiChatMenuSeparator: () => createElement("hr"),
  };
});
vi.mock("@/components/ui/popover", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    Popover: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
    PopoverTrigger: ({ render }: { render?: ReactElement }) => render ?? null,
    PopoverContent: () => null,
  };
});
vi.mock("@/components/ui/tooltip", async () => {
  const { createElement, Fragment } = await import("react");
  return { Tooltip: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children) };
});
vi.mock("@/components/ui/select", async () => {
  const { createElement } = await import("react");
  return {
    Select: (p: { children: ReactNode }) => createElement("div", null, p.children),
    SelectTrigger: (p: Record<string, unknown>) =>
      createElement("button", { "data-testid": p["data-testid"], "aria-label": p["aria-label"] }),
    SelectContent: ({ children }: { children: ReactNode }) => createElement("div", null, children),
    SelectItem: ({ children }: { children: ReactNode }) => createElement("div", null, children),
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: Parameters<typeof actual.Dialog>[0]) =>
      props.open ? createElement(actual.Dialog, props) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement("div", { role: "dialog", "data-testid": p["data-testid"] }, children),
  };
});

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

// ---------------------------------------------------------------- Task 2: the pack page, Require for…, Part of

const S3 = "5b0c9c56-2f6e-4a8e-9d1b-1f2e3d4c5b63";
const WIN = "5b0c9c56-2f6e-4a8e-9d1b-1f2e3d4c5b69";
const UNIT = "5b0c9c56-2f6e-4a8e-9d1b-1f2e3d4c5b70";

function detail(over: Partial<SkillPackDetailResponse> = {}): SkillPackDetailResponse {
  return {
    pack: pack({ skillCount: 3, installedCount: 1 }),
    skills: [
      catalogRow(),
      catalogRow({
        id: S2,
        name: "email-writing",
        title: "Email writing",
        viewer: { state: "installed", channel: "stable", maintainer: false, canInstall: true },
      }),
      catalogRow({
        id: S3,
        name: "weekly-planning",
        title: "Weekly planning",
        viewer: {
          state: "hidden",
          channel: "stable",
          maintainer: false,
          canInstall: true,
          hiddenBy: { skillId: WIN, title: "Our weekly plan", reason: "replaced_by_own" },
        },
      }),
    ],
    requireTargets: { org: false, units: [] },
    ...over,
  };
}

const pageHtml = (over: Partial<PackPageProps> = {}) =>
  renderToStaticMarkup(
    <PackPage
      state="ready"
      detail={detail()}
      viewerId=""
      rowActions={actions}
      onInstall={vi.fn()}
      onUninstall={vi.fn()}
      onRequire={vi.fn()}
      onRetry={vi.fn()}
      {...over}
    />,
  );

/** Visible words, tags removed and React's entities decoded. */
const words = (out: string) =>
  out
    .replace(/<[^>]+>/g, " ")
    .replace(/« /g, "«")
    .replace(/ »/g, "»")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replace(/\s+/g, " ")
    .trim();

describe("the pack page /skills/packs/<id> (D-19, D-22)", () => {
  it("shows the header with who it is for, Install pack, Uninstall pack and the skills as standard rows", () => {
    const out = pageHtml();
    expect(out).toContain('data-testid="pack-page"');
    expect(words(out)).toContain("Everyday work");
    expect(words(out)).toContain("Meetings, email, summaries and weekly planning for anyone.");
    expect(words(out)).toContain("For: everyone, manager");
    expect(out).toContain('data-testid="pack-page-install"');
    expect(out).toContain('data-testid="pack-page-uninstall"');
    expect(out.match(/data-testid="skill-row"/g)).toHaveLength(3);
    expect(out).toContain('href="/skills?tab=explore"');
  });

  it("a replaced row reads ‘Replaced by your company's skill’, or ‘your skill’ for a personal winner", () => {
    const company = pageHtml({ winnerScope: () => "company" });
    expect(words(company)).toContain("Replaced by your company's skill «Our weekly plan»");
    expect(company).toContain(`href="/skills/${WIN}"`);
    expect(words(company)).not.toContain("Hidden by");
    const mine = pageHtml({ winnerScope: () => "personal" });
    expect(words(mine)).toContain("Replaced by your skill «Our weekly plan»");
  });

  it("Require for… shows only when the server answered a target", () => {
    expect(pageHtml()).not.toContain('data-testid="pack-page-require"');
    expect(pageHtml({ detail: detail({ requireTargets: { org: true, units: [] } }) })).toContain(
      'data-testid="pack-page-require"',
    );
    const lead = detail({
      requireTargets: { org: false, units: [{ id: UNIT, name: "Sales", kind: "team", readable: true }] },
    });
    expect(pageHtml({ detail: lead })).toContain('data-testid="pack-page-require"');
  });

  it("all installed: no Install pack; nothing own-installed: no Uninstall pack", () => {
    const full = detail({ pack: pack({ skillCount: 3, installedCount: 3 }) });
    const fullOut = pageHtml({ detail: full });
    expect(installButton(fullOut.replace("pack-page-install", "pack-install"))).toMatch(/\sdisabled=""/);
    expect(words(fullOut)).toContain(PACK_PAGE_COPY.allInstalled);
    const none = detail({ skills: [catalogRow()], pack: pack({ skillCount: 1, installedCount: 0 }) });
    expect(pageHtml({ detail: none })).not.toContain('data-testid="pack-page-uninstall"');
  });

  it("below 640 Install pack sits in a sticky bottom bar; rows stay one column", () => {
    const out = pageHtml();
    expect(out).toMatch(/data-testid="pack-page-sticky"[^>]*class="[^"]*sticky[^"]*bottom-0[^"]*sm:hidden/);
    expect(out).toContain('data-testid="pack-page-install-mobile"');
  });

  it("an unknown pack is the unavailable state, not an error page", () => {
    const out = pageHtml({ state: "unavailable", detail: undefined });
    expect(out).toContain('data-testid="pack-unavailable"');
    expect(words(out)).toContain("This pack is not available.");
    expect(out).not.toContain('data-testid="pack-page"');
  });
});

describe("Require for… in pack mode (D-19)", () => {
  const dialog = (over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(
      <RequireDialog
        open
        title="Everyday work"
        mode="create"
        pack={{ skillCount: 6 }}
        targets={{ company: true, units: [] }}
        stableVersion={{ seq: 1, version: "1.0.0" }}
        impact={{ state: "ready", count: 0, unitName: null }}
        flagged={false}
        onTarget={vi.fn()}
        onConfirm={vi.fn()}
        onOpenChange={vi.fn()}
        {...over}
      />,
    );

  it("names the pack and its skill count, offers no version, and confirms with Require pack", () => {
    const out = words(dialog());
    expect(out).toContain("Require “Everyday work” for…");
    expect(out).toContain("Its 6 skills are installed for everyone in the company. They can't remove them.");
    expect(out).not.toContain("Follow stable");
    expect(out).toContain("Require pack");
  });

  it("skill_mandatory_cap shows the existing cap sentence", () => {
    const out = words(dialog({ refusal: { code: "skill_mandatory_cap", unitName: null } }));
    expect(out).toContain("Some people already have 15 required skills. Stop requiring another skill first.");
  });
});

describe("Part of on a catalog skill's page (D-20)", () => {
  const base = (over: Partial<SkillDetailViewType> = {}) =>
    SkillDetailView.parse({
      id: S1,
      name: "meeting-notes",
      title: "Meeting notes",
      description: "Turns a meeting into notes.",
      scope: { kind: "ocw" },
      owner: null,
      catalog: {
        packs: [
          { id: "everyday-work", title: "Everyday work" },
          { id: "executive-assistant-office", title: "Executive assistant & office" },
        ],
      },
      viewer: { state: "none", channel: "stable", maintainer: false, canInstall: true },
      stable: { seq: 1, version: "1.0.0" },
      candidate: null,
      running: null,
      shown: { seq: 1, version: "1.0.0" },
      body: "# Meeting notes",
      facts: { allowedTools: [], otherKeys: {}, fileCount: 1, scriptCount: 0 },
      outsideContent: false,
      archived: false,
      updatedAt: "2026-12-20T10:00:00.000Z",
      tabs: ["overview", "files", "versions", "usage"],
      acts: { share: false, publish: false, enforce: false, archive: false, delete: false },
      ...over,
    });
  const header = (d: SkillDetailViewType) =>
    renderToStaticMarkup(
      <SkillHeader
        detail={d}
        viewerId=""
        stateControl={{
          state: "none",
          title: d.title,
          channel: "stable",
          version: "1.0.0",
          candidateVersion: null,
          pinned: null,
          requiredBy: null,
          ruleVersion: null,
          isPersonal: false,
          capReached: false,
          busy: false,
          onInstall: vi.fn(),
          onChannel: vi.fn(),
          onPin: vi.fn(),
          onUnpin: vi.fn(),
          onUninstall: vi.fn(),
        }}
        menu={{ onExport: vi.fn(), onCopyLink: vi.fn() }}
        now={Date.parse("2026-12-25T10:00:00.000Z")}
      />,
    );

  it("lists the packs with links to their pages", () => {
    const out = header(base());
    expect(out).toContain('data-testid="skill-part-of"');
    const flat = out
      .replace(/<[^>]+>/g, "")
      .replaceAll("&amp;", "&")
      .replaceAll("<!-- -->", "");
    expect(flat).toContain("Part of: Everyday work, Executive assistant & office");
    expect(out).toContain('href="/skills/packs/everyday-work"');
    expect(out).toContain('href="/skills/packs/executive-assistant-office"');
  });

  it("a non-catalog skill shows nothing new", () => {
    const out = header(
      base({ scope: { kind: "company" }, catalog: undefined, owner: { id: WIN, name: "Ana" } }),
    );
    expect(out).not.toContain("skill-part-of");
    expect(out).not.toContain("Part of");
  });
});
