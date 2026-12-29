import { SkillRowView, type SkillRowViewer } from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ExportDialog, exportableRows } from "./export-dialog";
import { orderInUse, SKILL_GROUP_PAGE, SkillList, type SkillListGroupProps } from "./skill-list";
import { SkillRow, type SkillRowActions, skillRowLabel } from "./skill-row";
import { SkillsEmpty } from "./skills-empty";
import { SKILLS_COPY, SkillsPage } from "./skills-page";
import { SKILLS_TABS } from "./skills-tabs";

/**
 * 07.27-21 Task 1 (D-15, D-17, D-62; UI-SPEC § 1.2–§ 1.5, § 8.6; S1, S2, N2, U-2, U-4, CD-8): the Skills section's
 * presentational components, rendered to static markup in node from props (plan 33 owns the queries). Menus and
 * dialogs render their content in place (their portals render nothing on a server), and menu rows are recorded with
 * their props so a test runs what choosing one runs. Real focus, the dropdown and widths are the e2e's.
 */

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown> & { testId: string; onSelect: () => void }>,
}));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

vi.mock("@/components/ai-chat/ai-chat-header", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    AiChatMenu: (p: Record<string, unknown> & { trigger?: ReactElement; children: ReactNode }) =>
      createElement(
        Fragment,
        null,
        p.trigger,
        createElement("div", { "data-menu": String(p.testId) }, p.children),
      ),
    AiChatMenuItem: (
      p: Record<string, unknown> & { testId: string; onSelect: () => void; children: ReactNode },
    ) => {
      h.rows.push(p);
      return createElement("button", { "data-testid": p.testId }, p.children);
    },
    AiChatMenuSeparator: () => createElement("hr"),
  };
});
vi.mock("@/components/ui/popover", async () => {
  const { cloneElement, createElement, Fragment } = await import("react");
  return {
    Popover: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
    PopoverTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      render
        ? cloneElement(render, {}, children ?? (render.props as { children?: ReactNode }).children)
        : children,
    PopoverContent: ({ children }: { children: ReactNode }) =>
      createElement("div", { "data-popover": "" }, children),
  };
});
vi.mock("@/components/ui/tooltip", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    Tooltip: ({ children }: { children: ReactNode }) => createElement(Fragment, null, children),
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
      open ? createElement("div", { "data-dialog": "" }, children) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement(
        "div",
        { role: "dialog", "data-testid": p["data-testid"], className: p.className },
        children,
      ),
    DialogTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
    DialogDescription: ({ children }: { children: ReactNode }) => createElement("p", null, children),
  };
});

beforeEach(() => {
  h.rows = [];
});

const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;
const VIEWER = id(1);
const LUIS = { id: id(2), name: "Luis Pérez" };
const ME = { id: VIEWER, name: "Ana García" };

type RowOver = Omit<Partial<SkillRowView>, "viewer"> & { viewer?: Partial<SkillRowViewer> };

/** A row the contract accepts (parsed, so a fixture never drifts from plan 01's schema). */
function row(n: number, over: RowOver = {}): SkillRowView {
  const { viewer, ...rest } = over;
  return SkillRowView.parse({
    id: id(100 + n),
    name: `skill-${n}`,
    title: `Skill ${n}`,
    description: `What skill ${n} does.`,
    scope: { kind: "personal" },
    owner: ME,
    viewer: { state: "installed", channel: "stable", maintainer: true, canInstall: true, ...viewer },
    stable: { seq: 1, version: "1.0.0", outsideContent: false, warnings: 0 },
    archived: false,
    ...rest,
  });
}

const BUILTIN = SkillRowView.parse({
  id: null,
  name: "about-ocw",
  title: "About Tandem",
  description: "How Tandem works.",
  scope: { kind: "builtin" },
  owner: null,
  viewer: { state: "builtin", channel: "stable", maintainer: false, canInstall: false },
  stable: null,
  archived: false,
});

const noop = () => {};
const ACTIONS: SkillRowActions = {
  onInstall: noop,
  onChannel: noop,
  onPin: noop,
  onUnpin: noop,
  onUninstall: noop,
};

function list(over: Partial<Parameters<typeof SkillList>[0]> = {}) {
  return renderToStaticMarkup(
    <SkillList
      groups={[]}
      query=""
      onQueryChange={noop}
      onExport={noop}
      state="ready"
      onRetry={noop}
      empty={<p>nothing</p>}
      viewerId={VIEWER}
      rowActions={ACTIONS}
      {...over}
    />,
  );
}

