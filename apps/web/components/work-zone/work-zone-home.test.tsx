import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

const { WorkZoneHomeEmpty, homeState } = await import("./work-zone-home");

/**
 * The Work Zone home when the viewer has nothing to open yet (07.22-32, D-01, D-02, D-12, UI-SPEC § 9): creating a
 * project is offered to every member who may create, and no state shows a console command (T-07.22-32-02).
 */

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
const noop = () => undefined;
const base = { hasDevice: true, hasProject: false, hasSessions: false, canCreate: true, canPair: false };

describe("homeState", () => {
  it("no device: Connect your computer for viewers who may pair, else No computer is ready yet", () => {
    expect(homeState({ ...base, hasDevice: false, canPair: true })).toBe("connect");
    expect(homeState({ ...base, hasDevice: false, canPair: false })).toBe("no-computer");
    expect(homeState({ ...base, hasDevice: false, canPair: false, canCreate: false })).toBe("no-computer");
  });

  it("devices but no folder: Create your first project when the viewer may create, else No folders yet", () => {
    expect(homeState(base)).toBe("create-first");
    expect(homeState({ ...base, canPair: true })).toBe("create-first");
    expect(homeState({ ...base, canCreate: false })).toBe("no-folders");
  });

  it("a folder: the first session, then the recent sessions", () => {
    expect(homeState({ ...base, hasProject: true })).toBe("first-session");
    expect(homeState({ ...base, hasProject: true, hasSessions: true })).toBe("sessions");
  });
});

describe("WorkZoneHomeEmpty (UI-SPEC § 9)", () => {
  const render = (state: Parameters<typeof WorkZoneHomeEmpty>[0]["state"]) =>
    renderToStaticMarkup(<WorkZoneHomeEmpty state={state} onCreateProject={noop} onNewSession={noop} />);

  it("Create your first project opens the one dialog (create-first-project)", () => {
    const out = render("create-first");
    expect(text(out)).toContain("Create your first project");
    expect(text(out)).toContain(
      "A project is a shared folder for your team's work. We set it up on a computer for you.",
    );
    expect(out).toMatch(/<button[^>]*data-testid="create-first-project"[^>]*>.*Create project<\/button>/);
    expect(out).not.toContain("Manage devices");
    expect(out).not.toContain("/settings/devices");
  });

  it("a member who may not create reads who to ask, with no button", () => {
    const out = render("no-folders");
    expect(text(out)).toContain("No folders yet");
    expect(text(out)).toContain("Ask your team lead to add you to a project.");
    expect(out).not.toContain("<button");
    expect(out).not.toContain("<a ");
  });

  it("a standard member with no computer and no right to pair: No computer is ready yet, no button", () => {
    const out = render("no-computer");
    expect(text(out)).toContain("No computer is ready yet");
    expect(text(out)).toContain("Ask an admin to connect a server for your team.");
    expect(out).not.toContain("<button");
    expect(out).not.toContain("<a ");
  });

  it("a viewer who may pair keeps Connect your computer", () => {
    const out = render("connect");
    expect(text(out)).toContain("Connect your computer");
    expect(out).toContain('href="/settings/devices?add=1"');
    expect(out).toContain('data-testid="connect-device"');
  });

  it("the first session keeps its New session button", () => {
    const out = render("first-session");
    expect(text(out)).toContain("Start your first session");
    expect(out).toContain('data-testid="new-session-empty"');
  });

  it("no state shows a console command", () => {
    for (const state of ["connect", "no-computer", "create-first", "no-folders", "first-session"] as const) {
      const out = render(state);
      expect(out, state).not.toContain("ocw-runtime");
      expect(out, state).not.toContain("<code");
    }
  });
});
