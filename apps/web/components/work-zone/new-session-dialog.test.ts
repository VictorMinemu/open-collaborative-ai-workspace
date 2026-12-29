import type { Device, ModelControl, Project, RuntimeMaintenanceStatus } from "@ocw/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AttachmentQueue, QueueItem } from "@/components/chat/attachments/attachment-tray";
import { Dialog } from "@/components/ui/panel-dialog";
import { ApiRequestError } from "@/lib/api";
import { readNewSessionPrefs } from "@/lib/new-session-prefs";
import { draftInput } from "@/lib/session-visibility";
import type { Dictation } from "@/lib/use-dictation";
import { AccountProblemLine, accountProblemText } from "./new-session/account-problem-line";
import {
  type ModelGroup,
  type NewSessionDraft,
  prefillFromPrefs,
  separateCopy,
  startBlockerText,
} from "./new-session/model";
import { NoFolderState } from "./new-session/no-folder-state";
import { addLocalFiles, firstPromptRefusals, PromptBox, sendableFiles } from "./new-session/prompt-box";
import { SummaryChips } from "./new-session/summary-chips";
import {
  audienceRefusal,
  NewSessionView,
  noFolderCaseFor,
  rememberStart,
  runtimeCardState,
  startFromDraft,
  whoUpdates,
} from "./new-session-dialog";
import { AddServerLink, stepRadio } from "./new-session-sections";
import { NewSessionVisibilityLine } from "./visibility/new-session-visibility-line";

/**
 * A refused create request words the stale draft with the names the dialog showed (07.9-14, UI-SPEC Copy "Refusal
 * (inline)", D-04, D-13). The API sends entry ids only (07.9-06); the names come from the draft.
 */

const LEO = "01a11635-d6e7-7c87-9f17-0000000000a2";
const PIA = "01a11635-d6e7-7c87-9f17-0000000000a3";
const SAM = "01a11635-d6e7-7c87-9f17-0000000000a4";
const WEB = "01a11635-d6e7-7c87-9f17-0000000000d1";
const OPS = "01a11635-d6e7-7c87-9f17-0000000000d2";

const team = {
  deviceName: "Ana's MacBook",
  teamProject: {
    id: "01a11635-d6e7-7c87-9f17-0000000000e1",
    name: "Customer portal",
    defaultVisibility: "project" as const,
  },
};
const personal = { deviceName: "Ana's MacBook", teamProject: null };
const person = (userId: string, name: string) => ({ userId, name, avatarUrl: null });
const people = {
  kind: "people" as const,
  people: [person(LEO, "Leo Park"), person(PIA, "Pia Gómez"), person(SAM, "Sam Lee")],
};
const refused = (code: string, ids: string[]) =>
  new ApiRequestError(422, code, "Only people with access to the project can be chosen", { ids });

describe("audienceRefusal", () => {
  it("names the person who left the project", () => {
    expect(audienceRefusal(refused("audience_outside_project", [LEO]), people, team)).toBe(
      "Leo Park isn't in Customer portal anymore. Choose who can see it again.",
    );
  });

  it("names two, then two and a count", () => {
    expect(audienceRefusal(refused("audience_outside_project", [LEO, PIA]), people, team)).toBe(
      "Leo Park and Pia Gómez aren't in Customer portal anymore. Choose who can see it again.",
    );
    expect(audienceRefusal(refused("audience_outside_project", [LEO, PIA, SAM]), people, team)).toBe(
      "Leo Park, Pia Gómez and 1 more aren't in Customer portal anymore. Choose who can see it again.",
    );
  });

  it("on a personal repository, says who can't use the device anymore", () => {
    expect(audienceRefusal(refused("audience_outside_project", [PIA]), people, personal)).toBe(
      "Pia Gómez can't use Ana's MacBook anymore. Choose who can see it again.",
    );
  });

  it("names a team no longer assigned to the project", () => {
    const teams = {
      kind: "teams" as const,
      teams: [
        { id: WEB, name: "Web" },
        { id: OPS, name: "Ops" },
      ],
    };
    expect(audienceRefusal(refused("team_not_assigned", [OPS]), teams, team)).toBe(
      "Ops isn't assigned to Customer portal anymore. Choose who can see it again.",
    );
  });

  it("leaves every other error to the API's own message", () => {
    expect(audienceRefusal(new ApiRequestError(403, "forbidden", "No"), people, team)).toBeNull();
    expect(audienceRefusal(new Error("boom"), people, team)).toBeNull();
    expect(audienceRefusal(refused("audience_outside_project", ["unknown"]), people, team)).toBeNull();
    expect(audienceRefusal(refused("audience_outside_project", [LEO]), { kind: "project" }, team)).toBeNull();
    expect(
      audienceRefusal(new ApiRequestError(422, "audience_outside_project", "x", null), people, team),
    ).toBeNull();
  });
});

/**
 * What the dialog preselects (07.10-05, R5, D-14): a repository id keeps the 07.9 rule; a team project picks that
 * project's first online repository the viewer can start on, else its first; a hidden project's repository is never
 * preselected; a target the viewer may not use falls back to the default, never forced.
 */
