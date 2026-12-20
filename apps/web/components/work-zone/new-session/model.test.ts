import type { Device, ModelControl, Project, RuntimeControls } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  afterModelPick,
  buildCreateRequest,
  chipSummary,
  deviceLabel,
  effortOptions,
  filterFolders,
  folderChipLabel,
  modelChipLabel,
  modelGroups,
  modeOptions,
  nextFocus,
  noFolderCase,
  noFolderMatchText,
  prefillFromPrefs,
  readyStatusText,
  separateCopy,
  startBlockerText,
  whereCaption,
  whereOptions,
  whereSingleNote,
} from "./model";

/**
 * The New session dialog's logic, pure (07.22-16, D-10, D-11, D-12, UI-SPEC § 1.4, § 1.7, § 1.8). Plan 31 mounts the
 * pickers on top of these helpers; the request builder is the current dialog's, field for field.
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
  device({ id: MINE, ownerUserId: ME, ownerName: "Ana Ruiz", name: "Ana's MacBook", hostKind: "desktop" }),
  device({
    id: LEO_MAC,
    name: "Leo's MacBook",
    hostKind: "desktop",
    status: "offline",
    lastSeenAt: "2026-12-08T08:00:00.000Z",
  }),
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
const notes = folder("b4", {
  name: "notes",
  deviceId: MINE,
  deviceName: "Ana's MacBook",
  git: false,
});
const hidden = folder("b5", { name: "payroll", deviceId: MINE, teamProjectHidden: true });
const folders = [spring, portalLeo, portalServer, notes, hidden];

const effort = (value: string, over: Partial<ModelControl["efforts"][number]> = {}) => ({
  value,
  available: true,
  reason: null,
  detail: null,
  description: null,
  ...over,
});
const model = (id: string, over: Partial<ModelControl> = {}): ModelControl => ({
  id,
  displayName: id === "sonnet" ? "Sonnet 5" : id === "opus" ? "Opus 5" : id,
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
const sonnet = model("sonnet", {
  isDefault: true,
  efforts: [effort("low"), effort("medium"), effort("high"), effort("max", { reason: "not_confirmed" })],
});
const opus = model("opus", { supportsAutoMode: false });
const old = model("claude-old", { displayName: "Sonnet 3", legacy: true });
const controls = (over: Partial<RuntimeControls> = {}): RuntimeControls => ({
  runtime: "claude-code",
  catalog: { runtimeVersion: "2.1.200", collectedAt: T },
  models: [
    old,
    sonnet,
    opus,
    model("hidden", { reason: "not_confirmed" }),
    model("off", { available: false }),
  ],
  otherRuntimes: [],
  permissionModes: [
    { value: "default", available: true, reason: null, detail: null },
    { value: "acceptEdits", available: true, reason: null, detail: null },
    { value: "auto", available: true, reason: null, detail: null },
    { value: "fullAccess", available: false, reason: "device_opt_in", detail: null },
    { value: "plan", available: true, reason: null, detail: null },
  ],
  fastModeCost: null,
  ...over,
});

describe("folderChipLabel", () => {
  it("names a team project by itself when the folder is its only folder", () => {
    expect(folderChipLabel(spring, folders)).toBe("Spring campaign");
  });

  it("adds the folder when the project has several", () => {
    expect(folderChipLabel(portalServer, folders)).toBe("Customer portal / web");
    expect(folderChipLabel(portalServer, [portalServer])).toBe("Customer portal");
  });

  it("names a personal folder, and a folder of a project the viewer can't open, by the folder", () => {
    expect(folderChipLabel(notes, folders)).toBe("notes");
    expect(folderChipLabel(hidden, folders)).toBe("payroll");
  });
});

describe("deviceLabel", () => {
  it("says My computer only for the viewer's own desktop device", () => {
    expect(deviceLabel(notes, devices, ME)).toBe("My computer");
    expect(deviceLabel(spring, devices, ME)).toBe("Company server");
    expect(deviceLabel(portalLeo, devices, ME)).toBe("Leo's MacBook");
    // A server the viewer owns is still named, and so is everything while the viewer is unknown.
    expect(deviceLabel(spring, devices, LEO)).toBe("Company server");
    expect(deviceLabel(notes, devices, undefined)).toBe("Ana's MacBook");
    // A device not (yet) in the list keeps the folder's device name.
    expect(deviceLabel(notes, [], ME)).toBe("Ana's MacBook");
  });

  it("ADR-0106: names each of the viewer's computers once they have more than one", () => {
    const studio = device({
      id: "01a11635-d6e7-7c87-9f17-0000000000e1",
      ownerUserId: ME,
      name: "Ana's studio",
      hostKind: "desktop",
    });
    expect(deviceLabel(notes, [...devices, studio], ME)).toBe("Ana's MacBook");
  });
});

describe("chipSummary (UI-SPEC § 1.4)", () => {
  const base = { folders, devices, meId: ME, mode: "default" as const, runtime: "claude-code" as const };

  it("prefills the four labels", () => {
    expect(chipSummary({ ...base, folder: spring, model: sonnet, effort: "high" })).toEqual({
      folder: "Spring campaign",
      where: "Company server",
      mode: "Ask first",
      model: "Sonnet 5 · High",
    });
  });

  it("says My computer, Full access, the agent for the default model and no suffix for the default effort", () => {
    expect(chipSummary({ ...base, folder: notes, mode: "fullAccess", model: null, effort: "high" })).toEqual({
      folder: "notes",
      where: "My computer",
      mode: "Full access",
      model: "Claude Code",
    });
    expect(modelChipLabel("codex", null, "default")).toBe("Codex");
    expect(modelChipLabel("claude-code", opus, "default")).toBe("Opus 5");
    expect(modelChipLabel("claude-code", sonnet, "xhigh")).toBe("Sonnet 5 · Extra High");
  });

  it("names the chips themselves before a folder is chosen", () => {
    expect(chipSummary({ ...base, folder: null, model: null, effort: "default" })).toEqual({
      folder: "Folder",
      where: "Where it runs",
      mode: "Ask first",
      model: "Claude Code",
    });
  });
});

describe("whereOptions (UI-SPEC § 1.4 Where it runs)", () => {
  it("lists the devices holding a folder of the same team project, online first", () => {
    expect(whereOptions(portalLeo, folders, devices, ME)).toEqual([
      {
        folderId: portalServer.id,
        deviceId: SERVER,
        label: "Company server",
        online: true,
        lastSeenAt: T,
        kind: "server",
        selected: false,
      },
      {
        folderId: portalLeo.id,
        deviceId: LEO_MAC,
        label: "Leo's MacBook",
        online: false,
        lastSeenAt: "2026-12-08T08:00:00.000Z",
        kind: "computer",
        selected: true,
      },
    ]);
  });

  it("one option for a personal folder or a project with one folder", () => {
    expect(whereOptions(notes, folders, devices, ME)).toEqual([
      expect.objectContaining({ folderId: notes.id, label: "My computer", kind: "computer", selected: true }),
    ]);
    expect(whereOptions(spring, folders, devices, ME)).toHaveLength(1);
  });

  it("one row per device: the folder with the same name there, else its first", () => {
    const api = folder("b6", { name: "api", teamProject: team(PORTAL) });
    const apiOnLeo = folder("b7", {
      name: "api",
      teamProject: team(PORTAL),
      deviceId: LEO_MAC,
      deviceName: "Leo's MacBook",
      deviceOnline: false,
    });
    const options = whereOptions(api, [portalServer, api, portalLeo, apiOnLeo], devices, ME);
    expect(options.map((o) => o.folderId)).toEqual([api.id, apiOnLeo.id]);
    expect(whereOptions(apiOnLeo, [portalServer, apiOnLeo], devices, ME).map((o) => o.folderId)).toEqual([
      portalServer.id,
      apiOnLeo.id,
    ]);
  });

  it("captions and the one-option note", () => {
    const now = Date.parse(T);
    expect(whereCaption({ online: true, lastSeenAt: T }, now)).toBe("Online");
    expect(whereCaption({ online: false, lastSeenAt: "2026-12-08T08:00:00.000Z" }, now)).toBe(
      "Offline · last seen 2 hours ago",
    );
    expect(whereCaption({ online: false, lastSeenAt: null }, now)).toBe("Offline");
    expect(whereSingleNote("Company server")).toBe(
      "This folder is only on Company server. To run somewhere else, create the project there.",
    );
  });
});

describe("modelGroups (UI-SPEC § 1.4 Model)", () => {
  const ready = { ready: true, note: null, tone: "muted" as const };
  const signedOut = { ready: false, note: "Not signed in on this device", tone: "muted" as const };

  it("Claude Code then Codex, only the models the device reported, legacy apart", () => {
    const groups = modelGroups({
      controls: { "claude-code": controls(), codex: undefined },
      readiness: { "claude-code": ready, codex: signedOut },
      device: "Company server",
    });
    expect(groups.map((g) => g.runtime)).toEqual(["claude-code", "codex"]);
    expect(groups[0]).toMatchObject({ label: "Claude Code", vendor: "Anthropic", state: "ready" });
    expect(groups[0]?.models.map((m) => m.id)).toEqual(["sonnet", "opus"]);
    expect(groups[0]?.legacy.map((m) => m.id)).toEqual(["claude-old"]);
    expect(groups[1]).toMatchObject({
      state: "not-ready",
      note: "Not signed in on this device",
      tone: "muted",
      models: [],
      legacy: [],
    });
  });

  it("a device with no catalog: one Default row with the note; still loading: no rows yet", () => {
    const groups = modelGroups({
      controls: { "claude-code": controls({ catalog: null, models: [] }), codex: undefined },
      readiness: { "claude-code": ready, codex: ready },
      device: "Company server",
    });
    expect(groups[0]).toMatchObject({
      state: "no-catalog",
      note: "Company server hasn't listed its models yet. Claude Code picks one.",
      models: [],
    });
    expect(groups[1]).toMatchObject({ state: "loading", models: [] });
  });

  it("efforts: only the shown and available ones; a model with efforts keeps the surface open", () => {
    expect(effortOptions(sonnet).map((e) => e.value)).toEqual(["low", "medium", "high"]);
    expect(effortOptions(opus)).toEqual([]);
    expect(effortOptions(null)).toEqual([]);
    expect(afterModelPick(sonnet)).toEqual({ keepOpen: true });
    expect(afterModelPick(opus)).toEqual({ keepOpen: false });
    expect(afterModelPick(null)).toEqual({ keepOpen: false });
  });
});

describe("modeOptions (the current dialog's rule)", () => {
  it("before the device's controls load: the modes every runtime always had", () => {
    expect(modeOptions({ controls: undefined, runtime: "claude-code", model: undefined })).toEqual([
      expect.objectContaining({ value: "default", label: "Ask first", available: true, reason: null }),
      expect.objectContaining({ value: "acceptEdits", available: true }),
      expect.objectContaining({ value: "plan", label: "Plan only", available: true }),
    ]);
  });

  it("the five plain modes in order, a refused one listed with its reason", () => {
    const options = modeOptions({ controls: controls(), runtime: "claude-code", model: sonnet });
    expect(options.map((o) => o.value)).toEqual(["default", "acceptEdits", "auto", "fullAccess", "plan"]);
    expect(options.map((o) => o.label)).toEqual([
      "Ask first",
      "Edit without asking",
      "Automatic",
      "Full access",
      "Plan only",
    ]);
    expect(options[0]?.hint).toBe("Asks before it changes files or runs commands.");
    expect(options[3]).toMatchObject({
      available: false,
      reason: "Full access is off on this device. Its owner can turn it on in the desktop app.",
    });
  });

  it("Automatic on a model that does not support it, and modes the device does not list or confirm", () => {
    const rc = controls({
      permissionModes: [
        { value: "default", available: true, reason: null, detail: null },
        { value: "auto", available: true, reason: null, detail: null },
        { value: "plan", available: true, reason: "not_confirmed", detail: null },
      ],
    });
    expect(modeOptions({ controls: rc, runtime: "claude-code", model: opus })).toEqual([
      expect.objectContaining({ value: "default", available: true }),
      expect.objectContaining({
        value: "auto",
        available: false,
        reason: "Opus 5 does not support Automatic",
      }),
    ]);
  });
});

describe("nextFocus (Permissions: arrows move focus only, WR-02)", () => {
  it("moves down, up and to the ends without wrapping", () => {
    expect(nextFocus(-1, "ArrowDown", 5)).toBe(0);
    expect(nextFocus(0, "ArrowDown", 5)).toBe(1);
    expect(nextFocus(4, "ArrowDown", 5)).toBe(4);
    expect(nextFocus(2, "ArrowUp", 5)).toBe(1);
    expect(nextFocus(0, "ArrowUp", 5)).toBe(0);
    expect(nextFocus(-1, "ArrowUp", 5)).toBe(0);
    expect(nextFocus(3, "Home", 5)).toBe(0);
    expect(nextFocus(1, "End", 5)).toBe(4);
  });

  it("ignores Enter, Space and every other key (they choose, through the button), and empty lists", () => {
    expect(nextFocus(1, "Enter", 5)).toBeNull();
    expect(nextFocus(1, " ", 5)).toBeNull();
    expect(nextFocus(1, "ArrowRight", 5)).toBeNull();
    expect(nextFocus(0, "ArrowDown", 0)).toBeNull();
  });
});

describe("prefillFromPrefs (UI-SPEC § 1.4 prefill order, R4)", () => {
  const prefs = {
    projectId: portalServer.id,
    runtime: "claude-code" as const,
    models: { "claude-code": { model: "sonnet", effort: "high" } },
  };

  it("folder: the preselect, else the last used and online, else the first online, else the first", () => {
    expect(prefillFromPrefs({ folders, target: spring.id, prefs }).folderId).toBe(spring.id);
    expect(prefillFromPrefs({ folders, target: { teamProjectId: PORTAL.id }, prefs: {} }).folderId).toBe(
      portalServer.id,
    );
    expect(prefillFromPrefs({ folders, target: undefined, prefs }).folderId).toBe(portalServer.id);
    expect(
      prefillFromPrefs({ folders, target: undefined, prefs: { projectId: portalLeo.id } }).folderId,
    ).toBe(spring.id);
    expect(prefillFromPrefs({ folders: [portalLeo, hidden], target: undefined, prefs: {} }).folderId).toBe(
      portalLeo.id,
    );
    expect(prefillFromPrefs({ folders: [hidden], target: hidden.id, prefs: {} }).folderId).toBeNull();
  });

  it("model and effort: the remembered ones when the device lists them", () => {
    expect(prefillFromPrefs({ folders, target: undefined, prefs, controls: controls() })).toMatchObject({
      runtime: "claude-code",
      model: "sonnet",
      effort: "high",
    });
    // The effort is no longer offered: the model stays, the effort is the default.
    expect(
      prefillFromPrefs({
        folders,
        target: undefined,
        prefs: { models: { "claude-code": { model: "sonnet", effort: "max" } } },
        controls: controls(),
      }),
    ).toMatchObject({ model: "sonnet", effort: "default" });
  });

  it("falls back to the defaults when the device does not list the model, or has not reported yet", () => {
    const gone = { models: { "claude-code": { model: "gone", effort: "high" } } };
    expect(prefillFromPrefs({ folders, target: undefined, prefs: gone, controls: controls() })).toMatchObject(
      {
        model: "default",
        effort: "default",
      },
    );
    expect(prefillFromPrefs({ folders, target: undefined, prefs })).toMatchObject({
      model: "default",
      effort: "default",
    });
    expect(
      prefillFromPrefs({ folders, target: undefined, prefs, controls: controls({ runtime: "codex" }) }),
    ).toMatchObject({ model: "default", effort: "default" });
    expect(prefillFromPrefs({ folders, target: undefined, prefs: {} })).toMatchObject({
      runtime: "claude-code",
      model: "default",
      effort: "default",
    });
    expect(prefillFromPrefs({ folders, target: undefined, prefs: { runtime: "codex" } }).runtime).toBe(
      "codex",
    );
  });
});

describe("startBlockerText (UI-SPEC § 1.7, in order)", () => {
  const base = {
    loading: false,
    folder: { deviceOnline: true, teamProjectHidden: false },
    device: "Company server",
    agent: "Claude Code",
    agentReady: true,
  };

  it("names the first thing missing", () => {
    expect(startBlockerText({ ...base, loading: true, folder: null })).toBe("Loading your folders…");
    expect(startBlockerText({ ...base, folder: null })).toBe("Choose a folder");
    expect(startBlockerText({ ...base, folder: { deviceOnline: true, teamProjectHidden: true } })).toBe(
      "Choose a folder",
    );
    expect(startBlockerText({ ...base, folder: { deviceOnline: false } })).toBe("Company server is offline");
    expect(startBlockerText({ ...base, agentReady: false })).toBe(
      "Claude Code isn't ready on Company server",
    );
    expect(startBlockerText({ ...base, controlsLoading: true })).toBe(
      "Loading Claude Code's options on Company server…",
    );
    expect(startBlockerText({ ...base, uploading: 2 })).toBe("Uploading 2 files…");
    expect(startBlockerText({ ...base, uploading: 1 })).toBe("Uploading 1 file…");
    expect(startBlockerText({ ...base, controlsLoading: true, agentReady: false })).toBe(
      "Claude Code isn't ready on Company server",
    );
  });

  it("is null when ready, and the status line says where it runs", () => {
    expect(startBlockerText(base)).toBeNull();
    expect(startBlockerText({ ...base, uploading: 0, controlsLoading: false })).toBeNull();
    expect(readyStatusText("My computer", "Codex")).toBe("Runs on My computer with Codex");
  });
});

describe("buildCreateRequest (the current dialog's request, field for field)", () => {
  const draft = {
    folder: portalServer,
    runtime: "claude-code" as const,
    mode: "acceptEdits" as const,
    remember: true,
    worktree: true,
    audience: {
      kind: "people" as const,
      people: [{ userId: LEO, name: "Leo Park", avatarUrl: null }],
    },
    model: "sonnet",
    effort: "high",
    prompt: "  Write the landing page  ",
  };

  it("with every choice made", () => {
    const request = buildCreateRequest(draft);
    expect(request).toStrictEqual({
      projectId: portalServer.id,
      runtime: "claude-code",
      permissionMode: "acceptEdits",
      worktree: true,
      visibility: { kind: "people", userIds: [LEO] },
      model: "sonnet",
      effort: "high",
      prompt: "Write the landing page",
    });
    expect(Object.keys(request)).toEqual([
      "projectId",
      "runtime",
      "permissionMode",
      "worktree",
      "visibility",
      "model",
      "effort",
      "prompt",
    ]);
  });

  it("with the defaults: no model, effort or prompt; a lowered mode is not remembered", () => {
    expect(
      buildCreateRequest({
        ...draft,
        remember: false,
        worktree: false,
        audience: { kind: "project" },
        model: "default",
        effort: "default",
        prompt: "   ",
      }),
    ).toStrictEqual({
      projectId: portalServer.id,
      runtime: "claude-code",
      permissionMode: "acceptEdits",
      rememberMode: false,
      worktree: false,
      visibility: { kind: "project" },
    });
  });

  it("no separate copy on a folder outside Git; no visibility while nothing is picked", () => {
    expect(
      buildCreateRequest({ ...draft, folder: notes, audience: { kind: "teams", teams: [] } }),
    ).toStrictEqual({
      projectId: notes.id,
      runtime: "claude-code",
      permissionMode: "acceptEdits",
      worktree: false,
      model: "sonnet",
      effort: "high",
      prompt: "Write the landing page",
    });
    expect(buildCreateRequest({ ...draft, audience: null })).not.toHaveProperty("visibility");
  });
});

describe("separateCopy (D-11: only for Git folders)", () => {
  it("is absent for a folder outside Git, and keeps the choice for the next Git folder", () => {
    expect(separateCopy(notes, true)).toEqual({ shown: false, checked: false });
    expect(separateCopy(portalServer, true)).toEqual({ shown: true, checked: true });
    expect(separateCopy(portalServer, false)).toEqual({ shown: true, checked: false });
    // An older device that does not say: the choice stands.
    expect(separateCopy({ git: undefined }, true)).toEqual({ shown: true, checked: true });
    expect(separateCopy(null, true)).toEqual({ shown: false, checked: false });
  });
});

describe("filterFolders (Folder surface search)", () => {
  const label = (p: Project) => deviceLabel(p, devices, ME);

  it("matches the folder, its team project and its device, accents and case ignored", () => {
    const withAccent = folder("b8", { name: "Café-menu" });
    const all = [...folders, withAccent];
    expect(filterFolders(all, "cafe", label)).toEqual([withAccent]);
    expect(filterFolders(all, "PORTAL", label)).toEqual([portalLeo, portalServer]);
    expect(filterFolders(all, "my comp", label)).toEqual([notes, hidden]);
    expect(filterFolders(all, "  ", label)).toEqual(all);
    expect(filterFolders(all, "zzz", label)).toEqual([]);
    expect(noFolderMatchText("zzz")).toBe("No folder matches “zzz”.");
  });
});

describe("noFolderCase (UI-SPEC § 1.8)", () => {
  it("create when a device can take a project or the viewer has a desktop device; else why not", () => {
    expect(noFolderCase({ canCreate: true, targets: 1, ownDesktop: false })).toBe("create");
    expect(noFolderCase({ canCreate: true, targets: 0, ownDesktop: true })).toBe("create");
    expect(noFolderCase({ canCreate: true, targets: 0, ownDesktop: false })).toBe("no-device");
    expect(noFolderCase({ canCreate: false, targets: 3, ownDesktop: true })).toBe("cannot-create");
  });
});
