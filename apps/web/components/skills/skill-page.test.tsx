import {
  type BuiltinSkillView,
  SkillAccessView,
  type SkillAccessView as SkillAccessViewType,
  SkillDetailView,
  type SkillDetailView as SkillDetailViewType,
  SkillDiffView,
  SkillFileTreeView,
  SkillGrantView,
  SkillUsageView,
  SkillVersionView,
  type SkillVersionView as SkillVersionViewType,
} from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AccessTab, type AccessTabProps } from "./access-tab";
import { CompareBar, defaultComparePair } from "./compare-bar";
import { FilesTab, type FilesTabProps } from "./files-tab";
import { GrantRow } from "./grant-row";
import { HiddenByLine } from "./hidden-by-line";
import { OverviewTab, skillLinkResolver } from "./overview-tab";
import { factsOf, SkillFacts } from "./skill-facts";
import { SkillFileTree } from "./skill-file-tree";
import { SkillHeader, type SkillHeaderMenu, skillAge, stateControlOf } from "./skill-header";
import { SkillPage } from "./skill-page";
import { SkillStrips, type SkillStripsProps, stripsOf } from "./skill-strips";
import { UsageTab } from "./usage-tab";
import { VersionDiff } from "./version-diff";
import { findingLine, VersionRow, type VersionRowProps } from "./version-row";
import { type VersionActs, VersionsTab } from "./versions-tab";

/**
 * 07.27-22 (D-04, D-09, D-12, D-16, D-20, D-33, D-62; UI-SPEC § 2.1–§ 2.10a, § 4.5, § 5.4; U-11, U-26–U-29, U-32;
 * CD-12, CD-13): the skill page's presentational parts, rendered to static markup in node. Menus, popovers and
 * tooltips render their content in place (their portals render nothing on a server); buttons, menu rows and selects
 * are recorded with their props by test id so a test runs what pressing one runs (the `notice-settings.test.tsx`
 * pattern). Focus, the dropdown and the sheet are the e2e's (plans 36–40).
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  /** Every Button rendered, test id or not (in render order). */
  buttons: [] as Array<Record<string, unknown>>,
  rows: [] as Array<Record<string, unknown> & { testId?: string; onSelect: () => void }>,
  selects: [] as Array<Record<string, unknown>>,
  diffs: [] as Array<Record<string, unknown>>,
}));

const record = (props: Recorded) => {
  h.buttons.push(props);
  const testId = props["data-testid"];
  if (typeof testId === "string") h.controls.set(testId, props);
};
const control = (testId: string) => {
  const c = h.controls.get(testId);
  if (!c) throw new Error(`no control ${testId}`);
  return c;
};
/** Runs a recorded control's onClick, as pressing it would. */
const press = (props: Recorded | undefined) => {
  const onClick = props?.onClick;
  if (typeof onClick !== "function") throw new Error("not pressable");
  onClick();
};
const row = (testId: string) => {
  const r = h.rows.find((x) => x.testId === testId);
  if (!r) throw new Error(`no menu row ${testId}`);
  return r;
};

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/skills",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      record(props as Recorded);
      return createElement(actual.Button, props);
    },
  };
});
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
      p: Record<string, unknown> & {
        testId?: string;
        onSelect: () => void;
        icon?: ReactNode;
        disabled?: boolean;
        description?: string | null;
        children: ReactNode;
      },
    ) => {
      h.rows.push(p);
      return createElement(
        "button",
        {
          "data-testid": p.testId,
          "aria-disabled": p.disabled ? "true" : undefined,
          "data-surface-item": "",
        },
        p.icon,
        p.children,
        p.description ? createElement("small", null, p.description) : null,
      );
    },
    AiChatMenuSeparator: () => createElement("hr", { "data-separator": "" }),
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
    Tooltip: ({ content, children }: { content: ReactNode; children: ReactNode }) =>
      createElement(Fragment, null, children, createElement("span", { "data-tooltip": "" }, content)),
  };
});
vi.mock("@/components/ui/select", async () => {
  const { createElement } = await import("react");
  return {
    Select: (p: Record<string, unknown> & { children: ReactNode }) => {
      h.selects.push(p);
      return createElement("div", { "data-select-value": String(p.value) }, p.children);
    },
    SelectTrigger: (p: Record<string, unknown>) =>
      createElement("button", {
        "data-testid": p["data-testid"],
        "aria-label": p["aria-label"],
        "aria-labelledby": p["aria-labelledby"],
      }),
    SelectContent: ({ children }: { children: ReactNode }) =>
      createElement("div", { role: "listbox" }, children),
    SelectItem: ({ children, value }: { children: ReactNode; value: string }) =>
      createElement("div", { role: "option", "data-value": value }, children),
  };
});
// The diff builds its panes in an effect; here it shows what it was given.
vi.mock("@/components/memory/memory-diff", async () => {
  const { createElement } = await import("react");
  return {
    MemoryDiff: (
      p: Record<string, unknown> & { label: string; before: { label: string }; after: { label: string } },
    ) => {
      h.diffs.push(p);
      return createElement(
        "section",
        { "aria-label": p.label, "data-testid": "memory-diff", "data-layout": p.layout },
        createElement("span", null, p.before.label),
        createElement("span", null, p.after.label),
      );
    },
  };
});

beforeEach(() => {
  h.controls.clear();
  h.buttons = [];
  h.rows = [];
  h.selects = [];
  h.diffs = [];
});

/** The markup's visible words (tags stripped, the entities React writes decoded, spaces collapsed). */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .replace(/\s+/g, " ")
    .trim();
