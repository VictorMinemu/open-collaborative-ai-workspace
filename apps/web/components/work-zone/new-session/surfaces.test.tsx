import { type Device, Id, type ModelControl, type Project, type RuntimeControls } from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { startFromDraft } from "../new-session-dialog";
import { FolderChip, FolderSurfaceBody, openOnArrowDown } from "./folder-chip";
import { ModeChip, ModeSurfaceBody } from "./mode-chip";
import { type ModelGroup, modelGroups, modeOptions, scratchChoices, whereOptions } from "./model";
import { ModelChip, ModelSurfaceBody } from "./model-chip";
import { NoFolderState } from "./no-folder-state";
import { WhereChip, WhereSurfaceBody } from "./where-chip";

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
  it("keeps Windows folders visible and explains why only the other host can run the session", () => {
    const local = { ...notes, teamProject: team(PORTAL) };
    const hosts = [device({ id: MINE, ownerUserId: ME, hostKind: "desktop", platform: "win32" }), device({})];
    const choices = [local, portalServer, hidden];
    const html = folderBody({ folders: choices, devices: hosts, selectedId: local.id });
    expect(html).toContain("My computer · Online");
    expect(rowButton(html, local.id)).toContain('aria-disabled="true"');
    expect(rowButton(html, portalServer.id)).toContain('aria-disabled="false"');
    expect(html.match(/Windows/g)).toHaveLength(1);
    expect(html).toContain("Ask one of its leads to add you.");
    const where = renderToStaticMarkup(
      <WhereSurfaceBody
        options={whereOptions(local, choices, hosts, ME)}
        onSelect={noop}
        onSnapshot={noop}
      />,
    );
    expect(where).toMatch(new RegExp(`aria-disabled="true"[^>]*data-device-id="${MINE}"`));
    expect(where).toMatch(new RegExp(`aria-disabled="false"[^>]*data-device-id="${SERVER}"`));
    expect(where).toContain("Windows");
    expect(where).toContain("Choose a Mac or Linux device.");
    expect(where).toContain("Local folder on a server");
    expect(whereOptions(local, choices, [], ME).every((o) => !o.reason)).toBe(true);
  });

  it("keeps temporary sessions on a second host reachable when Windows is listed first", () => {
    const hosts = [device({ id: MINE, platform: "win32" }), device({})];
    const scratch = {
      live: 0,
      cap: 5,
      days: 14,
      devices: hosts.map(({ id }, i) => ({
        id,
        name: i ? "Linux host" : "Windows host",
        online: true,
        supported: true,
        full: false,
      })),
    };
    const choices = scratchChoices(scratch);
    const stuck = folderBody({ folders: choices.slice(0, 1), devices: hosts, scratch });
    expect(stuck).toMatch(/aria-disabled="true"[^>]*data-testid="folder-no-project"/);
    expect(stuck).toContain("Choose a Mac or Linux device.");
    const html = folderBody({ folders: choices, devices: hosts, scratch });
    expect(html).toContain("Temporary folder on Linux host");
    expect(html).toMatch(/aria-disabled="false"[^>]*data-testid="folder-no-project"/);
    const options = whereOptions(choices[0]!, choices, hosts, ME);
    expect(options.find((o) => o.deviceId === MINE)?.reason).toContain("Windows");
    expect(options.find((o) => o.deviceId === SERVER)?.reason).toBeFalsy();
  });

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

describe("WhereSurfaceBody and WhereChip (UI-SPEC § 1.4 Where it runs)", () => {
  const now = Date.parse(T);
  const lastSeen = [
    devices[0] as Device,
    devices[1] as Device,
    { ...(devices[2] as Device), lastSeenAt: "2026-12-08T08:00:00.000Z" },
  ];

  it("the devices holding a folder of the project, with Online / Offline · last seen", () => {
    const html = renderToStaticMarkup(
      <WhereSurfaceBody options={whereOptions(portalLeo, folders, lastSeen, ME)} onSelect={noop} now={now} />,
    );
    expect(html.match(/data-testid="where-option"/g)).toHaveLength(2);
    expect(ascending(order(html, "Company server", "Leo&#x27;s MacBook"))).toBe(true);
    expect(html).toContain(">Online<");
    expect(html).toContain("Offline · last seen 2 hours ago");
    expect(html).not.toContain("This folder is only on");
  });

  it("one option: that row, selected, and the note", () => {
    const html = renderToStaticMarkup(
      <WhereSurfaceBody options={whereOptions(notes, folders, lastSeen, ME)} onSelect={noop} now={now} />,
    );
    expect(html.match(/data-testid="where-option"/g)).toHaveLength(1);
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain(
      "This folder is only on My computer. To run somewhere else, create the project there.",
    );
  });

  it("the chip says where and whether it is online", () => {
    const html = renderToStaticMarkup(
      <WhereChip folder={notes} folders={folders} devices={devices} meId={ME} onSelect={noop} />,
    );
    expect(html).toContain('data-testid="chip-where"');
    expect(html).toContain("Where it runs: </span>My computer");
    expect(html).toContain(", Online");
    const offline = renderToStaticMarkup(
      <WhereChip
        folder={portalLeo}
        folders={folders}
        devices={devices}
        meId={ME}
        onSelect={noop}
        error="Leo's MacBook is offline"
      />,
    );
    expect(offline).toContain(", Offline");
    expect(offline).toContain("can&#x27;t start");
  });
});

