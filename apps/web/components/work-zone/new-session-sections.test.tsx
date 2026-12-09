import type { Project } from "@ocw/contracts";
import type { KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { groupRepos } from "@/lib/new-session-groups";
import {
  AddServerLink,
  onRadioGroupKeyDown,
  ProjectList,
  ProjectsLoading,
  RowCheck,
  radioRowClass,
  TOUCH,
} from "./new-session-sections";

/**
 * The New session dialog's Project step (owner feedback 2026-11-06, "the panel is chaos"): one bordered list with the
 * team project, the hidden link and Personal by device as headed groups; a skeleton while the list loads.
 */

const PORTAL = {
  id: "01a11635-d6e7-7c87-9f17-0000000000e1",
  name: "Customer portal",
  defaultVisibility: "project" as const,
};
const repo = (n: string, over: Partial<Project> = {}): Project => ({
  id: `01a11635-d6e7-7c87-9f17-0000000000${n}`,
  deviceId: "01a11635-d6e7-7c87-9f17-0000000000c1",
  deviceName: "Ana's MacBook",
  deviceOnline: true,
  name: `repo-${n}`,
  gitRemote: null,
  defaultBranch: "main",
  available: true,
  createdAt: "2026-10-22T10:00:00Z",
  teamProject: null,
  ...over,
});
const web = repo("b1", { teamProject: PORTAL, name: "portal-web" });
const api = repo("b2", {
  teamProject: PORTAL,
  name: "portal-api",
  deviceName: "build-01",
  deviceOnline: false,
});
const payroll = repo("b3", { teamProjectHidden: true, name: "payroll" });
const scratch = repo("b4", { name: "scratch" });

const html = (selectedId: string | null, list: Project[] = [web, api, payroll, scratch]) =>
  renderToStaticMarkup(<ProjectList groups={groupRepos(list)} selectedId={selectedId} onSelect={() => {}} />);

/** The attributes of the radio whose markup contains `text`. */
function radio(markup: string, text: string): string {
  const parts = markup.split('role="radio"');
  const i = parts.findIndex((p, k) => k > 0 && p.includes(text));
  return i > 0 ? (parts[i]?.split(">")[0] ?? "") : "";
}

describe("ProjectList", () => {
  it("groups the team project first, then the hidden link, then Personal by device", () => {
    const out = html(web.id);
    expect(out).toContain('role="radiogroup" aria-label="Project"');
    expect(out).toContain(`data-testid="project-group-${PORTAL.id}"`);
    expect(out).toContain("Customer portal");
    expect(out).toContain("· Team project");
    expect(out).toContain('data-testid="project-group-hidden"');
    expect(out).toContain("Linked to a project you can&#x27;t open");
    expect(out).toMatch(/data-testid="project-group-personal"[^>]*>Personal</);
    expect(out.indexOf(PORTAL.name)).toBeLessThan(out.indexOf("payroll"));
    expect(out.indexOf("payroll")).toBeLessThan(out.indexOf("scratch"));
  });

  it("shows each team repository's device and status; a hidden one is disabled", () => {
    const out = html(web.id);
    expect(radio(out, "portal-api")).toContain('data-testid="project-option"');
    expect(out).toContain("build-01");
    expect(out).toContain("Offline");
    expect(radio(out, "payroll")).toContain('data-testid="project-option-hidden"');
    expect(radio(out, "payroll")).toContain("disabled");
  });

  it("is one tab stop: the chosen repository, else the first one that can start", () => {
    const out = html(scratch.id);
    expect(radio(out, "scratch")).toContain('aria-checked="true"');
    expect(radio(out, "scratch")).toContain('tabindex="0"');
    expect(radio(out, "portal-web")).toContain('tabindex="-1"');
    const none = html(null);
    expect(radio(none, "portal-web")).toContain('tabindex="0"');
    expect(radio(none, "scratch")).toContain('tabindex="-1"');
  });

  it("drops the Personal heading when personal repositories are all there is", () => {
    const out = html(scratch.id, [scratch]);
    expect(out).not.toContain('data-testid="project-group-personal"');
    expect(out).toContain("Ana&#x27;s MacBook");
  });
});

describe("ProjectsLoading", () => {
  it("is a busy placeholder the size of the list, never the empty state", () => {
    const out = renderToStaticMarkup(<ProjectsLoading />);
    expect(out).toContain('aria-busy="true"');
    expect(out).toContain('data-testid="new-session-projects-loading"');
    expect(out).toContain("Loading projects");
    expect(out).not.toContain("No projects");
  });
});

/**
 * 07.22 D-12 (T-07.22-31-03): no member ever sees a console command in New session. The old empty states with
 * `ocw-runtime add-project` are gone (the dialog shows the no-folder state, UI-SPEC § 1.8); the helpers that stay
 * render without one.
 */
describe("no console command in New session's building blocks", () => {
  it("the exported helpers still render, and none of them names ocw-runtime", () => {
    const out = [
      html(web.id),
      html(scratch.id, [scratch]),
      renderToStaticMarkup(<ProjectsLoading />),
      renderToStaticMarkup(<AddServerLink />),
      renderToStaticMarkup(<RowCheck checked />),
      renderToStaticMarkup(
        <button type="button" role="radio" aria-checked className={radioRowClass}>
          Option
        </button>,
      ),
    ].join("\n");
    expect(out).toContain('data-testid="new-session-add-server"');
    expect(out).toContain("Run sessions on a server");
    expect(out).toContain("new-session-projects-loading");
    expect(out).toContain('data-testid="project-option"');
    expect(radioRowClass).toContain(TOUCH);
    expect(out).not.toContain("ocw-runtime");
  });

  it("the old empty states are no longer exported", async () => {
    const sections: Record<string, unknown> = await import("./new-session-sections");
    expect(sections.ProjectsEmpty).toBeUndefined();
    expect(sections.AccountLine).toBeUndefined();
  });
});

/** Arrow keys in a radio group: the dialog's groups choose as they move; Settings' (select: false) only move focus. */
describe("onRadioGroupKeyDown", () => {
  afterEach(() => vi.unstubAllGlobals());

  function group(n: number, focused: number) {
    const radios = Array.from({ length: n }, () => ({ focus: vi.fn(), click: vi.fn() }));
    vi.stubGlobal("document", { activeElement: radios[focused] });
    const event = {
      key: "ArrowDown",
      preventDefault: vi.fn(),
      currentTarget: { querySelectorAll: () => radios },
    } as unknown as KeyboardEvent<HTMLElement>;
    return { radios, event };
  }

  it("focuses and chooses the next option by default", () => {
    const { radios, event } = group(3, 0);
    onRadioGroupKeyDown(event);
    expect(radios[1]!.focus).toHaveBeenCalledOnce();
    expect(radios[1]!.click).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("only moves focus with select: false (Space or Enter chooses, so arrowing past an option saves nothing)", () => {
    const { radios, event } = group(5, 0);
    onRadioGroupKeyDown(event, { select: false });
    expect(radios[1]!.focus).toHaveBeenCalledOnce();
    for (const r of radios) expect(r.click).not.toHaveBeenCalled();
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });
});
