import { type BotSkillCandidate, BotSkillsView } from "@ocw/contracts";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BotSkillsSection, type BotSkillsSectionProps } from "./bot-skills-section";
import { InstallOnBotDialog, type InstallOnBotDialogProps } from "./install-on-bot-dialog";

/**
 * 07.27-24 Task 3 (D-17, D-22, U-19, U-33; UI-SPEC § 9): a bot's Skills section and the Install a skill dialog,
 * rendered to static markup in node. Buttons and Selects are recorded with their props so a test runs what a press or
 * a pick runs; the dialog renders in place. Plan 35 mounts both in `BotDetailSheet` and wires the routes.
 */

type Recorded = Record<string, unknown>;

const h = vi.hoisted(() => ({
  controls: new Map<string, Record<string, unknown>>(),
  selects: [] as Record<string, unknown>[],
}));

vi.mock("@/components/ui/button", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/button")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Button: (props: Parameters<typeof actual.Button>[0]) => {
      const p = props as Recorded;
      const key = p["aria-label"] ?? p["data-testid"];
      if (typeof key === "string") h.controls.set(key, p);
      return createElement(actual.Button, props);
    },
  };
});
vi.mock("@/components/ui/select", async () => {
  const { createElement } = await import("react");
  return {
    Select: (props: Recorded & { children: ReactNode }) => {
      h.selects.push(props);
      return createElement("div", { "data-select-value": props.value as string }, props.children);
    },
    SelectTrigger: (props: Recorded) =>
      createElement("button", {
        type: "button",
        "data-testid": props["data-testid"],
        "aria-label": props["aria-label"],
      }),
    SelectContent: ({ children }: { children: ReactNode }) => createElement("div", null, children),
    SelectItem: ({ children, value }: { children: ReactNode; value: string }) =>
      createElement("div", { "data-item": value }, children),
  };
});
vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/dialog")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    Dialog: (props: { open: boolean; children: ReactNode }) =>
      props.open ? createElement("div", { "data-dialog-open": "true" }, props.children) : null,
    DialogContent: ({ children, ...p }: Record<string, unknown> & { children: ReactNode }) =>
      createElement(
        "div",
        { role: "dialog", "data-testid": p["data-testid"], class: p.className as string },
        children,
      ),
    DialogTitle: ({ children }: { children: ReactNode }) => createElement("h2", null, children),
    DialogDescription: ({ children }: { children: ReactNode }) => createElement("p", null, children),
  };
});

beforeEach(() => {
  h.controls.clear();
  h.selects.length = 0;
});

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

function control(key: string): Recorded {
  const props = h.controls.get(key);
  if (!props) throw new Error(`no control recorded as ${key}`);
  return props;
}

const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;

function teamView(over: Partial<BotSkillsView> = {}): BotSkillsView {
  return BotSkillsView.parse({
    agentId: id(1),
    personal: false,
    canConfigure: true,
    required: [
      {
        skillId: id(10),
        name: "expense-policy",
        title: "Expense policy",
        scope: { kind: "team", unitId: id(20), unitName: "Finance" },
        requiredBy: { kind: "unit", unitId: id(20), unitName: "Finance" },
      },
      {
        skillId: id(11),
        name: "security-basics",
        title: "Security basics",
        scope: { kind: "company" },
        requiredBy: { kind: "org" },
      },
    ],
    installed: [
      {
        skillId: id(12),
        name: "brand-voice",
        title: "Brand voice",
        scope: { kind: "company" },
        channel: "stable",
        pinnedVersion: null,
        archived: false,
      },
      {
        skillId: id(13),
        name: "invoice-check",
        title: "Invoice check",
        scope: { kind: "team", unitId: id(20), unitName: "Finance" },
        channel: "stable",
        pinnedVersion: { seq: 3, version: "1.2.0" },
        archived: false,
      },
    ],
    installedCount: 2,
    ...over,
  });
}

function section(over: Partial<BotSkillsSectionProps> = {}) {
  const props: BotSkillsSectionProps = {
    agentName: "Finanzas",
    view: teamView(),
    state: "ready",
    busySkillId: null,
    onInstallOpen: vi.fn(),
    onRemove: vi.fn(),
    onChannel: vi.fn(),
    onRetry: vi.fn(),
    ...over,
  };
  return { props, html: renderToStaticMarkup(<BotSkillsSection {...props} />) };
}

