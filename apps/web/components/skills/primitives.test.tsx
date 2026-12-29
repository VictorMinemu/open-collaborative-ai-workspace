import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HiddenByLine } from "./hidden-by-line";
import { ScopeChip } from "./scope-chip";
import { SkillBadges } from "./skill-badges";
import { RequiredPopover, SkillStateControl, type SkillStateControlProps } from "./skill-state-control";

/**
 * 07.27-09 Task 3 (D-17, D-19, D-20, D-62; UI-SPEC § 1.4, § 2.2, § 5.2, § 5.4; S1, S4, U-5, U-6, U-29, U-34): the four
 * shared skill primitives, rendered to static markup in node. The menu, popover and tooltip surfaces render their
 * content in place (their portals render nothing on a server, the `file-action-menu.test.tsx` pattern), and each menu
 * row is recorded with its props so a test runs what choosing it runs. Real focus, the dropdown and the sheet are the
 * e2e's.
 */

const h = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown> & { testId: string; onSelect: () => void }>,
  menus: [] as Array<Record<string, unknown>>,
}));

vi.mock("@/components/ai-chat/ai-chat-header", async () => {
  const { createElement, Fragment } = await import("react");
  return {
    AiChatMenu: (p: Record<string, unknown> & { trigger?: ReactElement; children: ReactNode }) => {
      h.menus.push(p);
      return createElement(
        Fragment,
        null,
        p.trigger,
        createElement("div", { "data-menu": String(p.testId) }, p.children),
      );
    },
    AiChatMenuItem: (
      p: Record<string, unknown> & {
        testId: string;
        onSelect: () => void;
        icon?: ReactNode;
        description?: string | null;
        trailing?: ReactNode;
        children: ReactNode;
      },
    ) => {
      h.rows.push(p);
      return createElement(
        "button",
        { "data-testid": p.testId, "data-surface-item": "" },
        p.icon,
        p.children,
        p.description ? createElement("small", null, p.description) : null,
        p.trailing ? createElement("i", null, p.trailing) : null,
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

beforeEach(() => {
  h.rows = [];
  h.menus = [];
});

const noop = () => {};
/** The markup's text, entities decoded (React escapes `'`, `"`, `&`, `<`, `>`). */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, "")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

const BASE: SkillStateControlProps = {
  state: "none",
  title: "Supplier emails",
  channel: "stable",
  version: "1.3.0",
  candidateVersion: null,
  pinned: null,
  requiredBy: null,
  ruleVersion: null,
  isPersonal: false,
  capReached: false,
  busy: false,
  variant: "row",
  onInstall: noop,
  onChannel: noop,
  onPin: noop,
  onUnpin: noop,
  onUninstall: noop,
};
const control = (p: Partial<SkillStateControlProps> = {}) =>
  renderToStaticMarkup(<SkillStateControl {...BASE} {...p} />);
/** The opening tag of the element with `testId`. */
const tag = (html: string, testId: string) =>
  new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? null;

describe("ScopeChip", () => {
  it("ScopeChip shows 'Team · Sales' and owner", () => {
    const html = renderToStaticMarkup(
      <ScopeChip scope="team" unitName="Sales" owner={{ name: "Ana García", isViewer: false }} />,
    );
    expect(tag(html, "skill-scope")).not.toBeNull();
    expect(html).toContain("lucide-users-round");
    expect(text(html)).toContain("Team · Sales");
    expect(text(html)).toContain("by Ana García");
    const mine = renderToStaticMarkup(<ScopeChip scope="personal" owner={{ name: "Me", isViewer: true }} />);
    expect(text(mine)).toContain("Personal");
    expect(text(mine)).toContain("by you");
    expect(mine).toContain("lucide-user-round");
  });

  it("the chip's truncated words keep their descenders: the clip box is padded, the layout is not (07.27-40)", () => {
    const html = renderToStaticMarkup(<ScopeChip scope="company" />);
    // The badge is leading-none; without the padding `truncate` cuts the "y" of "Company".
    expect(html).toMatch(/<span class="truncate py-0\.5 -my-0\.5">Company<\/span>/);
  });

  it("names every scope with its icon; built-in has no owner", () => {
    const cases: Array<[Parameters<typeof ScopeChip>[0], string, string]> = [
      [{ scope: "company" }, "Company", "lucide-building-2"],
      [{ scope: "org" }, "Company", "lucide-building-2"],
      [{ scope: "project", projectName: "Atlas" }, "Project · Atlas", "lucide-folder-kanban"],
      [{ scope: "builtin", owner: { name: "Tandem", isViewer: false } }, "Built in", "lucide-package"],
    ];
    for (const [props, words, icon] of cases) {
      const html = renderToStaticMarkup(<ScopeChip {...props} />);
      expect(text(html)).toContain(words);
      expect(html).toContain(icon);
      expect(html).toContain(`data-scope="${props.scope}"`);
    }
    expect(
      text(renderToStaticMarkup(<ScopeChip scope="builtin" owner={{ name: "Tandem", isViewer: false }} />)),
    ).not.toContain("by ");
  });
});

describe("SkillStateControl", () => {
  it("every trigger is 44 px tall below 1024, on the page and in rows", () => {
    for (const variant of ["page", "row"] as const) {
      expect(tag(control({ variant }), "skill-install")).toContain("max-lg:h-11");
      expect(tag(control({ variant, state: "installed" }), "skill-installed")).toContain("max-lg:h-11");
      const required = control({ variant, state: "required", requiredBy: { kind: "company" } });
      expect(tag(required, "skill-required")).toContain("max-lg:h-11");
    }
  });

  it("SkillStateControl shows Install, the Installed menu (Stable · Try new versions · Pin this version · Uninstall), the Required lock with 'Required by Sales' and Built in", () => {
    // Not installed: one tap Install, outline in rows, default on the page.
    const row = control();
    const install = tag(row, "skill-install") ?? "";
    expect(install).not.toBe("");
    expect(text(row)).toContain("Install");
    expect(install).toContain("border-border"); // outline
    expect(install).toContain('aria-label="Install Supplier emails"');
    const page = tag(control({ variant: "page" }), "skill-install") ?? "";
    expect(page).toContain("bg-primary"); // default
    expect(page).not.toContain("aria-label");

    // Installed: the trigger and its menu.
    const installed = control({ state: "installed", candidateVersion: "1.4.0-candidate" });
    expect(tag(installed, "skill-installed")).toContain('aria-label="Supplier emails installed, options"');
    expect(text(installed)).toContain("Installed");
    expect(tag(installed, "skill-installed-menu")).not.toBeNull();
    expect(h.rows.map((r) => r.testId)).toEqual([
      "skill-channel-stable",
      "skill-channel-candidate",
      "skill-channel-pin",
      "skill-uninstall",
    ]);
    const byId = (id: string) => h.rows.find((r) => r.testId === id);
    expect(byId("skill-channel-stable")?.description).toBe("Gets each new stable version.");
    expect(byId("skill-channel-candidate")?.description).toBe("Gets candidates before everyone else.");
    expect(byId("skill-channel-pin")?.description).toBe("Stays on 1.3.0 until you change it.");
    expect(text(installed)).toContain("Stable · 1.3.0");
    expect(text(installed)).toContain("Recommended");
    expect(text(installed)).toContain("Try new versions · 1.4.0-candidate");
    expect(text(installed)).toContain("Pin this version · 1.3.0");
    expect(text(installed)).toContain("Uninstall");
    expect(h.menus[0]?.title).toBe("Supplier emails");
  });

  it("the Installed menu only fires the callbacks it is given (the server decides)", () => {
    const calls: string[] = [];
    control({
      state: "installed",
      candidateVersion: "1.4.0-candidate",
      onChannel: (c) => calls.push(`channel:${c}`),
      onPin: () => calls.push("pin"),
      onUninstall: () => calls.push("uninstall"),
    });
    for (const r of h.rows) r.onSelect();
    // Stable is already in effect: choosing it again fires nothing.
    expect(calls).toEqual(["channel:candidate", "pin", "uninstall"]);
    // Pinned, Stable follows stable again; the pin item is already in effect.
    h.rows = [];
    calls.length = 0;
    control({
      state: "installed",
      pinned: "1.2.0",
      onChannel: (c) => calls.push(`channel:${c}`),
      onPin: () => calls.push("pin"),
    });
    for (const r of h.rows.filter(
      (r) => r.testId !== "skill-uninstall" && r.testId !== "skill-channel-unpin",
    ))
      r.onSelect();
    expect(calls).toEqual(["channel:stable"]);
  });

  it("no candidate item for personal skills or without a candidate; pinned adds Unpin", () => {
    control({ state: "installed", isPersonal: true, candidateVersion: "1.4.0-candidate" });
    expect(h.rows.map((r) => r.testId)).not.toContain("skill-channel-candidate");
    h.rows = [];
    control({ state: "installed" });
    expect(h.rows.map((r) => r.testId)).not.toContain("skill-channel-candidate");
    h.rows = [];
    const calls: string[] = [];
    const pinned = control({ state: "installed", pinned: "1.2.0", onUnpin: () => calls.push("unpin") });
    expect(h.rows.map((r) => r.testId)).toEqual([
      "skill-channel-stable",
      "skill-channel-pin",
      "skill-channel-unpin",
      "skill-uninstall",
    ]);
    expect(text(pinned)).toContain("Pinned · 1.2.0");
    expect(h.rows.find((r) => r.testId === "skill-channel-pin")?.description).toBe(
      "Stays on 1.2.0 until you change it.",
    );
    expect(pinned).toContain("lucide-pin-off");
    h.rows.find((r) => r.testId === "skill-channel-unpin")?.onSelect();
    expect(calls).toEqual(["unpin"]);
  });

  it("Required: the lock and its popover replace every act (S4)", () => {
    const html = control({ state: "required", requiredBy: { kind: "unit", name: "Sales" } });
    const required = tag(html, "skill-required") ?? "";
    expect(required).toContain('aria-label="Supplier emails is required, details"');
    expect(text(html)).toContain("Required");
    expect(html).toContain("lucide-lock");
    expect(tag(html, "skill-required-popover")).not.toBeNull();
    expect(text(html)).toContain("Required by Sales. It's on for you everywhere and can't be removed.");
    expect(text(html)).toContain("Version: follows stable");
    expect(text(html)).toContain("Ask a lead of Sales to change it.");
    for (const id of ["skill-install", "skill-installed", "skill-uninstall", "skill-channel-stable"]) {
      expect(html).not.toContain(`data-testid="${id}"`);
    }
    expect(h.rows).toEqual([]);
  });

  it("RequiredPopover: company words and a rule's version", () => {
    const html = renderToStaticMarkup(
      <RequiredPopover requiredBy={{ kind: "company" }} ruleVersion="1.3.0" />,
    );
    expect(tag(html, "skill-required-popover")).not.toBeNull();
    expect(text(html)).toContain("Required by the company. It's on for you everywhere and can't be removed.");
    expect(text(html)).toContain("Version: 1.3.0, set by the rule");
    expect(text(html)).toContain("Ask an admin to change it.");
  });

  it("Built in reads Always on with its tooltip; Archived reads Archived", () => {
    const builtin = control({ state: "builtin" });
    expect(text(builtin)).toContain("Always on");
    expect(text(builtin)).toContain("Built into Tandem. Every agent can read it.");
    expect(builtin).not.toContain('data-testid="skill-install"');
    const archived = control({ state: "archived" });
    expect(text(archived)).toBe("Archived");
  });

  it("a hidden skill is still installed: the Installed menu", () => {
    control({ state: "hidden" });
    expect(h.rows.map((r) => r.testId)).toContain("skill-uninstall");
  });

  it("Install pending reads Installing…; at the cap Install is aria-disabled with the reason", () => {
    expect(text(control({ busy: true }))).toContain("Installing…");
    const calls: string[] = [];
    const capped = control({ capReached: true, onInstall: () => calls.push("install") });
    const install = tag(capped, "skill-install") ?? "";
    expect(install).toContain('aria-disabled="true"');
    expect(text(capped)).toContain("You've installed 50 skills. Uninstall one to install another.");
    const describedBy = /aria-describedby="([^"]+)"/.exec(install)?.[1];
    expect(describedBy).toBeTruthy();
    expect(capped).toContain(`id="${describedBy}"`);
  });
});

describe("HiddenByLine", () => {
  it("HiddenByLine names the winner", () => {
    const html = renderToStaticMarkup(
      <HiddenByLine winner={{ id: "s-1", title: "Brand voice" }} reason="required_unit" unitName="Sales" />,
    );
    expect(tag(html, "skill-hidden-by")).not.toBeNull();
    expect(text(html)).toBe("Hidden by «Brand voice» (required by Sales)");
    expect(html).toMatch(/<a[^>]*href="\/skills\/s-1"[^>]*>Brand voice<\/a>/);
    expect(
      text(renderToStaticMarkup(<HiddenByLine winner={{ id: "s", title: "X" }} reason="more_recent" />)),
    ).toBe("Hidden by «X» (installed more recently)");
    expect(
      text(renderToStaticMarkup(<HiddenByLine winner={{ id: "s", title: "X" }} reason="required_company" />)),
    ).toBe("Hidden by «X» (required by the company)");
  });

  it("the winner's link is underlined (not told by color alone) and a 44 px target below 1024", () => {
    const html = renderToStaticMarkup(
      <HiddenByLine winner={{ id: "s-1", title: "Q" }} reason="more_recent" />,
    );
    const cls = /<a[^>]*class="([^"]*)"/.exec(html)?.[1]?.split(/\s+/) ?? [];
    // axe link-in-text-block: the link differs from the muted sentence by more than color.
    expect(cls).toContain("underline");
    // A one-letter title still gets a 44 × 44 hit area on touch widths (an absolutely positioned ::after).
    expect(cls).toEqual(
      expect.arrayContaining(["max-lg:after:absolute", "max-lg:after:-inset-x-5", "max-lg:after:-inset-y-4"]),
    );
  });
});

