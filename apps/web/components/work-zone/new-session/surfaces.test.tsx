import type { Device, Project } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FolderChip, FolderSurfaceBody } from "./folder-chip";
import { NoFolderState } from "./no-folder-state";

/**
 * The New session pickers and the no-folder state, rendered to static markup (07.22-16, UI-SPEC § 1.4, § 1.8). The
 * desktop popover renders in a portal, so each surface's body is rendered on its own; the chips render closed.
 */

const ME = "01a11635-d6e7-7c87-9f17-0000000000a1";
const LEO = "01a11635-d6e7-7c87-9f17-0000000000a2";
const SERVER = "01a11635-d6e7-7c87-9f17-0000000000c1";
const MINE = "01a11635-d6e7-7c87-9f17-0000000000c2";
const LEO_MAC = "01a11635-d6e7-7c87-9f17-0000000000c3";
const SPRING = { id: "01a11635-d6e7-7c87-9f17-0000000000e1", name: "Spring campaign" };
const PORTAL = { id: "01a11635-d6e7-7c87-9f17-0000000000e2", name: "Customer portal" };
const T = "2026-12-08T10:00:00.000Z";

const device = (over: Partial<Device>): Device => ({
  id: SERVER,
  ownerUserId: LEO,
  ownerName: "Leo Park",
  name: "Company server",
  platform: "linux",
  status: "online",
  shared: true,
  fullAccessOptIn: false,
  hostKind: "service",
  shareMaxMode: "acceptEdits",
  lastSeenAt: T,
  runtimes: [],
  daemonVersion: "1.0.0",
  projectCount: 2,
  revokedAt: null,
  createdAt: T,
  ...over,
});
const devices = [
  device({}),
  device({ id: MINE, ownerUserId: ME, name: "Ana's MacBook", hostKind: "desktop" }),
  device({ id: LEO_MAC, name: "Leo's MacBook", hostKind: "desktop", status: "offline" }),
];
const folder = (id: string, over: Partial<Project> = {}): Project => ({
  id: `01a11635-d6e7-7c87-9f17-0000000000${id}`,
  deviceId: SERVER,
  deviceName: "Company server",
  deviceOnline: true,
  name: `folder-${id}`,
  gitRemote: null,
  defaultBranch: "main",
  available: true,
  createdAt: T,
  teamProject: null,
  git: true,
  ...over,
});
const team = (p: { id: string; name: string }) => ({ ...p, defaultVisibility: "project" as const });
const spring = folder("b1", { name: "spring-campaign", teamProject: team(SPRING) });
const portalLeo = folder("b2", {
  name: "web",
  teamProject: team(PORTAL),
  deviceId: LEO_MAC,
  deviceName: "Leo's MacBook",
  deviceOnline: false,
});
const portalServer = folder("b3", { name: "web", teamProject: team(PORTAL) });
const notes = folder("b4", { name: "notes", deviceId: MINE, deviceName: "Ana's MacBook", git: false });
const hidden = folder("b5", {
  name: "payroll",
  deviceId: MINE,
  deviceName: "Ana's MacBook",
  teamProjectHidden: true,
});
const folders = [notes, spring, portalLeo, portalServer, hidden];

const noop = () => undefined;
const folderBody = (over: Partial<Parameters<typeof FolderSurfaceBody>[0]> = {}) =>
  renderToStaticMarkup(
    <FolderSurfaceBody
      folders={folders}
      devices={devices}
      meId={ME}
      selectedId={spring.id}
      onSelect={noop}
      worktree={false}
      onWorktreeChange={noop}
      canCreate
      onNewProject={noop}
      query=""
      onQueryChange={noop}
      teamNames={{ [SPRING.id]: "Marketing", [PORTAL.id]: "Web" }}
      {...over}
    />,
  );
const order = (html: string, ...texts: string[]) => texts.map((t) => html.indexOf(t));
const ascending = (xs: number[]) => xs.every((x, i) => x >= 0 && (i === 0 || x > (xs[i - 1] ?? -1)));
/** The opening tag of the row button for one folder. */
const rowButton = (html: string, id: string) => {
  const from = html.indexOf("<button", html.indexOf(`data-folder-id="${id}"`));
  return html.slice(from, html.indexOf(">", from) + 1);
};