const rc = (over: Partial<RuntimeControls> = {}): RuntimeControls => ({
  runtime: "claude-code",
  catalog: { runtimeVersion: "2.1.200", collectedAt: T },
  models: [],
  otherRuntimes: [],
  permissionModes: [
    { value: "default", available: true, reason: null, detail: null },
    { value: "acceptEdits", available: true, reason: null, detail: null },
    { value: "auto", available: true, reason: null, detail: null },
    { value: "fullAccess", available: false, reason: "org_policy", detail: null },
    { value: "plan", available: true, reason: null, detail: null },
  ],
  fastModeCost: null,
  ...over,
});

describe("ModeSurfaceBody and ModeChip (UI-SPEC § 1.4 Permissions)", () => {
  const options = modeOptions({ controls: rc(), runtime: "claude-code", model: undefined });

  it("the five plain modes with hints, in order; a refused one listed disabled with its reason", () => {
    const html = renderToStaticMarkup(
      <ModeSurfaceBody options={options} value="default" onSelect={noop} note={null} />,
    );
    expect(
      ascending(order(html, "Ask first", "Edit without asking", "Automatic", "Full access", "Plan only")),
    ).toBe(true);
    expect(html).toContain("Asks before it changes files or runs commands.");
    expect(html).toContain("Reads and writes a plan. Changes nothing.");
    const full = html.slice(html.lastIndexOf("<button", html.indexOf('data-value="fullAccess"')));
    expect(full.slice(0, full.indexOf(">"))).toContain('aria-disabled="true"');
    expect(full).toContain("Not allowed by your organization");
    expect(html).not.toContain("new-session-mode-note");
  });

  it("the lowered-preference note under the list", () => {
    const html = renderToStaticMarkup(
      <ModeSurfaceBody
        options={options}
        value="acceptEdits"
        onSelect={noop}
        note="Full access isn't available here, so this session starts in Edit without asking."
      />,
    );
    expect(html).toContain('data-testid="new-session-mode-note"');
    expect(html).toContain("so this session starts in Edit without asking.");
  });

  it("the chip names the mode; Full access carries the warning tone", () => {
    const ask = renderToStaticMarkup(
      <ModeChip options={options} value="default" onSelect={noop} note={null} />,
    );
    expect(ask).toContain('data-testid="chip-mode"');
    expect(ask).toContain("Permission mode: </span>Ask first");
    expect(ask).not.toContain('data-tone="warning"');
    const full = renderToStaticMarkup(
      <ModeChip options={options} value="fullAccess" onSelect={noop} note={null} />,
    );
    expect(full).toContain('data-tone="warning"');
    expect(full).toContain("Full access");
  });
});