describe("BotSkillsSection (§ 9, U-19, U-33)", () => {
  it("a team bot lists Required and Installed with the version Select, Remove and Install a skill…", () => {
    const { html, props } = section();
    expect(html).toContain('data-testid="bot-skills-section"');
    const required = html.match(/data-testid="bot-skills-required"[\s\S]*?<\/ul>/)?.[0] ?? "";
    expect(text(required)).toContain("Expense policy");
    expect(text(required)).toContain("Required by Finance");
    expect(text(required)).toContain("Required by the company");
    expect(required).toContain("lucide-lock");
    expect(required).not.toContain("<button");

    const installed = html.match(/data-testid="bot-skills-installed"[\s\S]*$/)?.[0] ?? "";
    expect(text(installed)).toContain("Installed on Finanzas");
    expect(text(installed)).toContain("2 of 50");
    expect(html.match(/data-testid="bot-skill-row"/g)).toHaveLength(2);
    expect(html).toContain('data-testid="skill-scope"');
    expect(text(html)).toContain("Brand voice");

    // The version Select: Stable / Try new versions / Pin {v}, its words Stable / New versions / Pinned {v}.
    expect(h.selects).toHaveLength(2);
    type SelectProps = Recorded & { items: { value: string; label: string }[] };
    const brand = h.selects[0] as SelectProps;
    const invoice = h.selects[1] as SelectProps;
    expect(brand.value).toBe("stable");
    expect(brand.items.map((i) => i.label)).toEqual(["Stable", "New versions"]);
    expect(invoice.value).toBe("pin:3");
    expect(invoice.items.map((i) => i.label)).toEqual(["Stable", "New versions", "Pinned 1.2.0"]);
    expect(text(html)).toContain("Try new versions");
    expect(text(html)).toContain("Pin 1.2.0");

    (brand.onValueChange as (v: string) => void)("candidate");
    expect(props.onChannel).toHaveBeenCalledWith(id(12), "candidate");
    (invoice.onValueChange as (v: string) => void)("stable");
    expect(props.onChannel).toHaveBeenCalledWith(id(13), "stable");
    // Picking what is already in effect does nothing.
    (brand.onValueChange as (v: string) => void)("stable");
    expect(props.onChannel).toHaveBeenCalledTimes(2);

    const remove = control("Remove Brand voice from Finanzas");
    (remove.onClick as () => void)();
    expect(props.onRemove).toHaveBeenCalledWith(id(12));

    expect(text(html)).toContain("Install a skill…");
    (control("bot-skills-install").onClick as () => void)();
    expect(props.onInstallOpen).toHaveBeenCalled();
  });

  it("offers Pin {v} for the version a row runs when the caller knows it, and pins it", () => {
    const { props } = section({ runningVersions: { [id(12)]: { seq: 5, version: "2.0.1" } } });
    const brand = h.selects[0] as Recorded & { items: { value: string; label: string }[] };
    expect(brand.items.map((i) => i.label)).toEqual(["Stable", "New versions", "Pinned 2.0.1"]);
    (brand.onValueChange as (v: string) => void)("pin:5");
    expect(props.onChannel).toHaveBeenCalledWith(id(12), { pin: { seq: 5, version: "2.0.1" } });
  });

  it("a reader without bot.configure sees the same lists read only", () => {
    const { html } = section({ view: teamView({ canConfigure: false }) });
    expect(html).toContain('data-testid="bot-skills-required"');
    expect(html.match(/data-testid="bot-skill-row"/g)).toHaveLength(2);
    expect(h.selects).toHaveLength(0);
    expect(h.controls.has("Remove Brand voice from Finanzas")).toBe(false);
    expect(html).not.toContain('data-testid="bot-skills-install"');
    // The version still reads as words.
    expect(text(html)).toContain("Pinned 1.2.0");
  });

  it("a busy row disables its Select and its Remove", () => {
    section({ busySkillId: id(12) });
    expect((h.selects[0] as Recorded).disabled).toBe(true);
    expect((h.selects[1] as Recorded).disabled).toBe(false);
    expect(control("Remove Brand voice from Finanzas").disabled).toBe(true);
  });

  it("an empty installed list says required skills still apply", () => {
    const { html } = section({ view: teamView({ installed: [], installedCount: 0 }) });
    expect(text(html)).toContain("No skills installed on Finanzas. Required skills still apply.");
    expect(text(html)).toContain("0 of 50");
    expect(html).toContain('data-testid="bot-skills-install"');
  });

  it("an archived install says so", () => {
    const view = teamView();
    const installed = view.installed.map((r, i) => (i === 0 ? { ...r, archived: true } : r));
    const { html } = section({ view: { ...view, installed } });
    expect(text(html)).toContain("Archived");
  });

  it("a personal agent shows one line and a link to Skills, no list (U-33)", () => {
    const { html } = section({
      agentName: "Nova",
      view: teamView({ personal: true, inUse: 3, required: [], installed: [], installedCount: 0 }),
    });
    const personal = html.match(/data-testid="bot-skills-personal"[\s\S]*$/)?.[0] ?? "";
    expect(text(personal)).toContain("Nova uses your skills: 3 in use.");
    expect(personal).toMatch(/<a[^>]*href="\/skills"[^>]*>Manage them in Skills<\/a>/);
    expect(html).not.toContain('data-testid="bot-skills-required"');
    expect(html).not.toContain('data-testid="bot-skills-installed"');
    expect(html).not.toContain('data-testid="bot-skills-install"');
  });

  it("loading shows skeletons; an error offers Try again", () => {
    const loading = section({ view: null, state: "loading" }).html;
    expect(loading).toContain('aria-busy="true"');
    const { html, props } = section({ view: null, state: "error" });
    expect(text(html)).toContain("Couldn't load this bot's skills.");
    (control("bot-skills-retry").onClick as () => void)();
    expect(props.onRetry).toHaveBeenCalled();
  });
});