describe("FolderSurfaceBody (UI-SPEC § 1.4 Folder)", () => {
  it("team projects by name with their team, then the can't-open group, then Personal", () => {
    const html = folderBody();
    expect(
      ascending(
        order(
          html,
          "Customer portal",
          "Spring campaign",
          "Linked to a project you can&#x27;t open",
          "Personal",
        ),
      ),
    ).toBe(true);
    expect(html).toContain("Marketing");
    expect(html).toContain("Web");
    // Inside a team project: online first.
    expect(
      ascending(order(html, `data-folder-id="${portalServer.id}"`, `data-folder-id="${portalLeo.id}"`)),
    ).toBe(true);
    // Personal last: the notes folder after the hidden one.
    expect(ascending(order(html, `data-folder-id="${hidden.id}"`, `data-folder-id="${notes.id}"`))).toBe(
      true,
    );
  });

  it("rows name their device (My computer for the viewer's own) and its status; offline rows explain, disabled", () => {
    const html = folderBody();
    expect(html.match(/data-testid="folder-option"/g)).toHaveLength(5);
    expect(html.match(/data-testid="project-option"/g)).toHaveLength(4);
    expect(html).toContain("Company server · Online");
    expect(html).toContain("My computer · Online");
    expect(rowButton(html, portalLeo.id)).toContain('aria-disabled="true"');
    expect(html).toContain("Leo&#x27;s MacBook · Offline");
    expect(rowButton(html, spring.id)).toContain('aria-selected="true"');
    expect(rowButton(html, spring.id)).toContain('aria-disabled="false"');
  });

  it("the can't-open folder is listed disabled with the existing words", () => {
    const html = folderBody();
    const tag = rowButton(html, hidden.id);
    expect(tag).toContain('data-testid="project-option-hidden"');
    expect(tag).toContain('aria-disabled="true"');
    expect(html.slice(html.indexOf(`data-folder-id="${hidden.id}"`))).toContain(
      "Ask one of its leads to add you.",
    );
  });

  it("search only above 8 folders, with the nothing-found line", () => {
    expect(folderBody()).not.toContain("Search folders");
    const many = Array.from({ length: 9 }, (_, i) => folder(`c${i}`, { name: `site-${i}` }));
    expect(folderBody({ folders: many, selectedId: null })).toContain('placeholder="Search folders"');
    const none = folderBody({ folders: many, selectedId: null, query: "zzz" });
    expect(none).toContain("No folder matches “zzz”.");
    expect(none).not.toContain('data-testid="folder-option"');
    const one = folderBody({ folders: many, selectedId: null, query: "site-3" });
    expect(one.match(/data-testid="folder-option"/g)).toHaveLength(1);
  });

  it("Work in a separate copy, with its hint, only for a Git folder; absent otherwise", () => {
    const git = folderBody({ worktree: true });
    expect(git).toContain('data-testid="separate-copy"');
    expect(git).toContain("Work in a separate copy");
    expect(git).toContain("The agent works on its own copy. The folder stays as it is until you merge.");
    expect(git).toMatch(/aria-describedby="[^"]+"/);
    const plain = folderBody({ selectedId: notes.id, worktree: true });
    expect(plain).not.toContain("separate-copy");
    expect(plain).not.toContain("Work in a separate copy");
    expect(folderBody({ selectedId: null })).not.toContain("Work in a separate copy");
  });

  it("New project is the last row, only when the viewer may create", () => {
    const html = folderBody();
    expect(html).toContain('data-testid="folder-new-project"');
    expect(html.slice(html.lastIndexOf("<button"))).toContain('data-testid="folder-new-project"');
    expect(html.indexOf("New project")).toBeGreaterThan(html.indexOf("Work in a separate copy"));
    expect(folderBody({ canCreate: false })).not.toContain("New project");
  });

  it("never uses the old words", () => {
    const html = folderBody({ worktree: true });
    expect(html).not.toMatch(/worktree|checkout|repositor/i);
  });
});

describe("FolderChip", () => {
  const chip = (over: Partial<Parameters<typeof FolderChip>[0]> = {}) =>
    renderToStaticMarkup(
      <FolderChip
        folders={folders}
        devices={devices}
        meId={ME}
        selectedId={portalServer.id}
        onSelect={noop}
        worktree={false}
        onWorktreeChange={noop}
        canCreate
        {...over}
      />,
    );

  it("names the folder, and says so when it works in a separate copy", () => {
    const html = chip();
    expect(html).toContain('data-testid="chip-folder"');
    expect(html).toContain("Folder: </span>");
    expect(html).toContain("Customer portal / web");
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain(", separate copy");
    expect(chip({ worktree: true })).toContain(", separate copy");
    // The mark follows the separate copy only on a Git folder.
    expect(chip({ worktree: true, selectedId: notes.id })).not.toContain(", separate copy");
  });

  it("an error mark says why it can't start", () => {
    expect(chip({ error: "Leo's MacBook is offline" })).toContain(
      ", can&#x27;t start: Leo&#x27;s MacBook is offline",
    );
    expect(chip()).not.toContain("can&#x27;t start");
  });
});

describe("NoFolderState (UI-SPEC § 1.8)", () => {
  const state = (kind: "create" | "no-device" | "cannot-create", canPair = true) =>
    renderToStaticMarkup(<NoFolderState case={kind} canPair={canPair} />);

  it("create: Create your first project, with Create project", () => {
    const html = state("create");
    expect(html).toContain('data-case="create"');
    expect(html).toContain("Create your first project");
    expect(html).toContain(
      "A project is a shared folder for your team&#x27;s work. We set it up on a computer for you.",
    );
    expect(html).toContain('data-testid="new-session-create-project"');
    expect(html).toContain("Create project");
    expect(html).not.toContain("Add a device");
  });

  it("no device: the way to pair only for those who may", () => {
    const html = state("no-device");
    expect(html).toContain('data-case="no-device"');
    expect(html).toContain("No computer is ready for projects yet");
    expect(html).toContain("Connect a computer, or ask an admin to turn on project creation on a server.");
    expect(html).toContain('href="/settings/devices?add=1"');
    expect(html).toContain("Add a device");
    expect(html).not.toContain("new-session-create-project");
    const cannotPair = state("no-device", false);
    expect(cannotPair).toContain("Ask an admin to turn on project creation on a server.");
    expect(cannotPair).not.toContain("Connect a computer");
    expect(cannotPair).not.toContain("Add a device");
  });

  it("cannot create: no folders yet, no action", () => {
    const html = state("cannot-create");
    expect(html).toContain('data-case="cannot-create"');
    expect(html).toContain("No folders yet");
    expect(html).toContain("Ask your team lead to add you to a project.");
    expect(html).not.toMatch(/<(button|a)\b/);
  });

  it("never a console command", () => {
    for (const kind of ["create", "no-device", "cannot-create"] as const) {
      for (const canPair of [true, false]) expect(state(kind, canPair)).not.toContain("ocw-runtime");
    }
  });
});