describe("ModelSurfaceBody and ModelChip (UI-SPEC § 1.4 Model)", () => {
  const effort = (value: string) => ({
    value,
    available: true,
    reason: null,
    detail: null,
    description: null,
  });
  const model = (id: string, displayName: string, over: Partial<ModelControl> = {}): ModelControl => ({
    id,
    displayName,
    description: null,
    resolvedModel: null,
    legacy: false,
    isDefault: false,
    badge: null,
    efforts: [],
    defaultEffort: null,
    contextWindows: [],
    defaultContextWindow: null,
    fastMode: { supported: false, available: false, reason: null, detail: null },
    supportsAutoMode: true,
    available: true,
    reason: null,
    detail: null,
    ...over,
  });
  const sonnet = model("sonnet", "Sonnet 5", { efforts: [effort("low"), effort("medium"), effort("high")] });
  const opus = model("opus", "Opus 5");
  const older = model("claude-old", "Sonnet 3", { legacy: true });
  const ready = { ready: true, note: null, tone: "muted" as const };
  const groups: ModelGroup[] = modelGroups({
    controls: { "claude-code": rc({ models: [sonnet, opus, older] }), codex: undefined },
    readiness: {
      "claude-code": ready,
      codex: { ready: false, note: "Not signed in on this device", tone: "muted" },
    },
    device: "Company server",
  });
  const body = (over: Partial<Parameters<typeof ModelSurfaceBody>[0]> = {}) =>
    renderToStaticMarkup(
      <ModelSurfaceBody
        groups={groups}
        runtime="claude-code"
        model="sonnet"
        effort="high"
        onPickModel={noop}
        onPickEffort={noop}
        {...over}
      />,
    );

  it("Claude Code then Codex, the reported models, older ones folded, a not-ready agent with its note only", () => {
    const html = body();
    expect(ascending(order(html, "Claude Code", "Sonnet 5", "Opus 5", "Older models", "Codex"))).toBe(true);
    expect(html).toContain("Claude Code picks");
    expect(html).not.toContain("Sonnet 3");
    expect(body({ model: "claude-old", effort: "default" })).toContain("Sonnet 3");
    const codex = html.slice(html.indexOf("Codex"));
    expect(codex).toContain("Not signed in on this device");
    expect(codex.slice(0, codex.indexOf("How hard to think"))).not.toContain('data-testid="model-option"');
    const chosen = html.slice(html.lastIndexOf("<button", html.indexOf('data-value="sonnet"')));
    expect(chosen.slice(0, chosen.indexOf(">"))).toContain('aria-selected="true"');
  });

  it("How hard to think only when the chosen model lists efforts", () => {
    const html = body();
    expect(html).toContain("How hard to think");
    expect(html).toContain("Sonnet 5 decides");
    expect(ascending(order(html, ">Low<", ">Medium<", ">High<"))).toBe(true);
    expect(html.match(/data-testid="effort-option"/g)).toHaveLength(4);
    expect(html).toContain("Higher takes longer and uses more of your plan.");
    expect(body({ model: "opus", effort: "default" })).not.toContain("How hard to think");
    expect(body({ model: "default", effort: "default" })).not.toContain("How hard to think");
  });

  it("a device with no catalog: one Default row with the note", () => {
    const noCatalog = modelGroups({
      controls: { "claude-code": rc({ catalog: null }), codex: undefined },
      readiness: {
        "claude-code": ready,
        codex: { ready: false, note: "Not installed on this device", tone: "muted" },
      },
      device: "Company server",
    });
    const html = body({ groups: noCatalog, model: "default", effort: "default" });
    expect(html.match(/data-testid="model-option"/g)).toHaveLength(1);
    expect(html).toContain("Company server hasn&#x27;t listed its models yet. Claude Code picks one.");
  });

  it("the chip: model and effort, the agent for the default model", () => {
    const html = renderToStaticMarkup(
      <ModelChip
        groups={groups}
        runtime="claude-code"
        model="sonnet"
        effort="high"
        onPickModel={noop}
        onPickEffort={noop}
      />,
    );
    expect(html).toContain('data-testid="chip-model"');
    expect(html).toContain("Model: </span>Sonnet 5 · High");
    expect(html).toContain(", Claude Code");
    const plain = renderToStaticMarkup(
      <ModelChip
        groups={groups}
        runtime="codex"
        model="default"
        effort="default"
        onPickModel={noop}
        onPickEffort={noop}
      />,
    );
    expect(plain).toContain("Model: </span>Codex");
  });
});

describe("Model chip names the model the agent will use (07.22 polish)", () => {
  const base = {
    description: null,
    resolvedModel: null,
    legacy: false,
    badge: null,
    efforts: [],
    defaultEffort: null,
    contextWindows: [],
    defaultContextWindow: null,
    fastMode: { supported: false, available: false, reason: null, detail: null },
    supportsAutoMode: true,
    available: true,
    reason: null,
    detail: null,
  };
  const sonnet: ModelControl = { ...base, id: "sonnet", displayName: "Sonnet 5", isDefault: true };
  const opus: ModelControl = { ...base, id: "opus", displayName: "Opus 5", isDefault: false };
  const ready = { ready: true, note: null, tone: "muted" as const };
  const groups = modelGroups({
    controls: { "claude-code": rc({ models: [opus, sonnet] }), codex: undefined },
    readiness: { "claude-code": ready, codex: { ready: false, note: "Not signed in", tone: "muted" } },
    device: "Company server",
  });
  const chip = (model: string, runtime: "claude-code" | "codex" = "claude-code") =>
    renderToStaticMarkup(
      <ModelChip
        groups={groups}
        runtime={runtime}
        model={model}
        effort="default"
        onPickModel={noop}
        onPickEffort={noop}
      />,
    );

  it("shows the catalog's default model for the agent's default, the agent kept in the name and logo", () => {
    const html = chip("default");
    expect(html).toContain("Model: </span>Sonnet 5");
    expect(html).toContain(", Claude Code");
  });

  it("keeps the agent's name while its catalog names no default", () => {
    expect(chip("default", "codex")).toContain("Model: </span>Codex");
  });
});