/** The opening tag of the element with `testId`. */
const tag = (html: string, testId: string) =>
  new RegExp(`<[a-z0-9]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? null;
/** The whole element with `testId` (up to its matching close tag; good enough for the leaf blocks tested here). */
const block = (html: string, testId: string, el = "[a-z0-9]+") =>
  new RegExp(`<(${el})[^>]*data-testid="${testId}"[^>]*>[\\s\\S]*?</\\1>`).exec(html)?.[0] ?? "";
/** The markup from the element with `testId` to the end (for blocks with nested elements of the same tag). */
const from = (html: string, testId: string) => {
  const at = html.indexOf(`data-testid="${testId}"`);
  return at < 0 ? "" : html.slice(at);
};
/** The words of a run of inline markup, tags removed without adding spaces. */
const flat = (html: string) => text(html.replace(/<[^>]+>/g, ""));
const render = (node: ReactElement) => renderToStaticMarkup(node);
const noop = () => {};
/** A recorded select's item labels. */
const labelsOf = (select: Recorded | undefined) =>
  ((select?.items ?? []) as Array<{ label: string }>).map((i) => i.label);
/** Picks `value` in a recorded select, as choosing an option would. */
const choose = (select: Recorded | undefined, value: string) => {
  const onValueChange = select?.onValueChange;
  if (typeof onValueChange !== "function") throw new Error("not a select");
  onValueChange(value);
};

const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
let n = 0;
const id = () => `01a11635-d6e7-7c87-9f17-${String(++n).padStart(12, "0")}`;
const ANA = { id: id(), name: "Ana García" };
const MIA = { id: id(), name: "Mia Ruiz" };
const SALES = id();
const SKILL = id();

/** Ana's personal skill as she sees it (maintainer, installed on stable 1.3.0). */
function personal(over: Partial<SkillDetailViewType> = {}): SkillDetailViewType {
  return SkillDetailView.parse({
    id: SKILL,
    name: "supplier-emails",
    title: "Supplier emails",
    description: "How we write to suppliers: tone, structure and the follow-up rule.",
    scope: { kind: "personal" },
    owner: ANA,
    viewer: { state: "installed", channel: "stable", maintainer: true, canInstall: true },
    stable: { seq: 3, version: "1.3.0" },
    candidate: null,
    running: { seq: 3, version: "1.3.0" },
    shown: { seq: 3, version: "1.3.0" },
    body: "# Supplier emails\n\nWhen writing to a supplier, see [pricing](references/pricing.md).",
    facts: {
      allowedTools: ["ocw_memory_read", "ocw_send_message"],
      otherKeys: {},
      fileCount: 6,
      scriptCount: 1,
      license: "MIT",
    },
    outsideContent: false,
    archived: false,
    updatedAt: ago(2 * 24 * 60),
    tabs: ["overview", "files", "versions", "usage", "access"],
    acts: { share: true, publish: true, enforce: false, archive: true, delete: true },
    ...over,
  });
}

/** Mia's view of a Sales team skill (a reader, not a maintainer). */
function teamForMia(over: Partial<SkillDetailViewType> = {}): SkillDetailViewType {
  return personal({
    name: "pipeline-review",
    title: "Pipeline review",
    scope: { kind: "team", unitId: SALES, unitName: "Sales" },
    owner: ANA,
    viewer: { state: "none", channel: "stable", maintainer: false, canInstall: true },
    running: null,
    tabs: ["overview", "files", "versions", "usage"],
    acts: { share: false, publish: false, enforce: false, archive: false, delete: false },
    ...over,
  });
}

const MENU: SkillHeaderMenu = { onExport: noop, onCopyLink: noop };

function header(
  detail: SkillDetailViewType | BuiltinSkillView,
  menu: Partial<SkillHeaderMenu> = {},
  viewerId = ANA.id,
) {
  return render(<SkillHeaderFor detail={detail} viewerId={viewerId} menu={{ ...MENU, ...menu }} />);
}

function page(
  detail: SkillDetailViewType | BuiltinSkillView,
  viewerId = ANA.id,
  extra: Partial<Parameters<typeof SkillPage>[0]> = {},
) {
  return render(
    <SkillPage
      state="ready"
      detail={detail}
      tab="overview"
      onTab={noop}
      onRetry={noop}
      header={<SkillHeaderFor detail={detail} viewerId={viewerId} />}
      {...extra}
    >
      <p>body</p>
    </SkillPage>,
  );
}

function SkillHeaderFor({
  detail,
  viewerId,
  menu = MENU,
}: {
  detail: SkillDetailViewType | BuiltinSkillView;
  viewerId: string;
  menu?: SkillHeaderMenu;
}) {
  return (
    <SkillHeader
      detail={detail}
      viewerId={viewerId}
      now={NOW}
      stateControl={{
        ...stateControlOf(detail),
        busy: false,
        onInstall: noop,
        onChannel: noop,
        onPin: noop,
        onUnpin: noop,
        onUninstall: noop,
      }}
      onShare={noop}
      menu={menu}
    />
  );
}

const ABOUT_OCW: BuiltinSkillView = {
  name: "about-ocw",
  title: "About Tandem",
  description: "What Tandem is and how its parts fit together.",
  body: "# About Tandem\n\nTandem is a workspace.",
  files: ["SKILL.md", "references/modules.md"],
};

describe("SkillPage header (UI-SPEC § 2.1, § 2.2)", () => {
  it("header shows title, ScopeChip, owner and the state control", () => {
    const html = page(personal({ title: "<b>x</b>" }));
    const frame = tag(html, "skill-page") ?? "";
    expect(frame).toContain(`data-skill-id="${SKILL}"`);
    expect(frame).toContain('data-scope="personal"');
    expect(frame).toContain('data-maintainer="true"');
    // The title is a text node: markup in it renders literally.
    expect(html).toMatch(/<h1[^>]*>[\s\S]*&lt;b&gt;x&lt;\/b&gt;[\s\S]*<\/h1>/);
    expect(html).not.toContain("<b>x</b>");
    expect(text(block(html, "skill-scope", "span"))).toBe("Personal");
    expect(text(html)).toContain("by you");
    expect(html).toMatch(/<span[^>]*font-mono[^>]*>1\.3\.0<\/span>/);
    expect(text(html)).toContain("updated 2 days ago");
    expect(tag(html, "skill-share")).not.toBeNull();
    expect(tag(html, "skill-installed")).not.toBeNull();
    expect(tag(html, "skill-back")).toContain('aria-label="Back to Skills"');
    expect(tag(html, "skill-back")).toContain('href="/skills"');
    expect(html).toContain('aria-label="&lt;b&gt;x&lt;/b&gt; sections"');
    for (const t of ["overview", "files", "versions", "usage", "access"]) {
      expect(tag(html, `skill-tab-${t}`)).not.toBeNull();
    }

    // Mia reads a team skill: no Share and no Access tab.
    const mia = page(teamForMia(), MIA.id);
    expect(tag(mia, "skill-page")).toContain('data-maintainer="false"');
    expect(tag(mia, "skill-share")).toBeNull();
    expect(tag(mia, "skill-tab-access")).toBeNull();
    expect(text(block(mia, "skill-scope", "span"))).toBe("Team · Sales");
    expect(text(mia)).toContain("by Ana García");
    expect(tag(mia, "skill-install")).not.toBeNull();

    // A pinned install shows its own version.
    const pinned = header(
      personal({
        viewer: {
          state: "installed",
          channel: "stable",
          maintainer: true,
          canInstall: true,
          pinnedVersion: { seq: 2, version: "1.2.0" },
        },
        running: { seq: 2, version: "1.2.0" },
      }),
    );
    expect(text(pinned)).toContain("1.2.0 (pinned)");
  });

  it("a candidate install shows '(candidate)' and the state control is fed from the viewer", () => {
    const detail = teamForMia({
      viewer: { state: "installed", channel: "candidate", maintainer: false, canInstall: true },
      candidate: { seq: 4, version: "1.4.0" },
      running: { seq: 4, version: "1.4.0" },
    });
    expect(text(header(detail, {}, MIA.id))).toContain("1.4.0 (candidate)");
    expect(stateControlOf(detail)).toMatchObject({
      state: "installed",
      title: "Pipeline review",
      channel: "candidate",
      version: "1.3.0",
      candidateVersion: "1.4.0",
      pinned: null,
      isPersonal: false,
      capReached: false,
    });
    const required = stateControlOf(
      teamForMia({
        viewer: {
          state: "required",
          channel: "stable",
          maintainer: false,
          canInstall: false,
          requiredBy: { kind: "unit", unitId: SALES, unitName: "Sales" },
        },
      }),
    );
    expect(required).toMatchObject({ state: "required", requiredBy: { kind: "unit", name: "Sales" } });
    const capped = stateControlOf(
      teamForMia({
        viewer: {
          state: "none",
          channel: "stable",
          maintainer: false,
          canInstall: false,
          installReason: "skill_install_cap",
        },
      }),
    );
    expect(capped.capReached).toBe(true);
  });

  it("More menu: Delete… disabled with its reason; Update from source only for imported skills and maintainers", () => {
    const calls: string[] = [];
    const menu: Partial<SkillHeaderMenu> = {
      onExport: () => calls.push("export"),
      onCopyLink: () => calls.push("copy"),
      onUpdateFromSource: () => calls.push("update"),
      onArchive: () => calls.push("archive"),
      onRestore: () => calls.push("restore"),
      onDelete: () => calls.push("delete"),
    };
    const html = header(personal(), menu);
    expect(tag(html, "skill-more")).toContain('aria-label="More for Supplier emails"');
    for (const t of [
      "skill-more-export",
      "skill-more-copy-link",
      "skill-more-archive",
      "skill-more-delete",
    ]) {
      expect(tag(html, t)).not.toBeNull();
    }
    // Not imported: no Update from source. Not archived: no Restore.
    expect(tag(html, "skill-more-update-source")).toBeNull();
    expect(tag(html, "skill-more-restore")).toBeNull();
    row("skill-more-export").onSelect();
    row("skill-more-copy-link").onSelect();
    row("skill-more-archive").onSelect();
    row("skill-more-delete").onSelect();
    expect(calls).toEqual(["export", "copy", "archive", "delete"]);

    // Installed by others: Delete is disabled with the reason as line 2.
    h.rows = [];
    const shared = header(
      personal({
        acts: {
          share: true,
          publish: true,
          enforce: false,
          archive: true,
          delete: false,
          deleteReason: "installed_by_others",
        },
      }),
      menu,
    );
    expect(tag(shared, "skill-more-delete")).toContain('aria-disabled="true"');
    expect(row("skill-more-delete").description).toBe("Others have it installed. Archive it instead.");

    // A team skill is archived, not deleted.
    h.rows = [];
    const scoped = header(
      personal({
        scope: { kind: "team", unitId: SALES, unitName: "Sales" },
        acts: {
          share: false,
          publish: false,
          enforce: true,
          archive: true,
          delete: false,
          deleteReason: "scoped",
        },
      }),
      menu,
    );
    expect(tag(scoped, "skill-more-delete")).toContain('aria-disabled="true"');
    expect(row("skill-more-delete").description).toBe(
      "Team, company and project skills are archived, not deleted.",
    );

    // Imported: Update from source for maintainers only; an archived skill offers Restore.
    h.rows = [];
    const imported = personal({
      archived: true,
      facts: {
        ...personal().facts,
        source: { kind: "git", host: "github.com", path: "acme/skills", ref: "main", commit: "1a2b3c4d" },
      },
    });
    const own = header(imported, menu);
    expect(tag(own, "skill-more-update-source")).not.toBeNull();
    expect(tag(own, "skill-more-restore")).not.toBeNull();
    expect(tag(own, "skill-more-archive")).toBeNull();
    row("skill-more-update-source").onSelect();
    row("skill-more-restore").onSelect();
    expect(calls.slice(-2)).toEqual(["update", "restore"]);
    const reader = header(
      {
        ...imported,
        viewer: { ...imported.viewer, maintainer: false },
        acts: { share: false, publish: false, enforce: false, archive: false, delete: false },
      },
      menu,
      MIA.id,
    );
    expect(tag(reader, "skill-more-update-source")).toBeNull();
    expect(tag(reader, "skill-more-restore")).toBeNull();
    expect(tag(reader, "skill-more-delete")).toBeNull();
    expect(tag(reader, "skill-more-export")).not.toBeNull();
  });

  it("the age words", () => {
    expect(skillAge(ago(0), NOW)).toBe("just now");
    expect(skillAge(ago(5), NOW)).toBe("5 min ago");
    expect(skillAge(ago(120), NOW)).toBe("2 h ago");
    expect(skillAge(ago(24 * 60), NOW)).toBe("1 day ago");
    expect(skillAge(ago(3 * 24 * 60), NOW)).toBe("3 days ago");
  });
});

describe("SkillStrips (UI-SPEC § 2.1, § 2.7, § 2.8, § 4.5, § 5.4; U-29)", () => {
  const ACTS = { onOfferInstall: noop, onOfferReject: noop, onMarkReviewed: noop, onRestore: noop };
  const strips = (p: Partial<SkillStripsProps>) => render(<SkillStrips canMaintain {...ACTS} {...p} />);

  it("offer, outside-content, archived and hidden-by strips with their acts", () => {
    const calls: string[] = [];
    const offer = strips({
      offer: { by: ANA },
      onOfferInstall: () => calls.push("install"),
      onOfferReject: () => calls.push("reject"),
    });
    const banner = tag(offer, "skill-offer-banner") ?? "";
    expect(banner).toContain('role="region"');
    expect(banner).toContain('aria-label="Offer"');
    expect(text(offer)).toContain("Ana García shared this skill with you.");
    press(control("skill-offer-install"));
    press(control("skill-offer-reject"));
    expect(calls).toEqual(["install", "reject"]);

    const outside = strips({ outside: true, onMarkReviewed: () => calls.push("reviewed") });
    expect(tag(outside, "skill-outside-strip")).toContain('aria-label="Outside content"');
    expect(text(outside)).toContain(
      "This version came from outside content. Turns that read it are treated like outside content, and it can't be shared, published or required until a maintainer marks it reviewed.",
    );
    expect(text(outside)).toContain("Mark as reviewed");
    press(control("skill-mark-reviewed"));
    expect(calls.at(-1)).toBe("reviewed");
    h.controls.clear();
    const outsideReader = strips({ outside: true, canMaintain: false });
    expect(tag(outsideReader, "skill-outside-strip")).not.toBeNull();
    expect(text(outsideReader)).not.toContain("Mark as reviewed");

    const archived = strips({ archived: true, onRestore: () => calls.push("restore") });
    expect(text(block(archived, "skill-archived-strip", "div"))).toContain(
      "Archived. It doesn't load anywhere.",
    );
    press(control("skill-archived-restore"));
    expect(calls.at(-1)).toBe("restore");
    h.controls.clear();
    expect(text(strips({ archived: true, canMaintain: false }))).not.toContain("Restore");

    const hidden = strips({
      hiddenBy: { skillId: SKILL, title: "Brand voice", reason: "required_unit", unitName: "Sales" },
    });
    expect(flat(block(hidden, "skill-hidden-strip", "div"))).toBe(
      "Your agents don't use this skill: «Brand voice» has the same name and wins (it's required by Sales).",
    );
    expect(hidden).toContain(`href="/skills/${SKILL}"`);
    // WCAG 1.4.1 (07.27-37): the winner's link in the sentence is underlined, not told apart by colour alone.
    const winnerLink = /<a [^>]*>/.exec(block(hidden, "skill-hidden-strip", "div"))?.[0] ?? "";
    expect(/class="([^"]*)"/.exec(winnerLink)?.[1]?.split(" ")).toContain("underline");

    // Nothing true: no strip at all.
    expect(strips({})).toBe("");
    expect(strips({ offer: null, outside: false, archived: false, hiddenBy: null, required: null })).toBe("");
  });

  it("strips follow the § 2.1 order and the required strip shows only on phones", () => {
    const all = strips({
      offer: { by: ANA },
      required: { kind: "unit", unitName: "Sales" },
      outside: true,
      archived: true,
      hiddenBy: { skillId: SKILL, title: "Brand voice", reason: "more_recent" },
    });
    const order = [
      'aria-label="Offer"',
      'aria-label="Required"',
      'aria-label="Outside content"',
      'aria-label="Archived"',
      'aria-label="Hidden"',
    ].map((s) => all.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(/<div[^>]*aria-label="Required"[^>]*>/.exec(all)?.[0]).toContain("sm:hidden");
    expect(text(all)).toContain("Required by Sales for you. It can't be removed.");
    expect(text(all)).toContain("(you installed it more recently)");
    expect(text(strips({ required: { kind: "org" } }))).toContain(
      "Required by the company for you. It can't be removed.",
    );
  });

  it("stripsOf reads the detail: an open offer, the flag of what runs, archived, hidden by, required", () => {
    const d = personal({
      offer: { by: MIA, at: ago(60), state: "offered" },
      outsideContent: true,
      archived: true,
      viewer: {
        state: "required",
        channel: "stable",
        maintainer: true,
        canInstall: false,
        requiredBy: { kind: "unit", unitId: SALES, unitName: "Sales" },
        hiddenBy: { skillId: SKILL, title: "Brand voice", reason: "required_company" },
      },
    });
    expect(stripsOf(d)).toEqual({
      offer: { by: MIA },
      required: { kind: "unit", unitName: "Sales" },
      outside: true,
      archived: true,
      hiddenBy: { skillId: SKILL, title: "Brand voice", reason: "required_company" },
      canMaintain: true,
    });
    // An offer already answered shows no banner.
    expect(stripsOf(personal({ offer: { by: MIA, at: ago(60), state: "rejected" } })).offer).toBeNull();
  });
});

describe("OverviewTab and SkillFacts (UI-SPEC § 2.3; U-27, CD-12)", () => {
  it("Overview renders SKILL.md through Markdown with resolveRelative mapping references/ to the Files tab, facts aside at ≥ 1024", () => {
    const d = personal({
      body: "See [pricing](references/pricing.md), [up](../x.md) and [web](https://x.test/a).",
    });
    const html = render(<OverviewTab body={d.body} skillId={d.id} facts={factsOf(d)} />);
    const body = /<div[^>]*data-testid="skill-overview-body"[\s\S]*$/.exec(html)?.[0] ?? "";
    expect(body).toContain('data-variant="document"');
    const pricing = /<a[^>]*>pricing<\/a>/.exec(body)?.[0] ?? "";
    expect(pricing).toContain(`href="/skills/${SKILL}?tab=files&amp;path=references%2Fpricing.md"`);
    expect(pricing).toContain("data-in-app");
    // `../x.md` is plain text; the external link keeps the Markdown rules (never in-app).
    expect(body).not.toMatch(/<a[^>]*>up<\/a>/);
    const web = /<a[^>]*>web<\/a>/.exec(body)?.[0] ?? "";
    expect(web).not.toContain("data-in-app");
    expect(web).toContain('rel="noopener noreferrer');

    const resolve = skillLinkResolver(`/skills/${SKILL}`);
    expect(resolve("references/pricing.md")).toBe(`/skills/${SKILL}?tab=files&path=references%2Fpricing.md`);
    expect(resolve("./scripts/draft.py#l2")).toBe(`/skills/${SKILL}?tab=files&path=scripts%2Fdraft.py`);
    for (const bad of [
      "../x.md",
      "https://x.test",
      "/etc/passwd",
      "//evil.test/x",
      "javascript:alert(1)",
      "a/b/c/d/e/f.md",
    ]) {
      expect(resolve(bad)).toBeNull();
    }

    // Facts: one dl in the § 2.3 order, each only when present; aside at ≥ 1024, a closed disclosure below.
    const facts = block(html, "skill-facts", "dl");
    const terms = [...facts.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1]);
    expect(terms).toEqual(["Name", "Description", "Version", "Allowed tools", "License", "Files"]);
    expect(text(facts)).toContain("1.3.0 · Stable");
    expect(text(facts)).toContain("When this skill is used, the turn can only use these tools.");
    expect(text(facts)).not.toContain("adds");
    expect(facts).toContain('aria-label="Allowed tools"');
    expect(text(facts)).toContain("6 files · 1 script");
    expect(html).toContain("lg:w-72");
    const disclosure =
      /<button[^>]*aria-expanded="false"[^>]*>[\s\S]*?About this skill[\s\S]*?<\/button>/.exec(html)?.[0];
    expect(disclosure).toContain("lg:hidden");
    expect(disclosure).toContain("min-h-11");
  });

  it("every fact in order, values as text, and the empty and older-version states", () => {
    const facts = factsOf(
      personal({
        viewer: {
          state: "installed",
          channel: "stable",
          maintainer: true,
          canInstall: true,
          pinnedVersion: { seq: 3, version: "1.3.0" },
        },
        facts: {
          allowedTools: ["ocw_memory_read"],
          license: "MIT",
          compatibility: "<i>any</i>",
          metadata: { team: "sales" },
          otherKeys: { "x-owner": "ops", priority: "high" },
          fileCount: 1,
          scriptCount: 0,
          source: { kind: "git", host: "github.com", path: "acme/skills", ref: "main", commit: "1a2b3c4d5e" },
        },
      }),
    );
    const html = render(<SkillFacts facts={facts} installedReader />);
    const terms = [...html.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((m) => m[1]);
    expect(terms).toEqual([
      "Name",
      "Description",
      "Version",
      "Allowed tools",
      "License",
      "Compatibility",
      "Metadata",
      "Files",
      "Source",
      "Other fields",
    ]);
    expect(text(html)).toContain("Type /supplier-emails to use it in a chat.");
    expect(text(html)).toContain("Pinned by you");
    expect(html).toContain("&lt;i&gt;any&lt;/i&gt;");
    expect(text(html)).toContain("github.com/acme/skills · main · 1a2b3c4");
    expect(html).not.toMatch(/<a[^>]*github/);
    expect(text(html)).toContain("1 file");
    expect(text(html)).not.toMatch(/\d+ scripts?\b/);
    // Other fields: a count and Show (closed), values not rendered until shown.
    expect(text(html)).toContain("2");
    expect(/<button[^>]*aria-expanded="false"[^>]*>Show<\/button>/.test(html)).toBe(true);
    expect(text(html)).not.toContain("x-owner");

    const empty = render(<OverviewTab body={"  \n"} skillId={SKILL} facts={facts} />);
    expect(text(block(empty, "skill-overview-body", "div"))).toBe("This skill has no instructions yet.");

    let back = 0;
    const old = render(
      <OverviewTab
        body="x"
        skillId={SKILL}
        facts={facts}
        oldVersion={{ version: "1.2.0", onBackToStable: () => back++ }}
      />,
    );
    expect(text(block(old, "skill-old-version", "div"))).toBe("You're looking at 1.2.0. Back to stable");
    press(control("skill-back-to-stable"));
    expect(back).toBe(1);
  });
});

describe("built-in and the page states (D-62; UI-SPEC § 2.10a; U-32)", () => {
  it("the built-in page shows Overview and Files only, read only", () => {
    const html = page(ABOUT_OCW);
    expect(tag(html, "skill-page")).toContain('data-scope="builtin"');
    expect(tag(html, "skill-page")).toContain('data-maintainer="false"');
    expect(tag(html, "skill-tab-overview")).not.toBeNull();
    expect(tag(html, "skill-tab-files")).not.toBeNull();
    for (const t of ["versions", "usage", "access"]) expect(tag(html, `skill-tab-${t}`)).toBeNull();
    expect(text(block(html, "skill-scope", "span"))).toBe("Built in");
    expect(text(html)).toContain("Always on");
    expect(tag(html, "skill-share")).toBeNull();
    expect(tag(html, "skill-install")).toBeNull();
    // Only acts that change nothing.
    for (const t of [
      "skill-more-archive",
      "skill-more-restore",
      "skill-more-delete",
      "skill-more-update-source",
      "skill-more-export",
    ]) {
      expect(tag(html, t)).toBeNull();
    }
    expect(tag(html, "skill-more-copy-link")).not.toBeNull();
    // Overview resolves links under the built-in route.
    const facts = factsOf(ABOUT_OCW);
    expect(facts).toMatchObject({ name: "about-ocw", fileCount: 2, scriptCount: 0, allowedTools: [] });
    const overview = render(
      <OverviewTab body="[m](references/modules.md)" skillId="about-ocw" builtin facts={facts} />,
    );
    expect(overview).toContain('href="/skills/builtin/about-ocw?tab=files&amp;path=references%2Fmodules.md"');
  });

  it("an unavailable skill shows the one sentence", () => {
    const html = render(<SkillPage state="unavailable" tab="overview" onTab={noop} onRetry={noop} />);
    const box = from(html, "skill-unavailable");
    expect(text(box)).toContain("This skill isn't available");
    expect(text(box)).toContain("It may have been deleted, or it isn't shared with you.");
    expect(/<a[^>]*href="\/skills"[^>]*>[\s\S]*?Back to Skills/.test(html)).toBe(true);
    expect(tag(html, "skill-page")).toBeNull();

    const loading = render(<SkillPage state="loading" tab="overview" onTab={noop} onRetry={noop} />);
    expect(loading).toContain('aria-busy="true"');
    expect(tag(loading, "skill-back")).not.toBeNull();

    let retried = 0;
    const error = render(<SkillPage state="error" tab="overview" onTab={noop} onRetry={() => retried++} />);
    expect(text(error)).toContain("Couldn't load this skill.");
    expect(text(error)).toContain("Try again");
    const retry = h.buttons.find((b) =>
      text(renderToStaticMarkup(b.children as ReactElement)).includes("Try again"),
    );
    expect(retry).toBeDefined();
    press(retry);
    expect(retried).toBe(1);
  });

  it("the unsaved line shows on other tabs and opens Files", () => {
    const tabs: string[] = [];
    const html = page(personal(), ANA.id, { unsavedLine: true, tab: "versions", onTab: (t) => tabs.push(t) });
    expect(text(html)).toContain("You have unsaved changes in Files.");
    press(control("skill-unsaved-line"));
    expect(tabs).toEqual(["files"]);
    expect(
      tag(page(personal(), ANA.id, { unsavedLine: true, tab: "files" }), "skill-unsaved-line"),
    ).toBeNull();
    // A tab the viewer may not open falls back to Overview.
    const mia = page(teamForMia(), MIA.id, { tab: "access" });
    expect(tag(mia, "skill-tab-overview")).toMatch(/aria-selected="true"|data-active/);
  });
});

// ---------------------------------------------------------------- Task 2: Files, Versions, Usage, Access

const SHA = "a".repeat(64);
const file = (
  path: string,
  change: "none" | "changed" | "new" | "deleted" | "conflict" = "none",
  kind: "text" | "binary" = "text",
) => ({
  path,
  kind,
  bytes: 120,
  sha256: SHA,
  change,
});

function version(seq: number, v: string, over: Partial<SkillVersionViewType> = {}): SkillVersionViewType {
  return SkillVersionView.parse({
    id: id(),
    seq,
    version: v,
    changelog: `Changes in ${v}`,
    origin: "editor",
    author: { user: ANA, agent: null },
    createdAt: ago(seq * 60),
    outsideContent: false,
    reviewed: null,
    findings: { block: 0, warn: 0 },
    labels: [],
    fileCount: 3,
    bytes: 2048,
    manifestSha256: SHA,
    ...over,
  });
}

describe("FilesTab and SkillFileTree (UI-SPEC § 2.4; F1, U-7)", () => {
  const TREE = SkillFileTreeView.parse({
    source: { kind: "working", baseSeq: 3 },
    files: [
      file("assets/logo.png", "none", "binary"),
      file("scripts/draft.py", "changed"),
      file("SKILL.md", "changed"),
      file("references/tone.md", "new"),
      file("notes.txt", "conflict"),
      file("old.md", "deleted"),
    ],
  });
  const VERSIONS = [
    version(1, "1.0.0"),
    version(2, "1.2.0", { labels: ["pinned"] }),
    version(3, "1.3.0", { labels: ["stable"] }),
    version(4, "1.4.0", { labels: ["candidate"] }),
  ];
  const files = (p: Partial<FilesTabProps> = {}) =>
    render(
      <FilesTab
        title="Supplier emails"
        tree={TREE}
        versions={VERSIONS}
        selectedVersion="working"
        workingCopy={{ changed: 3 }}
        canEdit
        selectedPath="SKILL.md"
        onVersion={noop}
        onOpen={noop}
        toolbarActions={
          <button type="button" data-testid="skill-new-file">
            New file
          </button>
        }
        renderViewer={(path) => <section data-testid="viewer">{`viewing ${path}`}</section>}
        footer={<div data-testid="skill-changes-bar">3 files changed</div>}
        {...p}
      />,
    );

  it("Files tree with scripts first in review order and the viewer", () => {
    const html = files();
    const tree = tag(html, "skill-file-tree") ?? "";
    expect(tree).toContain('role="tree"');
    expect(tree).toContain('aria-label="Files of Supplier emails"');
    // SKILL.md, then the folders alphabetical (each open with its files), then the root files.
    const at = (needle: string) => html.indexOf(needle);
    const order = [
      'data-path="SKILL.md"',
      'data-folder="assets"',
      'data-path="assets/logo.png"',
      'data-folder="references"',
      'data-path="references/tone.md"',
      'data-folder="scripts"',
      'data-path="scripts/draft.py"',
      'data-path="notes.txt"',
      'data-path="old.md"',
    ].map(at);
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Scripts use FileCode; text files FileText; an image its own glyph.
    const draft = /<div[^>]*data-path="scripts\/draft\.py"[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";
    expect(draft).toContain("lucide-file-code");
    expect(/<div[^>]*data-path="SKILL\.md"[\s\S]*?<\/div>/.exec(html)?.[0]).toContain("lucide-file-text");
    // Working-copy rows carry their change and its badge; the accessible name says it.
    const rowTag = (path: string) => new RegExp(`<div[^>]*data-path="${path}"[^>]*>`).exec(html)?.[0] ?? "";
    expect(rowTag("SKILL.md")).toContain('data-change="changed"');
    expect(rowTag("SKILL.md")).toContain('aria-label="SKILL.md, changed"');
    expect(rowTag("references/tone.md")).toContain('data-change="new"');
    expect(rowTag("notes.txt")).toContain('data-change="conflict"');
    expect(rowTag("old.md")).toContain('data-change="deleted"');
    expect(rowTag("assets/logo.png")).toContain('data-change="none"');
    expect(rowTag("SKILL.md")).toContain('data-testid="skill-file-row"');
    const rowText = (path: string) =>
      text(new RegExp(`<div[^>]*data-path="${path}"[\\s\\S]*?</div>`).exec(html)?.[0] ?? "");
    expect(rowText("SKILL.md")).toContain("Changed");
    expect(rowText("references/tone.md")).toContain("New");
    expect(rowText("notes.txt")).toContain("Conflict");
    expect(rowText("old.md")).toContain("Deleted");
    expect(/<div[^>]*data-path="old\.md"[\s\S]*?<\/div>/.exec(html)?.[0]).toContain("line-through");
    // The open file is current; the viewer and the footer render in place; the toolbar slot shows for the copy.
    expect(rowTag("SKILL.md")).toContain('aria-current="page"');
    expect(text(html)).toContain("viewing SKILL.md");
    expect(tag(html, "skill-changes-bar")).not.toBeNull();
    expect(tag(html, "skill-new-file")).not.toBeNull();
    expect(text(html)).toContain("Editing from 1.3.0");

    // The version select: the working copy first, then newest first with their labels.
    const select = h.selects.find((s) =>
      (s.items as Array<{ value: string }> | undefined)?.some((i) => i.value === "working"),
    );
    expect(select?.value).toBe("working");
    expect(labelsOf(select)).toEqual([
      "Your working copy",
      "1.4.0 · Candidate",
      "1.3.0 · Stable",
      "1.2.0 · Pinned by you",
      "1.0.0",
    ]);
    expect(tag(html, "skill-files-version")).toContain('aria-label="Version"');
    const picked: Array<number | "working"> = [];
    h.selects = [];
    files({ onVersion: (v) => picked.push(v) });
    const s2 = h.selects.find((s) =>
      (s.items as Array<{ value: string }> | undefined)?.some((i) => i.value === "working"),
    );
    choose(s2, "2");
    choose(s2, "working");
    expect(picked).toEqual([2, "working"]);
  });

  it("an older version is read only: no toolbar slot, no working copy option, no editing line", () => {
    h.selects = [];
    const html = files({
      selectedVersion: 2,
      tree: SkillFileTreeView.parse({ source: { kind: "version", seq: 2 }, files: [file("SKILL.md")] }),
    });
    expect(tag(html, "skill-new-file")).toBeNull();
    expect(text(html)).not.toContain("Editing from");
    const select = h.selects.at(-1);
    expect(select?.value).toBe("2");
    // A reader never sees the working copy, whatever the copy says.
    h.selects = [];
    const reader = files({ canEdit: false, selectedVersion: 3 });
    expect(tag(reader, "skill-new-file")).toBeNull();
    expect(labelsOf(h.selects.at(-1))[0]).toBe("1.4.0 · Candidate");
    // A maintainer whose copy equals its base gets no working-copy option, and stays editable.
    h.selects = [];
    const clean = files({ workingCopy: { changed: 0 } });
    expect(labelsOf(h.selects.at(-1))[0]).toBe("1.4.0 · Candidate");
    expect(h.selects.at(-1)?.value).toBe("3");
    expect(tag(clean, "skill-new-file")).not.toBeNull();
  });

  it("phones: a chosen file is its own screen with Back to files", () => {
    let closed = 0;
    const html = files({ onCloseFile: () => closed++ });
    const back = control("skill-files-back");
    expect(String(back.className)).toContain("md:hidden");
    press(back);
    expect(closed).toBe(1);
    expect(/<div[^>]*class="[^"]*max-md:hidden[^"]*"[^>]*>\s*<div[^>]*role="tree"/.test(html)).toBe(true);
    const none = files({ selectedPath: null });
    expect(text(none)).not.toContain("viewing");
  });

  it("the tree opens files by callback and names files only as text", () => {
    const opened: string[] = [];
    const html = render(
      <SkillFileTree
        title="<b>T</b>"
        entries={[file("SKILL.md")]}
        selectedPath={null}
        onOpen={(p) => opened.push(p)}
      />,
    );
    expect(html).toContain('aria-label="Files of &lt;b&gt;T&lt;/b&gt;"');
    expect(opened).toEqual([]);
  });
});

describe("VersionsTab, VersionRow, CompareBar and VersionDiff (UI-SPEC § 2.6; D-04, CD-13, U-11)", () => {
  const ACTS: VersionActs = {
    canPromote: false,
    canRollback: false,
    canReview: false,
    canPin: false,
    canMarkReviewed: false,
    onPromote: noop,
    onRollback: noop,
    onReview: noop,
    onPin: noop,
    onMarkReviewed: noop,
    onViewFiles: noop,
    onDownload: noop,
  };
  const rowProps = (v: SkillVersionViewType, p: Partial<VersionRowProps> = {}): VersionRowProps => ({
    v,
    viewerId: ANA.id,
    now: NOW,
    isFirst: false,
    ...ACTS,
    findingsOpen: false,
    onToggleFindings: noop,
    onCompareWithStable: noop,
    ...p,
  });

  it("Versions labels Stable / Candidate, outside-content and warnings badges, Promote, Roll back, Pin", () => {
    const calls: string[] = [];
    const cand = version(4, "1.4.0", {
      labels: ["candidate", "in_review"],
      origin: "agent",
      author: { user: { id: id(), name: "Luis Pérez" }, agent: null },
      createdAt: ago(120),
      changelog: "Adds the <b>follow-up</b> rule",
      outsideContent: true,
      findings: { block: 0, warn: 2 },
    });
    const html = render(
      <ul>
        <VersionRow
          {...rowProps(cand, {
            canPromote: true,
            canReview: true,
            onPromote: () => calls.push("promote"),
            onReview: () => calls.push("review"),
            onToggleFindings: () => calls.push("findings"),
          })}
        />
      </ul>,
    );
    const li = tag(html, "skill-version") ?? "";
    expect(li).toContain('data-seq="4"');
    expect(li).toContain('data-label="candidate"');
    expect(html).toMatch(/<span[^>]*font-mono[^>]*>1\.4\.0<\/span>/);
    expect(text(html)).toContain("Candidate");
    expect(text(html)).toContain("In review");
    expect(text(html)).toContain("Luis Pérez · 2 h ago · from an agent chat");
    expect(text(html)).toContain("Outside content");
    expect(text(html)).toContain("2 warnings");
    // Another author's changelog is untrusted text (markup literal).
    expect(html).toContain('id="untrusted-');
    expect(html).toContain("Adds the &lt;b&gt;follow-up&lt;/b&gt; rule");
    expect(tag(html, "skill-version-promote")).not.toBeNull();
    expect(tag(html, "skill-version-review")).not.toBeNull();
    expect(tag(html, "skill-version-rollback")).toBeNull();
    expect(tag(html, "skill-version-menu")).toContain('aria-label="More for 1.4.0"');
    press(control("skill-version-promote"));
    press(control("skill-version-review"));
    const warnings = control("skill-version-warnings");
    expect(warnings["aria-expanded"]).toBe(false);
    press(warnings);
    expect(calls).toEqual(["promote", "review", "findings"]);
    // Inline acts fold into ⋯ on phones; the menu holds them too.
    expect(/<span[^>]*class="[^"]*max-sm:hidden[^"]*"[^>]*>[\s\S]*?skill-version-promote/.test(html)).toBe(
      true,
    );
    expect(h.rows.map((r) => r.testId)).toEqual([
      "skill-version-view-files",
      "skill-version-compare-stable",
      "skill-version-download",
      "skill-version-menu-promote",
      "skill-version-menu-review",
    ]);

    // Every label; the rows of the stable, an older version and the first one.
    h.rows = [];
    h.controls.clear();
    const labels = render(
      <ul>
        <VersionRow {...rowProps(version(3, "1.3.0", { labels: ["stable", "required"] }))} />
        <VersionRow
          {...rowProps(version(2, "1.2.0", { labels: ["pinned", "not_approved"] }), {
            canRollback: true,
            canPin: true,
            onRollback: () => calls.push("rollback"),
          })}
        />
        <VersionRow {...rowProps(version(1, "1.0.0", { changelog: null }), { isFirst: true })} />
      </ul>,
    );
    for (const word of ["Stable", "Required version", "Pinned by you", "Not approved", "First version"]) {
      expect(text(labels)).toContain(word);
    }
    expect(labels).toMatch(/data-seq="3"[^>]*data-label="stable"|data-label="stable"[^>]*data-seq="3"/);
    expect(labels).toMatch(/data-seq="1"[^>]*data-label="none"|data-label="none"[^>]*data-seq="1"/);
    press(control("skill-version-rollback"));
    expect(calls.at(-1)).toBe("rollback");
    expect(text(labels)).toContain("Roll back to this");
    // The viewer's own changelog is a plain text node.
    expect(labels).not.toContain('id="untrusted-');
    expect(h.rows.some((r) => r.testId === "skill-version-pin")).toBe(true);
    // The stable row offers no Compare with stable.
    expect(h.rows.filter((r) => r.testId === "skill-version-compare-stable")).toHaveLength(2);
  });

  it("findings open as code + file:line sentences and never a value", () => {
    const SECRET = "sk-live-0123456789abcdef";
    const html = render(
      <ul>
        <VersionRow
          {...rowProps(version(4, "1.4.0", { findings: { block: 0, warn: 2 } }), {
            findingsOpen: true,
            findings: [
              { code: "download_execute", path: "scripts/draft.py", line: 14 },
              { code: "allowed_tools_runtime_only", path: "SKILL.md", line: 3, tool: "Bash" },
              { code: "network_call", path: "scripts/send.sh" },
            ],
          })}
        />
      </ul>,
    );
    const list = block(html, "skill-findings", "ul");
    expect(list).toContain('aria-label="Scan findings"');
    expect(text(list)).toContain("scripts/draft.py, line 14: downloads and runs code.");
    expect(text(list)).toContain(
      "SKILL.md, line 3: allowed-tools names Bash, which only Work Zone sessions use.",
    );
    expect(text(list)).toContain("scripts/send.sh: makes network calls.");
    expect(html).not.toContain(SECRET);
    expect(control("skill-version-warnings")["aria-expanded"]).toBe(true);
    expect(findingLine({ code: "secret", path: "scripts/send.sh", line: 12 })).toBe(
      "scripts/send.sh, line 12: holds a secret (never shown).",
    );
    // Open before the list arrives: a busy placeholder, never stale text.
    const loading = render(
      <ul>
        <VersionRow
          {...rowProps(version(4, "1.4.0", { findings: { block: 0, warn: 1 } }), { findingsOpen: true })}
        />
      </ul>,
    );
    expect(text(loading)).toContain("1 warning");
    expect(from(loading, "skill-findings")).toContain('aria-busy="true"');
  });

  it("Compare defaults to stable vs newest candidate (CD-13), unified at 390", () => {
    const list = [
      version(3, "1.3.0", { labels: ["stable"] }),
      version(4, "1.4.0", { labels: ["candidate"] }),
      version(5, "1.5.0", { labels: ["candidate"] }),
      version(2, "1.2.0"),
    ];
    expect(defaultComparePair(list)).toEqual({ from: 3, to: 5 });
    // No candidate: the previous vs the newest.
    expect(
      defaultComparePair([
        version(1, "1.0.0"),
        version(3, "1.3.0", { labels: ["stable"] }),
        version(2, "1.2.0"),
      ]),
    ).toEqual({
      from: 2,
      to: 3,
    });
    expect(defaultComparePair([version(1, "1.0.0", { labels: ["stable"] })])).toBeNull();

    const compared: Array<[number, number]> = [];
    let closed = 0;
    const html = render(
      <VersionsTab
        versions={list}
        viewerId={ANA.id}
        now={NOW}
        compare={null}
        onCompare={(a, b) => compared.push([a, b])}
        onCloseCompare={() => closed++}
        rows={() => ACTS}
      />,
    );
    const fromSel = /<div data-select-value="(\d+)"><button[^>]*data-testid="skill-compare-from"/.exec(
      html,
    )?.[1];
    const toSel = /<div data-select-value="(\d+)"><button[^>]*data-testid="skill-compare-to"/.exec(html)?.[1];
    expect(list.find((v) => String(v.seq) === fromSel)?.version).toBe("1.3.0");
    expect(list.find((v) => String(v.seq) === toSel)?.version).toBe("1.5.0");
    expect(tag(html, "skill-compare-from")).toContain('aria-label="Compare from"');
    expect(tag(html, "skill-compare-to")).toContain('aria-label="Compare to"');
    press(control("skill-compare"));
    expect(compared).toEqual([[3, 5]]);
    // Rows newest first.
    expect([...html.matchAll(/data-testid="skill-version"[^>]*data-seq="(\d+)"/g)].map((m) => m[1])).toEqual([
      "5",
      "4",
      "3",
      "2",
    ]);

    // The diff: summary, status letters with words, text through MemoryDiff, binaries, Close.
    const diff = SkillDiffView.parse({
      from: { seq: 3, version: "1.3.0" },
      to: { seq: 5, version: "1.5.0" },
      files: [
        { path: "SKILL.md", status: "modified", kind: "text", before: "a\n", after: "b\n" },
        { path: "assets/logo.png", status: "added", kind: "binary", bytesBefore: 1024, bytesAfter: 2048 },
      ],
      added: 1,
      modified: 1,
      removed: 0,
    });
    const open = render(
      <VersionsTab
        versions={list}
        viewerId={ANA.id}
        now={NOW}
        compare={{ from: 3, to: 5 }}
        diff={diff}
        onCompare={noop}
        onCloseCompare={() => closed++}
        rows={() => ACTS}
      />,
    );
    const box = from(open, "skill-diff");
    expect(box).not.toBe("");
    expect(/<p[^>]*role="status"[^>]*>2 files changed · 1 added · 0 removed<\/p>/.test(box)).toBe(true);
    expect(text(box)).toMatch(/M\s*changed\s*SKILL\.md/);
    expect(text(box)).toMatch(/A\s*added\s*assets\/logo\.png/);
    expect(box).toContain('class="sr-only">changed</span>');
    const md = h.diffs.at(-1);
    expect(md).toMatchObject({
      label: "Changes in SKILL.md from 1.3.0 to 1.5.0",
      layout: "auto",
      before: { label: "1.3.0", doc: "a\n" },
      after: { label: "1.5.0", doc: "b\n" },
    });
    press(control("skill-diff-close"));
    expect(control("skill-diff-close")["aria-label"]).toBe("Close comparison");
    expect(closed).toBe(1);

    const binary = render(<VersionDiff diff={diff} selectedPath="assets/logo.png" onClose={noop} />);
    expect(text(binary)).toContain("Binary file · 1 KB → 2 KB");
    const same = render(
      <VersionDiff diff={{ ...diff, files: [], added: 0, modified: 0, removed: 0 }} onClose={noop} />,
    );
    expect(text(same)).toContain("These versions are the same.");
  });

  it("one version: no compare bar and the sentence; CompareBar reports both ends", () => {
    const html = render(
      <VersionsTab
        versions={[version(1, "1.0.0", { labels: ["stable"] })]}
        viewerId={ANA.id}
        now={NOW}
        compare={null}
        onCompare={noop}
        onCloseCompare={noop}
        rows={() => ACTS}
      />,
    );
    expect(tag(html, "skill-compare")).toBeNull();
    expect(text(html)).toContain("Each save makes a new version. You can compare them and roll back here.");

    const changes: Array<[number, number]> = [];
    h.selects = [];
    render(
      <CompareBar
        versions={[version(1, "1.0.0"), version(2, "1.1.0", { labels: ["stable"] })]}
        from={1}
        to={2}
        onChange={(a, b) => changes.push([a, b])}
        onCompare={noop}
      />,
    );
    choose(h.selects[0], "2");
    choose(h.selects[1], "1");
    expect(changes).toEqual([
      [2, 2],
      [1, 1],
    ]);
  });
});

describe("UsageTab (UI-SPEC § 2.9; D-16, U-26)", () => {
  it("Usage shows three tiles and lines, no per-person numbers", () => {
    const usage = SkillUsageView.parse({
      days: 30,
      uses: { bot: 14, work_zone: 3, ai_chat: 0 },
      installedBy: 4,
      installedOnBots: 1,
      requiredFor: 0,
    });
    const html = render(<UsageTab usage={usage} loading={false} />);
    const box = from(html, "skill-usage");
    for (const label of ["Agents", "Work Zone", "AI chats"]) expect(text(box)).toContain(label);
    expect(text(box).match(/uses in the last 30 days/g)).toHaveLength(3);
    expect(text(box)).toContain("14");
    expect(text(box)).toContain("Installed by 4 people");
    expect(text(box)).toContain("Installed on 1 bot");
    expect(text(box)).not.toContain("Required for");
    expect(text(box)).toContain("Counts only. Tandem doesn't show who used a skill.");
    expect(box).not.toContain(ANA.name);
    expect(box).not.toContain(ANA.id);

    const zero = render(
      <UsageTab
        usage={{ ...usage, uses: { bot: 0, work_zone: 0, ai_chat: 0 }, installedBy: 1, installedOnBots: 0 }}
        loading={false}
      />,
    );
    expect(text(zero)).toContain("Not used in the last 30 days.");
    expect(text(zero)).toContain("Installed by 1 person");
    expect(text(zero)).not.toContain("Installed on");

    const loading = render(<UsageTab usage={undefined} loading />);
    expect(loading).toContain('aria-busy="true"');
    expect((loading.match(/data-slot="skeleton"/g) ?? []).length).toBe(3);
  });
});

describe("AccessTab and GrantRow (UI-SPEC § 2.10; D-05, D-18, D-19, D-26)", () => {
  const MIA_GRANT = SkillGrantView.parse({
    id: id(),
    kind: "user",
    grantee: MIA,
    level: "use",
    offer: "offered",
    createdAt: ago(60),
  }) as Extract<SkillGrantView, { kind: "user" }>;
  const SALES_GRANT = SkillGrantView.parse({
    id: id(),
    kind: "unit",
    grantee: { id: SALES, name: "Sales", unitKind: "team" },
    level: "edit",
    members: 12,
    installed: 3,
    createdAt: ago(30),
  });
  const personalAccess = SkillAccessView.parse({
    scope: { kind: "personal" },
    published: null,
    grants: [MIA_GRANT, SALES_GRANT],
    rules: [],
    publishTargets: { org: false, units: [] },
    enforceTargets: { org: false, units: [] },
    reviewers: 0,
  });
  const ACCESS_ACTS = {
    onShare: noop,
    onPublish: noop,
    onRequire: noop,
    onEditRule: noop,
    onStopRule: noop,
    onArchive: noop,
    onRestore: noop,
    onDelete: noop,
    onGrantLevel: noop,
    onGrantRemove: noop,
  };
  const access = (a: SkillAccessViewType, p: Partial<AccessTabProps> = {}) =>
    render(
      <AccessTab
        access={a}
        ownerName="Ana García"
        isOwner
        archived={false}
        canShare
        canPublish
        canRequire={false}
        canArchive
        canDelete
        {...ACCESS_ACTS}
        {...p}
      />,
    );

  it("Access shows scope, grants with states, rules and the danger zone to maintainers only", () => {
    const calls: string[] = [];
    const html = access(personalAccess, {
      canPublish: false,
      onPublish: () => calls.push("publish"),
      onGrantRemove: (g) => calls.push(`remove:${g.id}`),
      onGrantLevel: (g, level) => calls.push(`level:${g.id}:${level}`),
    });
    expect(text(html)).toContain("Personal. Only you and the people you share it with can use it.");
    const publish = control("skill-publish");
    expect(publish["aria-disabled"]).toBe(true);
    expect(text(html)).toContain(
      "You can publish to teams you lead, your projects or, if you're an admin, the company.",
    );
    press(publish);
    expect(calls).toEqual([]);
    const grants = from(html, "skill-grants");
    expect(text(grants)).toContain("Mia Ruiz");
    expect(text(grants)).toContain("Offered");
    expect(text(grants)).toContain("Sales");
    expect(text(grants)).toContain("3 of 12 installed");
    expect((html.match(/data-testid="skill-grant"/g) ?? []).length).toBe(2);
    expect(html).toMatch(
      /data-testid="skill-grant"[^>]*data-state="offered"|data-state="offered"[^>]*data-testid="skill-grant"/,
    );
    expect(text(html)).toContain("2 of 50");
    expect(html).toContain('aria-label="Stop sharing with Mia Ruiz"');
    // The owner changes the level through a select per grant.
    const levelSelects = h.selects.filter((s) =>
      (s.items as Array<{ value: string }> | undefined)?.some((i) => i.value === "edit"),
    );
    expect(levelSelects).toHaveLength(2);
    choose(levelSelects[0], "edit");
    expect(calls).toEqual([`level:${MIA_GRANT.id}:edit`]);
    expect(text(html)).toContain("To require it, publish it to a team or the company first.");
    expect(tag(html, "skill-require")).toBeNull();
    // Danger zone.
    expect(tag(html, "skill-access-archive")).not.toBeNull();
    expect(tag(html, "skill-access-delete")).not.toBeNull();

    // Installed and rejected states; an editor reads the level, never changes it, and can't remove anyone.
    h.selects = [];
    h.controls.clear();
    const editor = render(
      <ul>
        <GrantRow
          grant={{ ...MIA_GRANT, offer: "installed" }}
          isOwner={false}
          onLevel={noop}
          onRemove={noop}
        />
        <GrantRow
          grant={{ ...MIA_GRANT, offer: "rejected", level: "edit" }}
          isOwner={false}
          onLevel={noop}
          onRemove={noop}
        />
      </ul>,
    );
    expect(text(editor)).toContain("Installed");
    expect(text(editor)).toContain("Rejected");
    expect(text(editor)).toContain("Can use");
    expect(text(editor)).toContain("Can edit");
    expect(h.selects).toHaveLength(0);
    expect(editor).not.toContain("Stop sharing");

    // Empty shares.
    const none = access({ ...personalAccess, grants: [] });
    expect(text(none)).toContain("Not shared. Share it to offer it to people or teams.");
  });

  it("a team skill shows its rules, Require it… and the danger zone with reasons", () => {
    const calls: string[] = [];
    const team = SkillAccessView.parse({
      scope: { kind: "team", unitId: SALES, unitName: "Sales" },
      published: { at: "2026-12-01T10:00:00.000Z", by: ANA },
      grants: [],
      rules: [
        {
          id: id(),
          target: { kind: "unit", unitId: SALES, unitName: "Sales", unitKind: "team" },
          pinned: null,
          createdAt: "2026-12-02T10:00:00.000Z",
          createdBy: ANA,
          canChange: true,
        },
        {
          id: id(),
          target: { kind: "org" },
          pinned: { seq: 2, version: "1.2.0" },
          createdAt: "2026-12-03T10:00:00.000Z",
          createdBy: MIA,
          canChange: false,
        },
      ],
      publishTargets: { org: false, units: [] },
      enforceTargets: { org: false, units: [{ id: SALES, name: "Sales", kind: "team", readable: true }] },
      reviewers: 2,
    });
    const html = access(team, {
      canShare: false,
      canRequire: true,
      canDelete: false,
      deleteReason: "scoped",
      onRequire: () => calls.push("require"),
      onEditRule: (r) => calls.push(`edit:${r.id}`),
      onStopRule: (r) => calls.push(`stop:${r.id}`),
      onDelete: () => calls.push("delete"),
    });
    expect(text(html)).toContain("Team · Sales. Published Dec 1, 2026 by Ana García.");
    expect(text(html)).toContain("Maintained by Ana García, the leads of Sales and admins.");
    expect(tag(html, "skill-grants")).toBeNull();
    const rules = [...html.matchAll(/<li[^>]*data-testid="skill-rule"[\s\S]*?<\/li>/g)].map((m) =>
      text(m[0]),
    );
    expect(rules).toHaveLength(2);
    expect(rules[0]).toContain("Required for Sales · follows stable");
    expect(rules[0]).toContain("since Dec 2, 2026 by Ana García");
    expect(rules[0]).toContain("Edit…");
    expect(rules[0]).toContain("Stop requiring…");
    expect(rules[1]).toContain("Required for the company · version 1.2.0");
    expect(rules[1]).not.toContain("Edit…");
    expect(rules[1]).not.toContain("Stop requiring…");
    press(control("skill-rule-edit"));
    press(control("skill-rule-stop"));
    press(control("skill-require"));
    expect(calls).toEqual([`edit:${team.rules[0]?.id}`, `stop:${team.rules[0]?.id}`, "require"]);
    const del = control("skill-access-delete");
    expect(del["aria-disabled"]).toBe(true);
    press(del);
    expect(calls.at(-1)).toBe("require");
    expect(text(html)).toContain("Team, company and project skills are archived, not deleted.");

    // Archived: Restore instead of Archive.
    const archived = access(team, { archived: true });
    expect(tag(archived, "skill-access-restore")).not.toBeNull();
    expect(tag(archived, "skill-access-archive")).toBeNull();

    // A company skill's maintainers line.
    const company = access({ ...team, scope: { kind: "company" }, rules: [] }, { canRequire: false });
    expect(text(company)).toContain("Maintained by Ana García and admins.");
    expect(text(company)).not.toContain("Required for");
  });

  it("the page passes no skill-tab-access for a non-maintainer", () => {
    const html = page(teamForMia({ tabs: ["overview", "files", "versions", "usage", "access"] }), MIA.id);
    expect(tag(html, "skill-tab-access")).toBeNull();
  });
});

describe("a catalog skill, published by Tandem (07.45-04; D-07, D-17, D-20)", () => {
  const PACKS = { packs: [{ id: "everyday-work", title: "Everyday work" }] };
  /** Mia's view of the catalog skill meeting-notes (a reader). */
  const catalogForMia = (over: Partial<SkillDetailViewType> = {}) =>
    personal({
      name: "meeting-notes",
      title: "Meeting notes",
      scope: { kind: "ocw" },
      owner: null,
      catalog: PACKS,
      viewer: { state: "none", channel: "stable", maintainer: false, canInstall: true },
      stable: { seq: 1, version: "1.0.0" },
      running: null,
      shown: { seq: 1, version: "1.0.0" },
      tabs: ["overview", "files", "versions", "usage"],
      acts: { share: false, publish: false, enforce: false, archive: false, delete: false },
      ...over,
    });
  /** An admin's view: maintainer, Required and Archive (never Share, Publish or Delete). */
  const catalogForAdmin = () =>
    catalogForMia({
      viewer: { state: "none", channel: "stable", maintainer: true, canInstall: true },
      tabs: ["overview", "files", "versions", "usage", "access"],
      acts: {
        share: false,
        publish: false,
        enforce: true,
        archive: true,
        delete: false,
        deleteReason: "scoped",
      },
    });
  const FULL_MENU: Partial<SkillHeaderMenu> = {
    onUpdateFromSource: noop,
    onMarkReviewed: noop,
    onArchive: noop,
    onRestore: noop,
    onDelete: noop,
  };

  it("the header shows the Tandem chip and publisher, Install, and no Share or Delete", () => {
    const html = header(catalogForMia(), FULL_MENU, MIA.id);
    expect(text(block(html, "skill-scope", "span"))).toBe("Tandem");
    expect(text(html)).toContain("by Tandem");
    expect(tag(html, "skill-install")).not.toBeNull();
    expect(tag(html, "skill-share")).toBeNull();
    expect(tag(html, "skill-more-delete")).toBeNull();
    expect(tag(html, "skill-more-archive")).toBeNull();
    expect(tag(html, "skill-more-export")).not.toBeNull();
  });

  it("an admin keeps Archive and gets no Share, Delete or Update from source", () => {
    const html = header(catalogForAdmin(), FULL_MENU, ANA.id);
    expect(text(block(html, "skill-scope", "span"))).toBe("Tandem");
    expect(text(html)).toContain("by Tandem");
    expect(tag(html, "skill-more-archive")).not.toBeNull();
    expect(tag(html, "skill-share")).toBeNull();
    expect(tag(html, "skill-more-delete")).toBeNull();
    expect(tag(html, "skill-more-update-source")).toBeNull();
    // An archived catalog skill offers Restore to its maintainers.
    h.rows = [];
    const archived = header({ ...catalogForAdmin(), archived: true }, FULL_MENU, ANA.id);
    expect(tag(archived, "skill-more-restore")).not.toBeNull();
  });

  it("the Files tab of a catalog skill is a read-only viewer, whatever canEdit says", () => {
    h.selects = [];
    const html = render(
      <FilesTab
        title="Meeting notes"
        tree={SkillFileTreeView.parse({ source: { kind: "working", baseSeq: 1 }, files: [file("SKILL.md")] })}
        versions={[
          version(1, "1.0.0", { labels: ["stable"], origin: "catalog", author: { user: null, agent: null } }),
        ]}
        selectedVersion="working"
        workingCopy={{ changed: 2 }}
        canEdit
        readOnly
        selectedPath="SKILL.md"
        onVersion={noop}
        onOpen={noop}
        toolbarActions={
          <button type="button" data-testid="skill-new-file">
            New file
          </button>
        }
        renderViewer={(path) => <section data-testid="viewer">{`viewing ${path}`}</section>}
      />,
    );
    expect(tag(html, "skill-new-file")).toBeNull();
    expect(text(html)).not.toContain("Editing from");
    expect(labelsOf(h.selects.at(-1))).toEqual(["1.0.0 · Stable"]);
    expect(text(html)).toContain("viewing SKILL.md");
  });

  it("a catalog version row reads Tandem as its author", () => {
    const v = version(1, "1.0.0", {
      labels: ["stable"],
      origin: "catalog",
      author: { user: null, agent: null },
      changelog: null,
    });
    const html = render(
      <ul>
        <VersionRow
          v={v}
          viewerId={ANA.id}
          now={NOW}
          isFirst
          canPromote={false}
          canRollback={false}
          canReview={false}
          canPin={false}
          canMarkReviewed={false}
          onPromote={noop}
          onRollback={noop}
          onReview={noop}
          onPin={noop}
          onMarkReviewed={noop}
          onViewFiles={noop}
          onDownload={noop}
          findingsOpen={false}
          onToggleFindings={noop}
          onCompareWithStable={noop}
        />
      </ul>,
    );
    expect(text(html)).toContain("Tandem · 1 h ago · from the Tandem catalog");
  });

  it("a catalog skill hidden by the person's or the company's own skill reads Hidden by «title»", () => {
    const html = render(
      <HiddenByLine winner={{ id: SKILL, title: "Our meeting notes" }} reason="replaced_by_own" />,
    );
    expect(flat(html)).toBe("Hidden by «Our meeting notes»");
    // The other reasons keep their words.
    const other = render(<HiddenByLine winner={{ id: SKILL, title: "Notes" }} reason="more_recent" />);
    expect(flat(other)).toBe("Hidden by «Notes» (installed more recently)");
  });

  it("the Access tab of a catalog skill names Tandem and offers no Delete", () => {
    const html = render(
      <AccessTab
        access={SkillAccessView.parse({
          scope: { kind: "ocw" },
          published: null,
          grants: [],
          rules: [],
          publishTargets: { org: false, units: [] },
          enforceTargets: { org: true, units: [] },
          reviewers: 0,
        })}
        ownerName="Tandem"
        isOwner={false}
        archived={false}
        canShare={false}
        canPublish={false}
        canRequire
        canArchive
        canDelete={false}
        deleteReason="scoped"
        onShare={noop}
        onPublish={noop}
        onRequire={noop}
        onEditRule={noop}
        onStopRule={noop}
        onArchive={noop}
        onRestore={noop}
        onDelete={noop}
        onGrantLevel={noop}
        onGrantRemove={noop}
      />,
    );
    expect(text(html)).toContain("Tandem.");
    expect(text(html)).toContain("Published by Tandem. Admins can require it or archive it.");
    expect(tag(html, "skill-access-archive")).not.toBeNull();
    expect(tag(html, "skill-access-delete")).toBeNull();
    expect(tag(html, "skill-publish")).toBeNull();
  });
});