describe("the folder the dialog opens on (prefillFromPrefs, 07.9 / 07.10-05 rule kept)", () => {
  const preselectedRepo = (
    available: Project[],
    target: Parameters<typeof prefillFromPrefs>[0]["target"],
    lastUsed?: string,
  ) =>
    prefillFromPrefs({ folders: available, target, prefs: lastUsed ? { projectId: lastUsed } : {} }).folderId;

  const PORTAL_ID = "01a11635-d6e7-7c87-9f17-0000000000e1";
  const BILLING_ID = "01a11635-d6e7-7c87-9f17-0000000000e2";
  const repo = (id: string, over: Partial<Project> = {}): Project => ({
    id: `01a11635-d6e7-7c87-9f17-0000000000${id}`,
    deviceId: "01a11635-d6e7-7c87-9f17-0000000000c1",
    deviceName: "Ana's MacBook",
    deviceOnline: true,
    name: `repo-${id}`,
    gitRemote: null,
    defaultBranch: "main",
    available: true,
    createdAt: "2026-10-22T10:00:00Z",
    teamProject: null,
    ...over,
  });
  const portal = { id: PORTAL_ID, name: "Customer portal", defaultVisibility: "project" as const };
  const billing = { id: BILLING_ID, name: "Billing ops", defaultVisibility: "project" as const };
  const offlinePortal = repo("b1", { teamProject: portal, deviceOnline: false });
  const onlinePortal = repo("b2", { teamProject: portal });
  const billingRepo = repo("b3", { teamProject: billing });
  const scratch = repo("b4");
  const hidden = repo("b5", { teamProjectHidden: true });

  it("without a target: the first online repository the viewer can start on, else the first", () => {
    expect(preselectedRepo([hidden, offlinePortal, scratch], undefined)).toBe(scratch.id);
    expect(preselectedRepo([hidden, offlinePortal], undefined)).toBe(offlinePortal.id);
    expect(preselectedRepo([hidden], undefined)).toBeNull();
    expect(preselectedRepo([], undefined)).toBeNull();
  });

  it("a repository id keeps today's rule; a hidden project's repository is never preselected", () => {
    expect(preselectedRepo([scratch, offlinePortal], offlinePortal.id)).toBe(offlinePortal.id);
    expect(preselectedRepo([scratch, hidden], hidden.id)).toBe(scratch.id);
    expect(preselectedRepo([scratch], "01a11635-d6e7-7c87-9f17-00000000dead")).toBe(scratch.id);
  });

  it("a team project: its first online repository, else its first", () => {
    const all = [scratch, offlinePortal, billingRepo, onlinePortal];
    expect(preselectedRepo(all, { teamProjectId: PORTAL_ID })).toBe(onlinePortal.id);
    expect(preselectedRepo([scratch, offlinePortal, billingRepo], { teamProjectId: PORTAL_ID })).toBe(
      offlinePortal.id,
    );
    expect(preselectedRepo(all, { teamProjectId: BILLING_ID })).toBe(billingRepo.id);
  });

  it("a team project with no repository the viewer can use falls back to the default", () => {
    expect(preselectedRepo([offlinePortal, scratch], { teamProjectId: BILLING_ID })).toBe(scratch.id);
    expect(preselectedRepo([hidden, scratch], { teamProjectId: PORTAL_ID })).toBe(scratch.id);
  });

  it("without a target, the repository used last when it is still online and startable", () => {
    const all = [scratch, onlinePortal, billingRepo];
    expect(preselectedRepo(all, undefined, billingRepo.id)).toBe(billingRepo.id);
    // A target always wins over the last one used.
    expect(preselectedRepo(all, { teamProjectId: PORTAL_ID }, billingRepo.id)).toBe(onlinePortal.id);
    expect(preselectedRepo(all, onlinePortal.id, billingRepo.id)).toBe(onlinePortal.id);
    // Gone, offline or hidden since: the default rule.
    expect(preselectedRepo(all, undefined, "01a11635-d6e7-7c87-9f17-00000000dead")).toBe(scratch.id);
    expect(preselectedRepo([offlinePortal, scratch], undefined, offlinePortal.id)).toBe(scratch.id);
    expect(preselectedRepo([hidden, scratch], undefined, hidden.id)).toBe(scratch.id);
  });
});

/** Why Start session is unavailable, in the footer next to the button (never a silently disabled button, § 1.7). */
describe("startBlockerText (the dialog's footer)", () => {
  const f = { deviceOnline: true, teamProjectHidden: false };
  const base = { loading: false, folder: f, device: "Ana's MacBook", agent: "Claude Code", agentReady: true };

  it("is null when everything is ready", () => {
    expect(startBlockerText(base)).toBeNull();
  });

  it("names the first thing missing, in the § 1.7 order", () => {
    expect(startBlockerText({ ...base, loading: true, folder: null })).toBe("Loading your folders…");
    expect(startBlockerText({ ...base, folder: null })).toBe("Choose a folder");
    expect(startBlockerText({ ...base, folder: { ...f, teamProjectHidden: true } })).toBe("Choose a folder");
    expect(startBlockerText({ ...base, folder: { ...f, deviceOnline: false } })).toBe(
      "Ana's MacBook is offline",
    );
    expect(startBlockerText({ ...base, agentReady: false })).toBe("Claude Code isn't ready on Ana's MacBook");
    expect(startBlockerText({ ...base, uploading: 2 })).toBe("Uploading 2 files…");
    expect(startBlockerText({ ...base, uploading: 1 })).toBe("Uploading 1 file…");
  });

  it("waits for the device's controls, so the start mode comes from its real catalog (review WR-03)", () => {
    expect(startBlockerText({ ...base, controlsLoading: true })).toBe(
      "Loading Claude Code's options on Ana's MacBook…",
    );
    expect(startBlockerText({ ...base, controlsLoading: true, agentReady: false })).toBe(
      "Claude Code isn't ready on Ana's MacBook",
    );
  });
});