describe("openOnArrowDown (UI-SPEC Interaction Contract: ArrowDown on a chip opens its surface)", () => {
  const key = (
    k: string,
    mods: Partial<Record<"altKey" | "ctrlKey" | "metaKey" | "shiftKey", boolean>> = {},
  ) => ({
    key: k,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    ...mods,
    preventDefault: vi.fn(),
  });

  it("opens a closed chip on ArrowDown and keeps the page from scrolling", () => {
    const open = vi.fn();
    const e = key("ArrowDown");
    openOnArrowDown(false, open)(e as never);
    expect(open).toHaveBeenCalledWith(true);
    expect(e.preventDefault).toHaveBeenCalled();
  });

  it("leaves other keys, modified arrows and an open chip alone", () => {
    const open = vi.fn();
    for (const e of [
      key("ArrowUp"),
      key("Enter"),
      key("ArrowDown", { altKey: true }),
      key("ArrowDown", { metaKey: true }),
    ])
      openOnArrowDown(false, open)(e as never);
    openOnArrowDown(true, open)(key("ArrowDown") as never);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("plain words (UI-SPEC § 8)", () => {
  it("no old word in any New session picker", () => {
    const html = [
      folderBody({ worktree: true }),
      renderToStaticMarkup(
        <ModeSurfaceBody
          options={modeOptions({ controls: rc(), runtime: "claude-code", model: undefined })}
          value="default"
          onSelect={noop}
          note={null}
        />,
      ),
    ].join("");
    // Built from parts so a grep for the old words over these files finds none (the plan's acceptance check).
    const oldWords = [
      ["Isolated", "worktree"],
      ["Current", "checkout"],
      ["Reasoning", "effort"],
      ["Super", "vised"],
    ];
    for (const parts of oldWords) expect(html).not.toContain(parts.join(parts[0] === "Super" ? "" : " "));
  });
});

describe("the first prompt when a checkout is busy", () => {
  it("preserves the chosen host, mode and ordered uploads, then opens the original intent", async () => {
    const decision = { attemptId: "a".repeat(64), choices: ["copy", "retry", "cancel"] };
    const create = vi.fn().mockResolvedValue({ id: ME, conversationId: LEO, checkoutConflict: decision });
    const upload = vi
      .fn()
      .mockResolvedValueOnce({ id: "upload-1" })
      .mockResolvedValueOnce({ id: "upload-2" });
    const prompt = vi.fn().mockResolvedValue({});
    const files = [new File(["first"], "one.txt"), new File(["second"], "two.txt")];
    const result = await startFromDraft(
      {
        folder: spring,
        runtime: "claude-code",
        mode: "plan",
        remember: true,
        worktree: false,
        audience: null,
        model: "default",
        effort: "default",
        prompt: "Use both uploads",
      },
      files,
      { create, upload, prompt },
    );
    expect(result).toEqual({ sessionId: ME, restored: false, checkoutPending: true });
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ projectId: spring.id, permissionMode: "plan" }),
    );
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty("prompt");
    expect(upload.mock.calls).toEqual([
      [LEO, files[0]],
      [LEO, files[1]],
    ]);
    const promptId = Id.parse(prompt.mock.calls[0]?.[1]?.operationId);
    expect(promptId).not.toBe(create.mock.calls[0]?.[0]?.operationId);
    expect(prompt).toHaveBeenCalledExactlyOnceWith(ME, {
      operationId: promptId,
      body: "Use both uploads",
      attachmentIds: ["upload-1", "upload-2"],
    });
  });
  it("labels a keyboard decision without exposing the attempt or making a choice on render", async () => {
    const { CheckoutChoice } = await import("../checkout-choice");
    const onChoose = vi.fn();
    const render = (copy: boolean, pending = false) =>
      renderToStaticMarkup(
        <CheckoutChoice
          offer={{
            attemptId: "d".repeat(64),
            choices: copy ? ["copy", "retry", "cancel"] : ["retry", "cancel"],
          }}
          pending={pending}
          onChoose={onChoose}
          onWait={noop}
        />,
      );
    const ready = render(true);
    expect(ready).toContain("This folder is in use");
    expect(ready).toContain("Work in a separate copy");
    expect(ready).toContain("Wait in session");
    expect(ready).toContain("Retry");
    expect(ready).toContain("Cancel request");
    expect(ready).toContain("aria-labelledby");
    expect(ready).toContain('tabindex="-1"');
    expect(ready).not.toContain("d".repeat(64));
    expect(ready).not.toContain('type="submit"');
    expect(render(false)).not.toMatch(/separate copy|branch|worktree/i);
    expect(render(true, true).match(/<button[^>]*disabled/g)).toHaveLength(4);
    expect(onChoose).not.toHaveBeenCalled();
  });
});
