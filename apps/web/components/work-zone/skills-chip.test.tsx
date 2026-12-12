import { SessionSkillsView } from "@ocw/contracts";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SkillsChip, type SkillsChipProps } from "./skills-chip";

/**
 * 07.27-24 Task 3 (D-23, D-24, U-24; UI-SPEC § 12): the Work Zone footer's "{n} skills" chip and its per-viewer
 * popover, rendered to static markup in node. `ControlSurface` renders its trigger and content in place (the real one
 * is a popover on a desktop and a sheet below 640, covered by its own tests).
 */

const h = vi.hoisted(() => ({ surfaces: [] as Record<string, unknown>[], sheet: false }));

vi.mock("./control-surface", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./control-surface")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    useSheetSurface: () => h.sheet,
    ControlSurface: (p: { trigger: ReactElement; children: ReactNode; testId: string; title: string }) => {
      h.surfaces.push(p);
      return createElement(
        "div",
        null,
        p.trigger,
        createElement("div", { "data-testid": p.testId, "aria-label": p.title }, p.children),
      );
    },
  };
});

beforeEach(() => {
  h.surfaces.length = 0;
  h.sheet = false;
});

const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const id = (n: number) => `7a1e2b3c-4d5e-4f60-8a71-${n.toString(16).padStart(12, "0")}`;

function view(over: Partial<SessionSkillsView> = {}): SessionSkillsView {
  return SessionSkillsView.parse({
    state: "loaded",
    skills: [
      { id: id(1), title: "Brand voice", scope: "org", version: "1.4.0", required: true },
      { id: id(2), title: "Release notes", scope: "unit", version: "0.3.1", required: false },
      { title: "Changelog style", scope: "project", version: "2.0.0", required: false },
    ],
    hidden: 2,
    shared: false,
    deviceOwner: false,
    ...over,
  });
}

function chip(over: Partial<SkillsChipProps> = {}) {
  const props: SkillsChipProps = { view: view(), ownerName: "Ana", deviceName: "Ana's Mac", ...over };
  return renderToStaticMarkup(<SkillsChip {...props} />);
}

const triggerOf = (html: string) =>
  html.match(/<button[^>]*data-testid="session-skills-chip"[^>]*>[\s\S]*?<\/button>/)?.[0] ?? "";

