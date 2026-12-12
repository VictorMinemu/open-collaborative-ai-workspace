import {
  type BuiltinSkillView,
  SkillDetailView,
  type SkillDetailView as SkillDetailViewType,
} from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OverviewTab, skillLinkResolver } from "./overview-tab";
import { factsOf, SkillFacts } from "./skill-facts";
import { SkillHeader, type SkillHeaderMenu, skillAge, stateControlOf } from "./skill-header";
import { SkillPage } from "./skill-page";
import { SkillStrips, type SkillStripsProps, stripsOf } from "./skill-strips";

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
  title: "About OCW",
  description: "What OCW is and how its parts fit together.",
  body: "# About OCW\n\nOCW is a workspace.",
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