/** Arrow keys move between the options of a radio group (one tab stop per group). */
describe("stepRadio", () => {
  it("moves forward and back, wrapping", () => {
    expect(stepRadio(3, 0, "ArrowDown")).toBe(1);
    expect(stepRadio(3, 0, "ArrowRight")).toBe(1);
    expect(stepRadio(3, 2, "ArrowDown")).toBe(0);
    expect(stepRadio(3, 0, "ArrowUp")).toBe(2);
    expect(stepRadio(3, 1, "ArrowLeft")).toBe(0);
  });

  it("jumps to the ends, starts at the first when nothing has focus, ignores other keys", () => {
    expect(stepRadio(4, 2, "Home")).toBe(0);
    expect(stepRadio(4, 1, "End")).toBe(3);
    expect(stepRadio(4, -1, "ArrowDown")).toBe(0);
    expect(stepRadio(4, 1, "Enter")).toBeNull();
    expect(stepRadio(0, 0, "ArrowDown")).toBeNull();
  });
});

/** 07.11-10 (D-04, PD-13): a runtime card on the chosen device follows the manifest's verdict on its version. */
describe("runtimeCardState", () => {
  const info = { id: "claude-code" as const, installed: true, version: "2.1.200", loggedIn: true };
  const ask = "ask Owen to update";

  it("shows why the sandbox is unavailable even for a pooled account or an unrelated version warning", () => {
    for (const loggedIn of [false, true]) {
      expect(
        runtimeCardState(
          { ...info, id: "codex", loggedIn, unavailable: "sandbox_unavailable" },
          "broken",
          ask,
          { source: "pool", ready: 1, strategy: "failover" },
        ),
      ).toEqual({
        ready: false,
        note: "The Codex sandbox is unavailable on this device.",
        tone: "destructive",
      });
    }
  });

  it("keeps a supported or unknown version ready with no note", () => {
    expect(runtimeCardState(info, "supported", ask)).toEqual({ ready: true, note: null, tone: "muted" });
    expect(runtimeCardState(info, undefined, ask)).toEqual({ ready: true, note: null, tone: "muted" });
    expect(runtimeCardState(info, "unknown", ask).ready).toBe(true);
  });

  it("keeps an unsupported version ready with a warning", () => {
    expect(runtimeCardState(info, "unsupported", ask)).toEqual({
      ready: true,
      note: "2.1.200 is older than supported · ask Owen to update",
      tone: "warning",
    });
  });

  it("disables a version that can't run sessions", () => {
    expect(runtimeCardState(info, "broken", ask)).toEqual({
      ready: false,
      note: "2.1.200 can't run sessions · ask Owen to update",
      tone: "destructive",
    });
  });

  it("still says why a runtime is missing or signed out first", () => {
    expect(runtimeCardState(undefined, "broken", ask).note).toBe("Not installed on this device");
    expect(runtimeCardState({ ...info, loggedIn: false }, "broken", ask).note).toBe(
      "Not signed in on this device",
    );
  });

  it("says when the device is installing the missing agent, or that it can (ADR-0134)", () => {
    const missing = (state: "idle" | "running", canUpdate = true) =>
      runtimeCardState(undefined, undefined, ask, undefined, {
        state,
        canUpdate,
      } as RuntimeMaintenanceStatus);
    expect(missing("running")).toEqual({ ready: false, note: "Installing on this device…", tone: "muted" });
    expect(missing("idle").note).toBe("Not installed on this device · install it in Settings › Devices");
    expect(missing("idle", false).note).toBe("Not installed on this device");
  });

  it("asks the owner, or points the owner to Settings › Devices", () => {
    expect(whoUpdates({ ownerUserId: LEO, ownerName: "Leo Park" }, PIA)).toBe("ask Leo Park to update");
    expect(whoUpdates({ ownerUserId: LEO, ownerName: null }, PIA)).toBe("ask its owner to update");
    expect(whoUpdates({ ownerUserId: LEO, ownerName: "Leo Park" }, LEO)).toBe(
      "update it in Settings › Devices",
    );
  });
});

describe("AddServerLink (07.12-07, owner feedback 2026-10-29)", () => {
  it("points from New session to Add a device › Server", () => {
    const html = renderToStaticMarkup(createElement(AddServerLink));
    expect(html).toContain('data-testid="new-session-add-server"');
    expect(html).toContain('href="/settings/devices?add=server"');
    expect(html).toContain("Run sessions on a server");
  });
});

describe("Work in a separate copy (separateCopy, quick 261113-hu7 under D-11)", () => {
  it("a folder outside Git: no switch at all and never sent on, whatever was chosen", () => {
    expect(separateCopy({ git: false }, true)).toEqual({ shown: false, checked: false });
    expect(separateCopy({ git: false }, false)).toEqual({ shown: false, checked: false });
  });

  it("a Git folder, or one of an older device: the choice stands", () => {
    expect(separateCopy({ git: true }, true)).toEqual({ shown: true, checked: true });
    expect(separateCopy({}, true)).toEqual({ shown: true, checked: true });
    expect(separateCopy({ git: true }, false)).toEqual({ shown: true, checked: false });
  });
});

/**
 * 07.18-12 (D-06, D-11, D-15, PD-16, PD-17): the dialog only says which account a new session will use (no choice, no
 * toggle); a runtime that is installed but not signed in on the device can start when the pool serves it.
 */