const rowHtml = (r: SkillRowView, actions: SkillRowActions = ACTIONS) =>
  renderToStaticMarkup(
    <ul>
      <SkillRow row={r} viewerId={VIEWER} actions={actions} />
    </ul>,
  );

const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("SkillsPage and SkillList: the frame", () => {
  it("five tabs with search always shown", () => {
    const page = (over: Partial<Parameters<typeof SkillsPage>[0]> = {}) =>
      renderToStaticMarkup(
        <SkillsPage
          tab="mine"
          onTabChange={noop}
          offers={0}
          canCreate
          importHref="/skills/import"
          onNew={noop}
          {...over}
        >
          {list()}
        </SkillsPage>,
      );
    const html = page();
    expect(html).toContain('data-testid="skills-page"');
    expect(html).toContain('data-testid="skills-tabs"');
    expect(html).toContain('aria-label="Skills"');
    expect(SKILLS_TABS).toEqual(["mine", "shared", "team", "company", "explore"]);
    const order = SKILLS_TABS.map((t) => html.indexOf(`data-testid="skills-tab-${t}"`));
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    for (const word of ["My skills", "Shared with me", "Team", "Company", "Explore"])
      expect(html).toContain(word);
    expect(html).toContain(SKILLS_COPY.title);
    expect(html).toContain("Ways of working your agents, Work Zone and AI chats can follow");
    expect(html).toContain('data-testid="skills-import"');
    expect(html).toContain('href="/skills/import"');
    expect(html).toContain('data-testid="skills-new"');

    // Search with zero rows and with one row.
    expect(list()).toContain('data-testid="skills-search"');
    const one = list({ groups: [{ id: "yours", title: "Yours", rows: [row(1)] }] });
    expect(one).toContain('data-testid="skills-search"');
    expect(one).toContain('type="search"');
    expect(one).toContain('aria-label="Search skills"');
    expect(one).toMatch(/data-testid="skills-search"[^>]*max-md:h-11 max-md:text-base/);

    // The offers count on the Shared trigger.
    const offers = page({ offers: 2 });
    expect(offers).toMatch(/data-testid="skills-tab-shared"[^>]*aria-label="Shared with me, 2 offers"/);
    expect(page({ offers: 1 })).toContain('aria-label="Shared with me, 1 offer"');
    expect(page()).not.toContain("offers");

    // No skill.create: neither action.
    const reader = page({ canCreate: false });
    expect(reader).not.toContain('data-testid="skills-import"');
    expect(reader).not.toContain('data-testid="skills-new"');
  });

  it("the ⋯ menu holds Export skills…", () => {
    const onExport = vi.fn();
    const html = list({ onExport });
    expect(html).toMatch(
      /data-testid="skills-more"[^>]*aria-label="More"|aria-label="More"[^>]*data-testid="skills-more"/,
    );
    const item = h.rows.find((r) => r.testId === "skills-more-export");
    expect(item?.children).toBe("Export skills…");
    item?.onSelect();
    expect(onExport).toHaveBeenCalledOnce();
  });

  it("phones: header actions are 44 px icon buttons with their names", () => {
    const html = renderToStaticMarkup(
      <SkillsPage tab="mine" onTabChange={noop} offers={0} canCreate importHref="/skills/import" onNew={noop}>
        {null}
      </SkillsPage>,
    );
    expect(html).toMatch(/data-testid="skills-import"[^>]*max-sm:size-11/);
    expect(html).toMatch(/data-testid="skills-new"[^>]*max-sm:size-11/);
    expect(html).toContain('aria-label="Import"');
    expect(html).toContain('aria-label="New skill"');
    expect(html).toContain('<span class="max-sm:sr-only">New skill</span>');
  });
});