function candidate(n: number, over: Partial<BotSkillCandidate> = {}): BotSkillCandidate {
  return {
    skillId: id(100 + n),
    name: `skill-${n}`,
    title: `Skill ${n}`,
    scope: { kind: "company" },
    owner: { id: id(200), name: "Ana García" },
    canInstall: true,
    ...over,
  };
}

function dialog(over: Partial<InstallOnBotDialogProps> = {}) {
  const props: InstallOnBotDialogProps = {
    open: true,
    onOpenChange: vi.fn(),
    agentName: "Finanzas",
    candidates: [
      candidate(1),
      candidate(2, { canInstall: false, reason: "audience_too_wide" }),
      candidate(3, { scope: { kind: "personal" }, canInstall: false, reason: "personal_scope" }),
      candidate(4, { canInstall: false, reason: "outside_content" }),
      candidate(5, { canInstall: false, reason: "already_installed" }),
    ],
    query: "",
    onQuery: vi.fn(),
    busySkillId: null,
    installedIds: [],
    onInstall: vi.fn(),
    ...over,
  };
  return { props, html: renderToStaticMarkup(<InstallOnBotDialog {...props} />) };
}

describe("InstallOnBotDialog (§ 9)", () => {
  it("explains the audience, searches, and maps each refusal to its sentence", () => {
    const { html, props } = dialog();
    expect(html).toContain('data-testid="bot-skills-install-dialog"');
    expect(html).toMatch(/data-testid="bot-skills-install-dialog" class="[^"]*sm:max-w-lg/);
    expect(text(html)).toContain("Install a skill on Finanzas");
    expect(text(html)).toContain(
      "Finanzas can use it with everyone who talks to it, so it must be readable by all of them.",
    );
    expect(html).toContain('type="search"');
    expect(text(html)).toContain("by Ana García");

    expect(control("Install Skill 1 on Finanzas").disabled).toBeFalsy();
    (control("Install Skill 1 on Finanzas").onClick as () => void)();
    expect(props.onInstall).toHaveBeenCalledWith(id(101));

    for (const n of [2, 3, 4, 5]) expect(control(`Install Skill ${n} on Finanzas`).disabled).toBe(true);
    const t = text(html);
    expect(t).toContain("Not everyone who talks to Finanzas can read it.");
    expect(t).toContain("Personal skills can't be installed on a team bot.");
    expect(t).toContain("Mark it as reviewed first.");
    expect(t).toContain("Already installed.");
  });

  it("an installed row shows Installed instead of its button", () => {
    const { html } = dialog({ installedIds: [id(101)] });
    const row = html.match(new RegExp(`data-skill-id="${id(101)}"[\\s\\S]*?</li>`))?.[0] ?? "";
    expect(row).toContain("lucide-circle-check");
    expect(text(row)).toContain("Installed");
    expect(h.controls.has("Install Skill 1 on Finanzas")).toBe(false);
  });

  it("a pending install disables its button", () => {
    dialog({ busySkillId: id(101) });
    expect(control("Install Skill 1 on Finanzas").disabled).toBe(true);
  });

  it("no match reads the query; loading shows skeletons", () => {
    const empty = dialog({ candidates: [], query: "zzz" }).html;
    expect(text(empty)).toContain("No skills match “zzz”.");
    const loading = dialog({ candidates: null }).html;
    expect(loading).toContain('aria-busy="true"');
  });
});