describe("SkillBadges", () => {
  const NONE = {
    outside: false,
    warnings: 0,
    archived: false,
    hidden: false,
    followsCandidates: false,
    pinnedVersion: null,
  };

  it("renders nothing when every flag is false (U-29)", () => {
    expect(renderToStaticMarkup(<SkillBadges {...NONE} />)).toBe("");
  });

  it("shows each badge that is true", () => {
    const html = renderToStaticMarkup(
      <SkillBadges outside warnings={3} archived hidden followsCandidates pinnedVersion="1.3.0" />,
    );
    for (const words of [
      "Outside content",
      "3 warnings",
      "Archived",
      "Hidden",
      "Trying new versions",
      "Pinned 1.3.0",
    ]) {
      expect(text(html)).toContain(words);
    }
    expect(html).toContain("lucide-triangle-alert");
    expect(html).toContain("lucide-shield-alert");
    expect(html).toContain("lucide-flask-conical");
    expect(html).toContain("lucide-pin");
    expect(text(renderToStaticMarkup(<SkillBadges {...NONE} warnings={1} />))).toBe("1 warning");
  });
});

describe("the word is Required, never Mandatory (U-34)", () => {
  it("no markup contains Mandatory", () => {
    const all = [
      control(),
      control({ state: "installed", candidateVersion: "1.4.0" }),
      control({ state: "required", requiredBy: { kind: "unit", name: "Sales" } }),
      control({ state: "required", requiredBy: { kind: "company" }, ruleVersion: "1.0.0" }),
      control({ state: "builtin" }),
      renderToStaticMarkup(
        <HiddenByLine winner={{ id: "s", title: "X" }} reason="required_unit" unitName="S" />,
      ),
      renderToStaticMarkup(<ScopeChip scope="company" />),
      renderToStaticMarkup(
        <SkillBadges outside warnings={2} archived hidden followsCandidates pinnedVersion="1.0.0" />,
      ),
    ];
    for (const html of all) expect(html.toLowerCase()).not.toContain("mandatory");
  });
});