describe("runtimeCardState with the account source (PD-17)", () => {
  const signedOut = { id: "claude-code" as const, installed: true, version: "2.1.200", loggedIn: false };
  const ask = "ask Owen to update";
  const pool = { source: "pool" as const, strategy: "failover" as const, ready: 2 };

  it("a runtime the pool serves is ready without a sign-in on the device", () => {
    expect(runtimeCardState(signedOut, "supported", ask, pool)).toEqual({
      ready: true,
      note: null,
      tone: "muted",
    });
  });

  it("without the pool it keeps saying it is not signed in", () => {
    for (const source of [
      { source: "device_login" as const },
      { source: "none" as const, resetsAt: null },
      undefined,
    ]) {
      expect(runtimeCardState(signedOut, "supported", ask, source)).toEqual({
        ready: false,
        note: "Not signed in on this device",
        tone: "muted",
      });
    }
  });

  it("update needed (07.18.1 D-13): not ready, says the update sentence, signed in or not", () => {
    for (const loggedIn of [false, true]) {
      expect(
        runtimeCardState({ ...signedOut, loggedIn }, "supported", ask, { source: "update_needed" }),
      ).toEqual({
        ready: false,
        note: "Update Tandem on this device to use the account pool",
        tone: "warning",
      });
    }
    expect(runtimeCardState(undefined, undefined, ask, { source: "update_needed" }).note).toBe(
      "Not installed on this device",
    );
  });

  it("the pool never hides a missing install or a version that can't run sessions", () => {
    expect(runtimeCardState(undefined, undefined, ask, pool).note).toBe("Not installed on this device");
    expect(runtimeCardState(signedOut, "broken", ask, pool)).toEqual({
      ready: false,
      note: "2.1.200 can't run sessions · ask Owen to update",
      tone: "destructive",
    });
    expect(runtimeCardState(signedOut, "unsupported", ask, pool).tone).toBe("warning");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 07.22-31 (D-10, D-11, UI-SPEC § 1): "What are we working on?" — the task first, four prefilled chips under it, then
// Visible to, then the account line only on a problem. The pieces render to static markup (the dialog's own popup is a
// portal, so the view is rendered inside the dialog's root without it).
// ---------------------------------------------------------------------------------------------------------------

const ME = "01a11635-d6e7-7c87-9f17-0000000000a1";
const SERVER = "01a11635-d6e7-7c87-9f17-0000000000c1";
const T = "2026-12-08T10:00:00.000Z";
const SPRING = { id: "01a11635-d6e7-7c87-9f17-0000000000e1", name: "Spring campaign" };

const device = (over: Partial<Device> = {}): Device => ({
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
  projectCount: 1,
  revokedAt: null,
  createdAt: T,
  ...over,
});
const folder = (over: Partial<Project> = {}): Project => ({
  id: "01a11635-d6e7-7c87-9f17-0000000000b1",
  deviceId: SERVER,
  deviceName: "Company server",
  deviceOnline: true,
  name: "spring-campaign",
  gitRemote: null,
  defaultBranch: "main",
  available: true,
  createdAt: T,
  teamProject: { ...SPRING, defaultVisibility: "project" as const },
  git: true,
  ...over,
});
const sonnet: ModelControl = {
  id: "sonnet",
  displayName: "Sonnet 5",
  isDefault: true,
  available: true,
  legacy: false,
  supportsAutoMode: true,
  imageInput: true,
  efforts: [{ value: "high", available: true }],
} as unknown as ModelControl;
const groups: ModelGroup[] = [
  {
    runtime: "claude-code",
    label: "Claude Code",
    vendor: "Anthropic",
    state: "ready",
    note: null,
    tone: "muted",
    models: [sonnet],
    legacy: [],
  },
];

const noop = () => undefined;
const idle = (over: Partial<Dictation> = {}): Dictation => ({
  available: true,
  disabled: false,
  blockedReason: null,
  phase: "idle",
  elapsedMs: 0,
  limitMs: 120_000,
  levels: [0, 0, 0, 0, 0],
  announcement: "",
  toggle: noop,
  done: noop,
  cancel: noop,
  ...over,
});
const emptyTray: AttachmentQueue = {
  items: [],
  add: noop,
  remove: noop,
  retry: noop,
  reset: noop,
  readyIds: [],
  ready: [],
  busy: false,
  blocked: false,
};

const promptBox = (over: Partial<Parameters<typeof PromptBox>[0]> = {}) =>
  createElement(PromptBox, {
    value: "",
    onChange: noop,
    dictation: idle(),
    attach: null,
    tray: emptyTray,
    refusalOf: () => null,
    onAddFiles: noop,
    ...over,
  });

const chips = () => {
  const f = folder();
  return createElement(SummaryChips, {
    folder: {
      folders: [f],
      devices: [device()],
      meId: ME,
      selectedId: f.id,
      onSelect: noop,
      worktree: true,
      onWorktreeChange: noop,
      canCreate: true,
    },
    where: { folder: f, folders: [f], devices: [device()], meId: ME, onSelect: noop },
    mode: {
      options: [{ value: "default", label: "Ask first", hint: "", available: true, reason: null }],
      value: "default",
      onSelect: noop,
      note: null,
    },
    model: {
      groups,
      runtime: "claude-code",
      model: "sonnet",
      effort: "high",
      onPickModel: noop,
      onPickEffort: noop,
    },
  });
};

const view = (over: Partial<Parameters<typeof NewSessionView>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(
      Dialog,
      { open: true },
      createElement(NewSessionView, {
        onSubmit: noop,
        onKeyDown: noop,
        prompt: promptBox(),
        chips: chips(),
        visibility: createElement(NewSessionVisibilityLine, {
          project: folder(),
          value: { kind: "project" },
          onChange: noop,
        }),
        account: null,
        empty: null,
        status: null,
        ready: "Runs on Company server with Claude Code",
        error: null,
        canSubmit: true,
        pending: false,
        onCancel: noop,
        ...over,
      }),
    ),
  );

const at = (html: string, ...needles: string[]) => needles.map((n) => html.indexOf(n));
const ascending = (xs: number[]) => xs.every((x, i) => x >= 0 && (i === 0 || x > (xs[i - 1] ?? -1)));

describe("NewSessionView (UI-SPEC § 1.1, § 1.2, Accessibility)", () => {
  it("leads with the task: title, a hidden description, the prompt, four chips, Visible to, then the footer", () => {
    const html = view();
    expect(html).toContain("What are we working on?");
    expect(html).toMatch(/class="[^"]*sr-only[^"]*"[^>]*>Describe the task\. The folder, where it runs/);
    expect(
      ascending(
        at(
          html,
          "What are we working on?",
          'data-testid="first-prompt"',
          'data-testid="chip-folder"',
          'data-testid="chip-where"',
          'data-testid="chip-mode"',
          'data-testid="chip-model"',
          "Visible to",
          'data-testid="new-session-status"',
          'data-testid="start-session"',
        ),
      ),
    ).toBe(true);
    expect(html).toContain("Runs on Company server with Claude Code");
    expect(html).toContain("Start session");
    expect(html).toContain("Cancel");
  });

  it("the old two-column form is gone: no agent cards, no settings fold, no old words", () => {
    const html = view();
    for (const gone of [
      'data-testid="runtime-claude-code"',
      'data-testid="runtime-codex"',
      'data-testid="new-session-settings-toggle"',
      "Model and permissions",
      "Isolated worktree",
      "Current checkout",
      "Reasoning effort",
      "First prompt",
    ]) {
      expect(html).not.toContain(gone);
    }
  });

  it("a blocker is the status and the Start button's description; an error replaces it as an alert", () => {
    const blocked = view({ status: "Company server is offline", canSubmit: false });
    expect(blocked).toContain("Company server is offline");
    const start = blocked.slice(blocked.indexOf("<button", blocked.indexOf("Cancel")));
    expect(start).toMatch(/aria-describedby="new-session-status"/);
    expect(start).toMatch(/disabled=""/);
    const failed = view({ error: "Leo Park isn't in Spring campaign anymore." });
    expect(failed).toContain('role="alert"');
    expect(failed).not.toContain('data-testid="new-session-status"');
  });

  it("with no folder at all: the no-folder state replaces prompt, chips and visibility; the footer keeps only Cancel", () => {
    const html = view({
      empty: createElement("div", { "data-testid": "no-folder" }, "Create your first project"),
    });
    expect(html).toContain('data-testid="no-folder"');
    for (const gone of ['data-testid="first-prompt"', 'data-testid="chip-folder"', "Visible to"]) {
      expect(html).not.toContain(gone);
    }
    expect(html).toContain("Cancel");
    expect(html).not.toContain('data-testid="start-session"');
    expect(html).not.toContain('data-testid="new-session-status"');
  });
});

describe("PromptBox (UI-SPEC § 1.3)", () => {
  it("one large prompt named by the question, with the placeholder, the hint and dictation", () => {
    const html = renderToStaticMarkup(promptBox());
    expect(html).toContain('id="first-prompt"');
    expect(html).toContain('data-testid="first-prompt"');
    expect(html).toContain('aria-label="What are we working on?"');
    expect(html).toContain('aria-describedby="first-prompt-hint"');
    expect(html).toContain(
      'placeholder="Describe the task, e.g. Write the landing page for the spring campaign"',
    );
    expect(html).toMatch(/id="first-prompt-hint"[^>]*>Enter to start · Shift \+ Enter for a new line</);
    expect(html).toContain('data-testid="first-prompt-dictate"');
    // 16 px below 768 (no iOS zoom), 14 px above; 120–320 px tall on desktop.
    expect(html).toMatch(/text-base/);
    expect(html).toMatch(/md:text-\[14px\]/);
    expect(html).toMatch(/sm:min-h-\[120px\]/);
    expect(html).toMatch(/sm:max-h-\[320px\]/);
    // 07.22 polish: on a phone the box no longer fills the sheet (the chips would sit under the keyboard). Its
    // min-height is capped and it grows with the text up to 40 % of the screen.
    expect(html).toMatch(/max-sm:min-h-\[min\(8rem,22dvh\)\]/);
    expect(html).toMatch(/max-sm:field-sizing-content/);
    expect(html).toMatch(/max-sm:max-h-\[40dvh\]/);
    expect(html).not.toMatch(/max-sm:flex-1/);
    expect(html).not.toMatch(/(^|\s)min-h-40(\s|")/);
    // The composer card look.
    expect(html).toContain("rounded-[22px]");
  });

  it("no paperclip when attachments are off; the recording bar shows while dictating", () => {
    expect(renderToStaticMarkup(promptBox())).not.toContain("first-prompt-attach");
    const recording = renderToStaticMarkup(promptBox({ dictation: idle({ phase: "recording" }) }));
    expect(recording).toContain('data-testid="dictation-bar"');
  });
});

describe("SummaryChips (UI-SPEC § 1.4)", () => {
  it("four chips in order, prefilled, each opening below; dividers only from sm up", () => {
    const html = renderToStaticMarkup(chips());
    expect(
      ascending(
        at(
          html,
          'data-testid="chip-folder"',
          'data-testid="chip-where"',
          'data-testid="chip-mode"',
          'data-testid="chip-model"',
        ),
      ),
    ).toBe(true);
    expect(html).toContain("Spring campaign");
    expect(html).toContain("Company server");
    expect(html).toContain("Ask first");
    expect(html).toContain("Sonnet 5 · High");
    expect(html).toContain(", separate copy");
    expect(html.match(/data-chip-divider/g)).toHaveLength(3);
    for (const d of html.match(/<span[^>]*data-chip-divider[^>]*>/g) ?? [])
      expect(d).toContain("max-sm:hidden");
    expect(html).toContain("flex-wrap");
  });
});

describe("AccountProblemLine (UI-SPEC § 1.6: only on a problem)", () => {
  const time = (iso: string) => (iso === "2026-11-24T15:40:00.000Z" ? "15:40" : iso);

  it("says nothing while a session can start normally, or before the preview loads", () => {
    for (const source of [
      { source: "pool" as const, strategy: "failover" as const, ready: 2 },
      { source: "device_login" as const },
      undefined,
    ]) {
      expect(accountProblemText("claude-code", source, time)).toBeNull();
      expect(
        renderToStaticMarkup(
          createElement(AccountProblemLine, { runtime: "claude-code", source, formatTime: time }),
        ),
      ).toBe("");
    }
  });

  it("no shared account free: with the reset time, or who to ask", () => {
    expect(
      accountProblemText("claude-code", { source: "none", resetsAt: "2026-11-24T15:40:00.000Z" }, time),
    ).toBe("No shared Claude Code account is free right now · resets at 15:40. Try the other agent or wait.");
    expect(accountProblemText("codex", { source: "none", resetsAt: null }, time)).toBe(
      "No shared Codex account is free right now. Try the other agent or ask an admin.",
    );
    const html = renderToStaticMarkup(
      createElement(AccountProblemLine, {
        runtime: "claude-code",
        source: { source: "none", resetsAt: null },
        formatTime: time,
      }),
    );
    expect(html).toContain('data-testid="new-session-account"');
    expect(html).toContain("bg-warning/12");
    expect(html).not.toMatch(/<(button|input|select)\b/);
  });
});

/**
 * Developers lose nothing (T-07.22-31-01): Start sends exactly the request the old dialog's `onSubmit` built, through
 * the one `buildCreateRequest` (plan 16), with the prompt carried by `startNewSession` (plan 21).
 */
describe("startFromDraft (the request a developer sent before)", () => {
  it("gives the requester a keyboard action and server deadline without rendering the reserved session ID", async () => {
    const { AdmissionPanel } = await import("./new-session/admission");
    const receipt = {
      requestId: LEO,
      sessionId: PIA,
      revision: 1,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      state: "pending" as const,
    };
    const view = (state: typeof receipt.state | "rejected" | "expired" | "promoting") =>
      renderToStaticMarkup(
        createElement(
          Dialog,
          { open: true },
          createElement(AdmissionPanel, {
            receipt: { ...receipt, state },
            busy: false,
            problem: null,
            check: noop,
            withdraw: noop,
            dismiss: noop,
          }),
        ),
      );
    expect(view("pending")).toContain("Withdraw request");
    expect(view("pending")).toContain(receipt.expiresAt);
    expect(view("pending")).not.toContain(PIA);
    expect(view("promoting")).not.toContain("Withdraw request");
    expect(view("rejected")).toContain("declined");
    expect(view("expired")).toContain("expired");
  });
  it("keeps the reserved ID out of both navigation and checkout while waiting for the device owner", async () => {
    const receipt = {
      requestId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      revision: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      state: "pending" as const,
    };
    const { deps: d } = deps();
    const draft = cases[0]!.draft;
    const result = await startFromDraft(draft, [], { ...d, create: async () => receipt });
    expect(result).toEqual({ pending: receipt, restored: false });
    expect(result).not.toHaveProperty("checkoutPending");
    expect(result).not.toHaveProperty("sessionId");
  });
  /** What the pre-07.22-31 dialog sent for the same choices (copied from its `onSubmit`, key order included). */
  const oldRequest = (s: {
    projectId: string;
    runtime: "claude-code" | "codex";
    mode: string;
    remember: boolean;
    worktree: boolean;
    visibility: unknown;
    model: string;
    effort: string;
    prompt: string;
  }) => ({
    projectId: s.projectId,
    runtime: s.runtime,
    permissionMode: s.mode,
    ...(s.remember ? {} : { rememberMode: false }),
    worktree: s.worktree,
    ...(s.visibility ? { visibility: s.visibility } : {}),
    ...(s.model !== "default" ? { model: s.model } : {}),
    ...(s.effort !== "default" ? { effort: s.effort } : {}),
    ...(s.prompt.trim() ? { prompt: s.prompt.trim() } : {}),
  });

  function deps() {
    const created: unknown[] = [];
    return {
      created,
      deps: {
        create: async (request: unknown) => {
          created.push(request);
          return { id: "s1", conversationId: "c1" };
        },
        upload: async () => ({ id: "a1" }),
        prompt: async () => ({}),
        handOver: noop,
      },
    };
  }

  const cases: Array<{ name: string; draft: NewSessionDraft; worktreeSent: boolean }> = [
    {
      name: "every choice made, on a Git folder",
      draft: {
        folder: folder(),
        runtime: "claude-code",
        mode: "acceptEdits",
        remember: true,
        worktree: true,
        audience: { kind: "people", people: [person(LEO, "Leo Park")] },
        model: "sonnet",
        effort: "high",
        prompt: "  Write the landing page  ",
      },
      worktreeSent: true,
    },
    {
      name: "defaults, a lowered mode, no prompt, on a folder outside Git",
      draft: {
        folder: folder({ git: false }),
        runtime: "codex",
        mode: "default",
        remember: false,
        worktree: true,
        audience: null,
        model: "default",
        effort: "default",
        prompt: "   ",
      },
      worktreeSent: false,
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const { created, deps: d } = deps();
      const result = await startFromDraft(c.draft, [], d);
      expect(result).toEqual({ sessionId: "s1", restored: false });
      const expected = oldRequest({
        projectId: c.draft.folder.id,
        runtime: c.draft.runtime,
        mode: c.draft.mode,
        remember: c.draft.remember,
        worktree: c.worktreeSent,
        visibility: c.draft.audience ? draftInput(c.draft.audience) : null,
        model: c.draft.model,
        effort: c.draft.effort,
        prompt: c.draft.prompt,
      });
      expect(created).toHaveLength(1);
      expect(created[0]).toStrictEqual(expected);
      expect(Object.keys(created[0] as object)).toEqual(Object.keys(expected));
    });
  }
});

describe("rememberStart (D-10: prefilled from the last use)", () => {
  function memory(): Storage {
    const m = new Map<string, string>();
    return {
      get length() {
        return m.size;
      },
      clear: () => m.clear(),
      getItem: (k) => m.get(k) ?? null,
      key: (i) => [...m.keys()][i] ?? null,
      removeItem: (k) => void m.delete(k),
      setItem: (k, v) => void m.set(k, v),
    };
  }

  it("saves the folder, the agent and that agent's model and effort", () => {
    const s = memory();
    rememberStart({ folderId: "f1", runtime: "codex", model: "gpt-5", effort: "high" }, s);
    expect(readNewSessionPrefs(s)).toEqual({
      projectId: "f1",
      runtime: "codex",
      models: { codex: { model: "gpt-5", effort: "high" } },
    });
    // The defaults forget that agent's model; the other agent's stays.
    rememberStart({ folderId: "f2", runtime: "claude-code", model: "sonnet", effort: "default" }, s);
    rememberStart({ folderId: "f2", runtime: "codex", model: "default", effort: "default" }, s);
    expect(readNewSessionPrefs(s)).toEqual({
      projectId: "f2",
      runtime: "codex",
      models: { "claude-code": { model: "sonnet" } },
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 07.22-31 T2 (D-10, R2): files in the first prompt, held in this browser until Start; no console command anywhere.
// ---------------------------------------------------------------------------------------------------------------

const file = (name: string, size: number, type: string) => new File([new Uint8Array(size)], name, { type });
const LIMITS = { maxBytes: 1_000, maxPerMessage: 3 };

describe("addLocalFiles (the first prompt's tray: ready to send, never uploaded before Start)", () => {
  it("holds picked files as ready, with no upload and no attachment yet", () => {
    const { items, dropped } = addLocalFiles([], [file("brief.pdf", 10, "application/pdf")], LIMITS);
    expect(dropped).toBe(0);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      name: "brief.pdf",
      size: 10,
      contentType: "application/pdf",
      status: "ready",
      progress: 1,
      error: null,
      retryable: false,
      attachment: null,
    });
  });

  it("refuses an empty or too large file in place and drops what is over the per-prompt cap", () => {
    const one = addLocalFiles(
      [],
      [file("empty.txt", 0, "text/plain"), file("big.zip", 2_000, "application/zip")],
      LIMITS,
    );
    expect(one.items.map((i) => i.status)).toEqual(["error", "error"]);
    expect(one.items[0]?.error).toBe("This file is empty");
    const many = addLocalFiles(
      one.items,
      [file("a.txt", 1, "text/plain"), file("b.txt", 1, "text/plain"), file("c.txt", 1, "text/plain")],
      LIMITS,
    );
    expect(many.items).toHaveLength(3);
    expect(many.dropped).toBe(2);
  });

  it("a precheck refusal (the deny list) joins the tray with its reason", () => {
    const { items } = addLocalFiles(
      [],
      [file(".env", 5, "text/plain")],
      LIMITS,
      () => "Files named .env can't be sent",
    );
    expect(items[0]).toMatchObject({ status: "error", error: "Files named .env can't be sent" });
  });
});

describe("firstPromptRefusals and sendableFiles (UI-SPEC § 1.3: refused files show why and stay out of Start)", () => {
  const items = (...files: File[]) => addLocalFiles([], files, { maxBytes: 10_000, maxPerMessage: 10 }).items;

  it("an image the chosen model can't read is decided as a file; a denied name is refused", () => {
    const list = items(file("chart.png", 20, "image/png"), file("server.pem", 20, "application/x-pem-file"));
    const blind = { ...sonnet, imageInput: false } as ModelControl;
    const refusals = firstPromptRefusals(list, { model: blind });
    expect(refusals.get(list[0]?.localId ?? "")).toBeNull();
    expect(refusals.get(list[1]?.localId ?? "")).toEqual(expect.any(String));
    expect(sendableFiles(list, refusals).map((f) => f.name)).toEqual(["chart.png"]);
  });

  it("files that failed the screen never go; everything else does, in tray order", () => {
    const list = addLocalFiles(
      [],
      [file("a.txt", 1, "text/plain"), file("empty.txt", 0, "text/plain"), file("b.txt", 1, "text/plain")],
      LIMITS,
    ).items;
    expect(sendableFiles(list, firstPromptRefusals(list, { model: sonnet })).map((f) => f.name)).toEqual([
      "a.txt",
      "b.txt",
    ]);
  });
});

describe("PromptBox with files (UI-SPEC § 1.3 Attach, Tray)", () => {
  const tray = (list: QueueItem[]): AttachmentQueue => ({ ...emptyTray, items: list });

  it("with attachments on: a paperclip named with the cap and a hidden multi-file input", () => {
    const html = renderToStaticMarkup(promptBox({ attach: { max: 10 } }));
    expect(html).toContain('data-testid="first-prompt-attach"');
    expect(html).toContain('aria-label="Attach files · up to 10"');
    expect(html).toMatch(/<input[^>]*type="file"[^>]*multiple=""[^>]*data-testid="first-prompt-attach-file"/);
    expect(html).toMatch(/data-testid="first-prompt-attach-file"[^>]*hidden=""/);
  });

  it("files wait in the tray above the text; a refused one shows its reason", () => {
    const list = addLocalFiles(
      [],
      [file("brief.pdf", 10, "application/pdf"), file("id_rsa", 10, "")],
      LIMITS,
    ).items;
    const reason = "This kind of file is refused here";
    const html = renderToStaticMarkup(
      promptBox({
        attach: { max: 10 },
        tray: tray(list),
        refusalOf: (i) => (i.name === "id_rsa" ? reason : null),
      }),
    );
    expect(html.indexOf('data-testid="attachment-tray"')).toBeGreaterThan(-1);
    expect(html.indexOf('data-testid="attachment-tray"')).toBeLessThan(
      html.indexOf('data-testid="first-prompt"'),
    );
    expect(html).toContain("brief.pdf");
    expect(html).toContain('data-refused="true"');
    expect(html).toContain(reason);
  });

  it("no tray without files, and none when attachments are off", () => {
    expect(renderToStaticMarkup(promptBox({ attach: { max: 10 } }))).not.toContain("attachment-tray");
    const list = addLocalFiles([], [file("brief.pdf", 10, "application/pdf")], LIMITS).items;
    expect(renderToStaticMarkup(promptBox({ tray: tray(list) }))).not.toContain("attachment-tray");
  });
});

describe("Start with files (R2, plan 21)", () => {
  it("creates without the prompt, uploads each file, queues the prompt with them and says Uploading {n} files…", async () => {
    const calls: string[] = [];
    const progress: string[] = [];
    const result = await startFromDraft(
      {
        folder: folder(),
        runtime: "claude-code",
        mode: "default",
        remember: true,
        worktree: false,
        audience: null,
        model: "default",
        effort: "default",
        prompt: "Use these",
      },
      [file("a.png", 3, "image/png"), file("b.pdf", 3, "application/pdf")],
      {
        create: async (r) => {
          calls.push(`create:${"prompt" in r}`);
          return { id: "s1", conversationId: "c1" };
        },
        upload: async (c, f) => {
          calls.push(`upload:${c}:${f.name}`);
          return { id: `att-${f.name}` };
        },
        prompt: async (s, r) => {
          calls.push(`prompt:${s}:${r.body}:${(r.attachmentIds ?? []).join(",")}`);
          return {};
        },
        handOver: noop,
      },
      (t) => progress.push(t),
    );
    expect(result).toEqual({ sessionId: "s1", restored: false });
    expect(calls).toEqual([
      "create:false",
      "upload:c1:a.png",
      "upload:c1:b.pdf",
      "prompt:s1:Use these:att-a.png,att-b.pdf",
    ]);
    expect(progress).toEqual(["Uploading 2 files…"]);
  });
});

describe("noFolderCaseFor (UI-SPEC § 1.8 from the viewer's rights, the targets and their own desktop)", () => {
  it("decides the case from viewerCan.create, the creation targets and the viewer's own desktop device", () => {
    const mine = device({ id: "01a11635-d6e7-7c87-9f17-0000000000c2", ownerUserId: ME, hostKind: "desktop" });
    expect(noFolderCaseFor({ canCreate: false, targets: 3, devices: [mine], meId: ME })).toBe(
      "cannot-create",
    );
    expect(noFolderCaseFor({ canCreate: true, targets: 1, devices: [], meId: ME })).toBe("create");
    expect(noFolderCaseFor({ canCreate: true, targets: 0, devices: [mine], meId: ME })).toBe("create");
    // A server, or someone else's desktop, is not the viewer's own computer.
    expect(noFolderCaseFor({ canCreate: true, targets: 0, devices: [device()], meId: ME })).toBe("no-device");
    expect(
      noFolderCaseFor({ canCreate: true, targets: 0, devices: [device({ hostKind: "desktop" })], meId: ME }),
    ).toBe("no-device");
    expect(noFolderCaseFor({ canCreate: true, targets: 0, devices: [mine], meId: undefined })).toBe(
      "no-device",
    );
  });

  it("the no-folder state in the dialog never shows a console command", () => {
    for (const c of ["create", "no-device", "cannot-create"] as const) {
      const html = view({ empty: createElement(NoFolderState, { case: c, canPair: true }) });
      expect(html).toContain(`data-case="${c}"`);
      expect(html).not.toContain("ocw-runtime");
      expect(html).not.toContain('data-testid="start-session"');
    }
  });
});