describe("SkillList: groups, order and paging", () => {
  it("My skills has Yours and In use", () => {
    const required = row(3, {
      scope: { kind: "company" },
      owner: { id: id(5), name: "Marta Gil" },
      viewer: { state: "required", requiredBy: { kind: "org" }, maintainer: false },
    });
    const installed = row(4, {
      scope: { kind: "team", unitName: "Sales" },
      owner: LUIS,
      viewer: { maintainer: false },
    });
    // The server lists In use by recency; the list keeps that order inside required-first and built-in-last.
    const inUse = [BUILTIN, installed, required];
    expect(orderInUse(inUse).map((r) => r.name)).toEqual(["skill-3", "skill-4", "about-ocw"]);

    const html = list({
      groups: [
        { id: "yours", title: "Yours", rows: [row(1), row(2)] },
        { id: "in_use", title: "In use", rows: inUse },
      ],
    });
    expect(html).toContain("Yours · 2");
    expect(html).toContain("In use · 3");
    expect(html).toMatch(/<section[^>]*aria-labelledby="([^"]+)"[\s\S]*?<h2[^>]*id="\1"[^>]*uppercase/);
    expect(html).toMatch(/<ul[^>]*aria-labelledby=/);
    const inUseHtml = html.slice(html.indexOf("In use · 3"));
    const ids = [...inUseHtml.matchAll(/data-testid="skill-row" data-skill-id="([^"]*)"/g)].map((m) => m[1]);
    expect(ids).toEqual([id(103), id(104), ""]);
    expect(inUseHtml).toContain("Always on");
  });

  it("Show more after 50 rows", () => {
    expect(SKILL_GROUP_PAGE).toBe(50);
    const many = Array.from({ length: 51 }, (_, i) => row(i + 1));
    const html = list({ groups: [{ id: "yours", title: "Yours", rows: many }] });
    expect(count(html, 'data-testid="skill-row"')).toBe(50);
    expect(html).toContain('data-testid="skills-show-more"');
    expect(html).toContain("Show more");
    const fifty = list({ groups: [{ id: "yours", title: "Yours", rows: many.slice(0, 50) }] });
    expect(count(fifty, 'data-testid="skill-row"')).toBe(50);
    expect(fifty).not.toContain('data-testid="skills-show-more"');
    // A server-paged group (Explore, CD-8) asks for more through its callback.
    const paged = list({
      groups: [{ id: "available", title: "Available to you", rows: many.slice(0, 50), onMore: noop }],
    });
    expect(paged).toContain('data-testid="skills-show-more"');
  });

  it("search filters by title, name and description and says how many", () => {
    const groups: SkillListGroupProps[] = [
      {
        id: "yours",
        title: "Yours",
        rows: [row(1, { title: "Informe semanal" }), row(2, { title: "Brand voice" })],
      },
    ];
    const html = list({ groups, query: "informe" });
    expect(count(html, 'data-testid="skill-row"')).toBe(1);
    expect(html).toMatch(/role="status"[^>]*>1 skill</);
    const none = list({ groups, query: "x" });
    expect(none).toContain("No skills match “x”.");
    expect(none).not.toContain('data-testid="skill-row"');
    expect(none).not.toContain("Yours · ");
  });
});