describe("SkillsChip (§ 12, U-24)", () => {
  it("loaded: '{n} skills' counts what the session loaded, with the phone's icon + n and its name", () => {
    const html = chip();
    const trigger = triggerOf(html);
    expect(trigger).toContain('data-state="loaded"');
    expect(trigger).toContain('aria-label="5 skills loaded"');
    expect(trigger).toContain("lucide-puzzle");
    expect(text(trigger)).toContain("5 skills");
    // Below 640 the words hide and the number stays beside the icon.
    expect(trigger).toMatch(/<span class="[^"]*max-sm:sr-only[^"]*"> skills<\/span>|max-sm:hidden/);
    expect(trigger).toContain("max-sm:min-h-11");
  });

  it("the popover lists the viewer's readable names with scope word, version and Required, then the hidden count", () => {
    const html = chip();
    const popover = html.match(/data-testid="session-skills-popover"[\s\S]*$/)?.[0] ?? "";
    expect(popover).toContain('aria-label="Skills in this session"');
    expect(text(popover)).toContain("Skills in this session");
    // A reader's name links to the skill; a name without an id is plain text.
    expect(popover).toMatch(/<a[^>]*href="\/skills\/[^"]*0001"[^>]*>Brand voice<\/a>/);
    expect(popover).toMatch(/<a[^>]*href="\/skills\/[^"]*0002"[^>]*>Release notes<\/a>/);
    expect(popover).not.toMatch(/<a[^>]*>Changelog style<\/a>/);
    // On a phone each name link is a 44 px target (07.27-40, the e2e touch check), and still ellipsizes.
    for (const link of popover.match(/<a[^>]*href="\/skills\/[^"]*"[^>]*>/g) ?? []) {
      expect(link).toContain("max-sm:leading-11");
      expect(link).toContain("truncate");
    }
    const t = text(popover);
    expect(t).toContain("Changelog style");
    expect(t).toContain("Company");
    expect(t).toContain("Team");
    expect(t).toContain("Project");
    expect(popover).toMatch(/<span class="[^"]*font-mono[^"]*">1\.4\.0<\/span>/);
    expect(t.match(/Required/g)).toHaveLength(1);
    expect(t).toContain("and 2 more you can't see");
    expect(t).toContain("Loaded when the session started. New versions apply at the next start or resume.");
    expect(t).not.toContain("Your personal skills don't load in shared sessions.");
    // The hidden count comes from the view, never from the list.
    expect(text(chip({ view: view({ hidden: 0 }) }))).not.toContain("more you can't see");
  });

  it("a shared session adds the personal-skills line", () => {
    expect(text(chip({ view: view({ shared: true }) }))).toContain(
      "Your personal skills don't load in shared sessions.",
    );
  });

  it("one skill reads '1 skill'", () => {
    const html = chip({ view: view({ skills: [view().skills[0]!], hidden: 0 }) });
    const trigger = triggerOf(html);
    expect(trigger).toContain('aria-label="1 skill loaded"');
    expect(text(trigger)).toContain("1 skill");
  });

  it("none, no view, or nothing loaded renders no chip (N2)", () => {
    expect(chip({ view: view({ state: "none", skills: [], hidden: 0 }) })).toBe("");
    expect(chip({ view: null })).toBe("");
    expect(chip({ view: view({ skills: [], hidden: 0 }) })).toBe("");
  });

  it("an older runtime reads Skills off; the device owner gets Update the runtime", () => {
    const html = chip({ view: view({ state: "runtime_too_old", skills: [], hidden: 0, deviceOwner: true }) });
    const trigger = triggerOf(html);
    expect(trigger).toContain('data-state="off"');
    expect(trigger).toContain('aria-label="Skills off: update the runtime"');
    expect(text(trigger)).toContain("Skills off");
    const popover = html.match(/data-testid="session-skills-popover"[\s\S]*$/)?.[0] ?? "";
    expect(text(popover)).toContain("Update the runtime to use skills.");
    expect(popover).toMatch(
      /<a[^>]*data-testid="session-skills-update"[^>]*href="\/settings\/devices"[^>]*>Update the runtime<\/a>|<a[^>]*href="\/settings\/devices"[^>]*data-testid="session-skills-update"[^>]*>Update the runtime<\/a>/,
    );
  });

  it("an older runtime tells everyone else whom to ask", () => {
    const html = chip({ view: view({ state: "runtime_too_old", skills: [], hidden: 0 }) });
    const update = html.match(/data-testid="session-skills-update"[^>]*>[\s\S]*?<\/p>/)?.[0] ?? "";
    expect(text(update)).toContain("Ask Ana to update the runtime on Ana's Mac.");
    expect(html).not.toContain('href="/settings/devices"');
  });

  it("the caller's isDeviceOwner wins over the view's", () => {
    const html = chip({
      view: view({ state: "runtime_too_old", skills: [], hidden: 0, deviceOwner: false }),
      isDeviceOwner: true,
    });
    expect(html).toContain('href="/settings/devices"');
  });

  it("a pending bundle shows the list like loaded", () => {
    const html = chip({ view: view({ state: "pending" }) });
    expect(triggerOf(html)).toContain('data-state="pending"');
    expect(text(html)).toContain("Brand voice");
  });

  it("on a phone sheet the surface's own title is the heading", () => {
    h.sheet = true;
    const html = chip();
    const popover = html.match(/data-testid="session-skills-popover"[^>]*>([\s\S]*)$/)?.[1] ?? "";
    expect(text(popover).match(/Skills in this session/g) ?? []).toHaveLength(0);
    expect(h.surfaces[0]?.title).toBe("Skills in this session");
  });
});