describe("SkillRow (S1, N2, S2)", () => {
  it("a row shows ScopeChip, owner, badges only when there is something, and the state control", () => {
    const mine = rowHtml(row(1, { title: "Supplier emails" }));
    expect(mine).toContain('data-testid="skill-row"');
    expect(mine).toContain(`data-skill-id="${id(101)}"`);
    expect(mine).toContain('data-scope="personal"');
    expect(mine).toContain('data-state="installed"');
    expect(mine).toContain("Personal");
    expect(mine).toContain("by you");
    expect(mine).toContain('data-testid="skill-installed"');
    // No badge but the scope chip: nothing flagged, no warnings (N2).
    expect(count(mine, 'data-slot="badge"')).toBe(1);
    expect(mine).not.toContain("Outside content");
    expect(mine).toContain(`href="/skills/${id(101)}"`);

    const team = rowHtml(
      row(2, {
        scope: { kind: "team", unitName: "Sales" },
        owner: LUIS,
        viewer: { state: "required", requiredBy: { kind: "unit", unitName: "Sales" }, maintainer: false },
      }),
    );
    expect(team).toContain("Team · Sales");
    expect(team).toContain("by Luis Pérez");
    expect(team).toContain('data-testid="skill-required"');
    expect(team).toContain("Required by Sales.");

    const flagged = rowHtml(
      row(3, { stable: { seq: 2, version: "1.1.0", outsideContent: true, warnings: 2 } }),
    );
    expect(flagged).toContain("Outside content");
    expect(flagged).toContain("2 warnings");
    // Warnings show to maintainers only.
    const reader = rowHtml(
      row(4, {
        owner: LUIS,
        stable: { seq: 2, version: "1.1.0", outsideContent: false, warnings: 2 },
        viewer: { maintainer: false },
      }),
    );
    expect(reader).not.toContain("warnings");
    expect(reader).toContain("Shared by Luis Pérez");

    const hidden = rowHtml(
      row(5, {
        title: "Report writer",
        viewer: {
          state: "hidden",
          hiddenBy: { skillId: id(9), title: "Report writer", reason: "required_company" },
        },
      }),
    );
    expect(hidden).toContain('data-state="hidden"');
    expect(hidden).toContain('data-testid="skill-hidden-by"');
    expect(hidden).toMatch(/Hidden by «<a[^>]*>Report writer<\/a>» \(required by the company\)/);
    expect(hidden).toContain(`href="/skills/${id(9)}"`);
    expect(hidden).toContain("Hidden");

    // D-20: a unit's rule names the unit the row view carries.
    const byUnit = rowHtml(
      row(10, {
        title: "Report writer",
        viewer: {
          state: "hidden",
          hiddenBy: { skillId: id(9), title: "Report writer", reason: "required_unit", unitName: "Sales" },
        },
      }),
    );
    expect(byUnit).toMatch(/Hidden by «<a[^>]*>Report writer<\/a>» \(required by Sales\)/);

    const shared = rowHtml(row(6, { viewer: { maintainer: true }, sharedCount: 4 }));
    expect(shared).toContain("by you · Shared with 4");

    expect(
      skillRowLabel(
        row(7, {
          title: "Supplier emails",
          stable: { seq: 1, version: "1.0.0", outsideContent: true, warnings: 0 },
        }),
        VIEWER,
      ),
    ).toBe("Supplier emails, personal, by you, installed, outside content");
    expect(
      skillRowLabel(
        row(8, {
          title: "Pipeline review",
          scope: { kind: "team", unitName: "Sales" },
          owner: LUIS,
          viewer: { state: "required", requiredBy: { kind: "org" } },
          archived: true,
        }),
        VIEWER,
      ),
    ).toBe("Pipeline review, team Sales, by Luis Pérez, required by the company, archived");
    expect(skillRowLabel(BUILTIN, VIEWER)).toBe("About Tandem, built in");
    expect(rowHtml(BUILTIN)).toContain('href="/skills/builtin/about-ocw"');
  });

  it("offers and rejected shares (§ 4.4, U-35)", () => {
    const onOfferInstall = vi.fn();
    const onOfferReject = vi.fn();
    const offered = rowHtml(
      row(1, {
        owner: LUIS,
        viewer: { state: "none", maintainer: false },
        offer: { by: LUIS, at: new Date(Date.now() - 2 * 3600_000).toISOString(), state: "offered" },
      }),
      { ...ACTIONS, onOfferInstall, onOfferReject },
    );
    expect(offered).toContain('data-testid="skill-offer-install"');
    expect(offered).toContain('data-testid="skill-offer-reject"');
    expect(offered).toContain("Luis Pérez shared it 2 hours ago");
    expect(offered).not.toContain('data-testid="skill-install"');

    const rejected = rowHtml(
      row(2, {
        owner: LUIS,
        viewer: { state: "none", maintainer: false },
        offer: { by: LUIS, at: new Date().toISOString(), state: "rejected" },
      }),
    );
    expect(rejected).toContain("You rejected this");
    expect(rejected).toContain('data-testid="skill-install"');
  });

  it("a title or description holding markup renders as text", () => {
    const evil = '<img src=x onerror="alert(1)">';
    const html = rowHtml(row(1, { title: evil, description: evil }));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("phones: state controls are 44 × 44 icon buttons with their names", () => {
    const install = rowHtml(
      row(1, { title: "Brand voice", viewer: { state: "none", maintainer: false }, owner: LUIS }),
    );
    expect(install).toMatch(
      /data-testid="skill-install"[^>]*aria-label="Install Brand voice"|aria-label="Install Brand voice"[^>]*data-testid="skill-install"/,
    );
    expect(install).toContain("max-md:size-11");
    const installed = rowHtml(row(2, { title: "Brand voice" }));
    expect(installed).toContain('aria-label="Brand voice installed, options"');
    const required = rowHtml(
      row(3, { title: "Brand voice", viewer: { state: "required", requiredBy: { kind: "org" } } }),
    );
    expect(required).toContain('aria-label="Brand voice is required, details"');
    // Badges fold into named icons on phones.
    const flagged = rowHtml(
      row(4, { stable: { seq: 1, version: "1.0.0", outsideContent: true, warnings: 0 } }),
    );
    expect(flagged).toMatch(/role="img" aria-label="Outside content"/);
  });
});

describe("SkillsEmpty and SkillList states (§ 1.5)", () => {
  const empty = (p: Partial<Parameters<typeof SkillsEmpty>[0]>) =>
    renderToStaticMarkup(
      <SkillsEmpty
        tab="mine"
        reason="none"
        canCreate
        canPublish={false}
        onNew={noop}
        onExplore={noop}
        {...p}
      />,
    ).replaceAll("&#x27;", "'");

  it("empty and error states use the UI-SPEC words", () => {
    const mine = empty({});
    expect(mine).toContain("No skills of your own yet");
    expect(mine).toContain(
      "A skill teaches your agents how you do something: a report, an email, a review. Write one, or ask your agent “Make a skill from this.”",
    );
    expect(mine).toContain("New skill");
    expect(mine).toContain("Explore");

    const noCreate = empty({ reason: "no_create", canCreate: false });
    expect(noCreate).toContain(
      "Your organization doesn't let you create skills. You can still install the ones shared with you.",
    );
    expect(noCreate).not.toContain("New skill");
    expect(empty({ reason: "none", canCreate: false })).not.toContain("New skill");

    const shared = empty({ tab: "shared" });
    expect(shared).toContain("Nothing shared with you yet");
    expect(shared).toContain(
      "When someone shares a skill with you, it shows here with an offer to install it.",
    );

    const noTeam = empty({ tab: "team", reason: "no_team" });
    expect(noTeam).toContain("You're not in a team yet");
    expect(noTeam).toContain("Skills published to your teams show here.");

    expect(empty({ tab: "team", canPublish: true })).toContain("No team skills yet");
    expect(empty({ tab: "team", canPublish: true })).toContain(
      "Publish one of your skills from its Access tab.",
    );
    expect(empty({ tab: "company" })).toContain("No company skills yet");
    expect(empty({ tab: "company" })).toContain("When a lead or an admin publishes one, it shows here.");

    const explore = empty({ tab: "explore" });
    expect(explore).toContain("Nothing new to explore");
    expect(explore).toContain("You've installed every skill you can use.");

    const search = empty({ reason: "search", query: "x" });
    expect(search).toMatch(/role="status"[^>]*>No skills match “x”\./);

    const off = empty({ reason: "module_off" });
    expect(off).toContain('data-module="skills"');
    expect(off).toContain("Skills is turned off for you");

    const error = list({ state: "error" });
    expect(error).toContain('data-testid="server-unreachable"');
    expect(error).toContain("Couldn&#x27;t load skills.");
    expect(error).toContain("Try again");

    const loading = list({ state: "loading" });
    expect(loading).toContain('data-testid="skills-loading"');
    expect(loading).toMatch(
      /aria-busy="true"[^>]*data-testid="skills-loading"|data-testid="skills-loading"[^>]*aria-busy="true"/,
    );
    expect(count(loading, "h-14 rounded-lg")).toBe(4);
  });

  it("a group with no rows shows its own empty state; the list's shows when nothing is listed", () => {
    const yours = list({
      groups: [
        { id: "yours", title: "Yours", rows: [], empty: <p>no own skill</p> },
        { id: "in_use", title: "In use", rows: [BUILTIN] },
      ],
    });
    expect(yours).toContain("no own skill");
    expect(yours).toContain("In use · 1");
    expect(yours).not.toContain(">nothing<");
    expect(list({ groups: [{ id: "shared", title: "Shared with you", rows: [] }] })).toContain(">nothing<");
  });
});

describe("ExportDialog (§ 8.6)", () => {
  it("Export lists up to 50 readable non-built-in rows", () => {
    const rows = [BUILTIN, ...Array.from({ length: 60 }, (_, i) => row(i + 1))];
    expect(exportableRows(rows)).toHaveLength(50);
    expect(exportableRows([row(1), row(1)])).toHaveLength(1);
    const html = renderToStaticMarkup(
      <ExportDialog open onOpenChange={noop} rows={rows} onDownload={noop} />,
    );
    expect(html).toContain('data-testid="skills-export-dialog"');
    expect(html).toContain("sm:max-w-lg");
    expect(html).toContain("Export skills");
    expect(html).toContain("Downloads a ZIP with one folder per skill, the layout");
    expect(html).toContain("All on this tab");
    expect(html).toContain("Up to 50 skills at a time.");
    expect(count(html, 'type="checkbox"')).toBe(51);
    expect(html).not.toContain("About Tandem");
    expect(html).toMatch(
      /data-testid="skills-export-download"[^>]*disabled=""|disabled=""[^>]*data-testid="skills-export-download"/,
    );
    expect(html).toContain("Download ZIP");
    const evil = renderToStaticMarkup(
      <ExportDialog open onOpenChange={noop} rows={[row(1, { title: "<b>x</b>" })]} onDownload={noop} />,
    );
    expect(evil).not.toContain("<b>x</b>");
    expect(
      renderToStaticMarkup(<ExportDialog open={false} onOpenChange={noop} rows={rows} onDownload={noop} />),
    ).toBe("");
  });
});
