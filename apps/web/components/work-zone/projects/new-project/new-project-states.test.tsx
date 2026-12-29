import {
  type WorkProjectCreation,
  WorkProjectCreationError,
  type WorkProjectCreationTarget,
  type WorkProjectParent,
} from "@ocw/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

const { ApiRequestError } = await import("@/lib/api");
const { NewProjectForm, EMPTY_DRAFT } = await import("../new-project-dialog");
const {
  CREATION_FAILED,
  cloneUnsupportedHint,
  creationErrorCode,
  creationErrorPatch,
  creationErrorPlace,
  creationErrorText,
  createdView,
  deviceCanClone,
  formatElapsed,
  progressLine,
} = await import("./model");
const { CreationProgress } = await import("./creation-progress");
const { CreatedPanel } = await import("./created-panel");

/**
 * The New project dialog while it creates, when it fails and once the project is ready (07.22-32, D-07, U-8, UI-SPEC
 * § 2.4-2.6): the live line, every API error code in plain fixed words placed under its field, and the success panel.
 */

const id = (n: string) => `01a11635-d6e7-7c87-9f17-0000000000${n}`;
const MARKETING = id("a2");
const SERVER = id("c1");
const OLD_GIT = id("c2");

const marketing = {
  id: MARKETING,
  name: "Marketing",
  kind: "team",
  trail: ["Growth"],
  topId: id("a1"),
  viewerIsMember: true,
} satisfies WorkProjectParent;

const target = (over: Partial<WorkProjectCreationTarget>): WorkProjectCreationTarget => ({
  deviceId: SERVER,
  name: "Company server",
  hostKind: "service",
  online: true,
  mine: false,
  clone: true,
  folders: false,
  ready: true,
  reason: null,
  ...over,
});
const company = target({});
const oldGit = target({ deviceId: OLD_GIT, name: "Old box", clone: false });
const HOSTS = ["github.com", "gitlab.com"];

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
const noop = () => undefined;

function form(over: Partial<Parameters<typeof NewProjectForm>[0]> = {}) {
  return renderToStaticMarkup(
    <NewProjectForm
      parents={[marketing]}
      parentsLoading={false}
      parent={marketing}
      targets={{ devices: [company, oldGit], cloneHosts: HOSTS }}
      targetsLoading={false}
      deviceId={SERVER}
      draft={{ ...EMPTY_DRAFT, name: "Spring campaign" }}
      onDraftChange={noop}
      canManageWorkZone={false}
      pending={false}
      formError={undefined}
      onSubmit={noop}
      onCancel={noop}
      onCreateWithoutFolder={noop}
      creatingWithoutFolder={false}
      {...over}
    />,
  );
}

const CTX = { device: "Company server", team: "Marketing", name: "Spring campaign", host: "github.com" };

afterEach(() => {
  vi.useRealTimers();
});

describe("progressLine (UI-SPEC § 2.4, R9)", () => {
  it("one step at a time: saving, then creating on the device or copying from the site", () => {
    expect(progressLine({ phase: "saving" })).toBe("Saving the project…");
    expect(progressLine({ phase: "creating", where: "Company server" })).toBe(
      "Creating the folder on Company server…",
    );
    expect(progressLine({ phase: "cloning", host: "github.com", elapsedMs: 4_000 })).toBe(
      "Copying from github.com…",
    );
  });

  it("a copy running longer than 10 s shows the elapsed m:ss", () => {
    expect(progressLine({ phase: "cloning", host: "github.com", elapsedMs: 10_000 })).toBe(
      "Copying from github.com…",
    );
    expect(progressLine({ phase: "cloning", host: "github.com", elapsedMs: 12_400 })).toBe(
      "Copying from github.com… 0:12",
    );
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(75_000)).toBe("1:15");
    expect(formatElapsed(3_600_000)).toBe("60:00");
  });
});

describe("creationErrorText (UI-SPEC § 2.5, T-07.22-32-01)", () => {
  // Exhaustive on purpose: a new code fails the typecheck until it has its own sentence here.
  const EXPECTED: Record<WorkProjectCreationError, string> = {
    not_allowed: "You can't create projects in Marketing anymore. Choose another team.",
    parent_invalid: "Couldn't create the project. Try again.",
    name_taken: "Marketing already has a project called Spring campaign. Choose another name.",
    device_not_usable: "You can't create projects on Company server anymore. Choose another computer.",
    device_offline: "Company server went offline. Choose another computer or try again in a moment.",
    device_not_accepting: "Company server doesn't accept new projects anymore. Choose another computer.",
    clone_unsupported:
      "Company server can't copy from a Git URL until its Git is updated. Start with an empty project or choose another computer.",
    clone_url_invalid: "Enter the address of a repository, like https://github.com/acme/site",
    clone_host_not_allowed:
      "github.com isn't on your organization's list of allowed sites. Ask an admin to add it.",
    clone_address_refused:
      "This address can't be reached from your organization's computers. Use a public repository.",
    too_many_pending:
      "You already have several projects being created. Wait for one to finish, then try again.",
    root_unavailable: "Company server doesn't accept new projects anymore. Choose another computer.",
    git_missing: "Company server needs Git installed before it can create projects. Choose another computer.",
    git_too_old:
      "Company server can't copy from a Git URL until its Git is updated. Start with an empty project or choose another computer.",
    clone_refused: "Couldn't copy from github.com. Check the address and that the repository is public.",
    clone_redirect: "Couldn't copy from github.com. Check the address and that the repository is public.",
    clone_auth_required:
      "Couldn't copy from github.com. Check the address and that the repository is public.",
    clone_not_found: "Couldn't copy from github.com. Check the address and that the repository is public.",
    clone_too_large: "The repository is too large or took too long to copy. Try a smaller one.",
    clone_timeout: "The repository is too large or took too long to copy. Try a smaller one.",
    clone_failed: "Couldn't copy from github.com. Check the address and that the repository is public.",
    team_folder_full:
      "Company server already keeps as many projects for Marketing as it allows. Choose another computer.",
    create_failed: "Couldn't create the project. Try again.",
    runtime_too_old: "Company server needs an update before it can create projects. Choose another computer.",
    undeliverable: "Couldn't reach Company server. Check that it's online, then try again.",
    expired: "Company server didn't answer in time. Try again in a moment.",
    no_longer_allowed: "You can't create projects in Marketing anymore. Choose another team.",
    invalid: "Couldn't create the project. Try again.",
    folder_unsupported: "Update Tandem on Company server to choose a folder that already exists there.",
    folder_unavailable: "That folder isn't there anymore. Choose it again.",
    folder_refused: "That folder can't be a project. Choose another one.",
    folder_in_use:
      "That folder is already a project on Company server. Open it or remove it in Projects, or choose another one.",
  };

  it("maps every WorkProjectCreationError value to its fixed sentence", () => {
    for (const code of WorkProjectCreationError.options) {
      expect(creationErrorText(code, CTX), code).toBe(EXPECTED[code]);
    }
    expect(Object.keys(EXPECTED).sort()).toEqual([...WorkProjectCreationError.options].sort());
  });

  it("never carries a path or the server's words; an unknown failure reads the one fixed sentence", () => {
    for (const code of WorkProjectCreationError.options) {
      const out = creationErrorText(code, CTX);
      expect(out, code).not.toMatch(/(^|\s)[~/]|\\|\/Users|\/home/);
      expect(out, code).not.toMatch(/_/);
    }
    expect(creationErrorText(null, CTX)).toBe(CREATION_FAILED);
    expect(CREATION_FAILED).toBe("Couldn't create the project. Try again.");
  });

  it("admins read the host refusal without 'Ask an admin' (the link to the list follows it)", () => {
    expect(creationErrorText("clone_host_not_allowed", { ...CTX, canManageWorkZone: true })).toBe(
      "github.com isn't on your organization's list of allowed sites.",
    );
  });

  it("a copy failure without a known site still reads plainly", () => {
    expect(creationErrorText("clone_failed", { ...CTX, host: null })).toBe(
      "Couldn't copy from the site. Check the address and that the repository is public.",
    );
  });

  it("places each code under its field, else in the form", () => {
    expect(creationErrorPlace("name_taken")).toBe("name");
    expect(creationErrorPlace("not_allowed")).toBe("team");
    expect(creationErrorPlace("no_longer_allowed")).toBe("team");
    expect(creationErrorPlace("clone_host_not_allowed")).toBe("url");
    expect(creationErrorPlace("clone_address_refused")).toBe("url");
    expect(creationErrorPlace("clone_url_invalid")).toBe("url");
    for (const code of ["device_offline", "clone_failed", "clone_unsupported", "expired"] as const) {
      expect(creationErrorPlace(code)).toBe("form");
    }
    expect(creationErrorPlace(null)).toBe("form");
  });

  it("creationErrorCode reads a refused request: the API's own code, else 403 / 429, never its message", () => {
    expect(creationErrorCode(new ApiRequestError(409, "name_taken", 'This team already has "x"'))).toBe(
      "name_taken",
    );
    expect(creationErrorCode(new ApiRequestError(409, "clone_unsupported", "no"))).toBe("clone_unsupported");
    expect(creationErrorCode(new ApiRequestError(403, "forbidden", "no"))).toBe("not_allowed");
    expect(creationErrorCode(new ApiRequestError(403, "module_denied", "no"))).toBe("not_allowed");
    expect(creationErrorCode(new ApiRequestError(429, "rate_limited", "slow down"))).toBe("too_many_pending");
    expect(creationErrorCode(new ApiRequestError(400, "validation_error", "bad"))).toBeNull();
    expect(creationErrorCode(new ApiRequestError(0, "network", "down"))).toBeNull();
    expect(creationErrorCode(new Error("boom"))).toBeNull();
  });

  it("creationErrorPatch: the sentence under its field with the focus there; the URL only while it is shown", () => {
    expect(creationErrorPatch("name_taken", CTX, false)).toEqual({
      nameError: "Marketing already has a project called Spring campaign. Choose another name.",
      focus: "project-name",
    });
    expect(creationErrorPatch("no_longer_allowed", CTX, false)).toEqual({
      teamError: "You can't create projects in Marketing anymore. Choose another team.",
      focus: "project-parent",
    });
    expect(creationErrorPatch("clone_host_not_allowed", CTX, true)).toEqual({
      urlError: {
        kind: "server_host",
        text: "github.com isn't on your organization's list of allowed sites. Ask an admin to add it.",
      },
      focus: "project-git-url",
    });
    expect(creationErrorPatch("clone_address_refused", CTX, false)).toEqual({
      formError: "This address can't be reached from your organization's computers. Use a public repository.",
      focus: "new-project-submit",
    });
    expect(creationErrorPatch("device_offline", CTX, true)).toEqual({
      formError: "Company server went offline. Choose another computer or try again in a moment.",
      focus: "new-project-submit",
    });
  });
});

describe("a computer that can't copy from Git (projectCreate.clone false)", () => {
  it("deviceCanClone follows the target's clone flag", () => {
    expect(deviceCanClone([company, oldGit], SERVER)).toBe(true);
    expect(deviceCanClone([company, oldGit], OLD_GIT)).toBe(false);
    expect(deviceCanClone([company, oldGit], null)).toBe(false);
  });

  it("hides Start from a Git URL and says the computer's Git needs updating, never a path", () => {
    const out = form({ deviceId: OLD_GIT });
    expect(out).not.toContain('data-testid="new-project-git-toggle"');
    expect(text(out)).toContain(cloneUnsupportedHint("Old box"));
    expect(cloneUnsupportedHint("Old box")).toBe(
      "Old box can't start from a Git URL until its Git is updated.",
    );
    // The preview never promises a copy the device can't make, even with a URL left from another device.
    const leftOpen = form({
      deviceId: OLD_GIT,
      draft: { ...EMPTY_DRAFT, name: "Site", gitOpen: true, url: "https://github.com/acme/site" },
    });
    expect(text(leftOpen)).toContain("Creates «Marketing / site» on Old box");
    expect(leftOpen).not.toContain('data-testid="new-project-git-url"');
  });

  it("a computer that can copy keeps the disclosure and no hint", () => {
    const out = form();
    expect(out).toContain('data-testid="new-project-git-toggle"');
    expect(text(out)).not.toContain("until its Git is updated");
  });
});

describe("CreationProgress and the form while creating (UI-SPEC § 2.4, U-8)", () => {
  it("before the 202: Saving the project…, a polite live line", () => {
    const out = renderToStaticMarkup(<CreationProgress phase="saving" where="Company server" host={null} />);
    expect(out).toContain('role="status"');
    expect(out).toContain('aria-live="polite"');
    expect(out).toContain('data-testid="new-project-progress"');
    expect(text(out)).toBe("Saving the project…");
  });

  it("creating on the device", () => {
    const out = renderToStaticMarkup(
      <CreationProgress phase="creating" where="Company server" host={null} />,
    );
    expect(text(out)).toBe("Creating the folder on Company server…");
  });

  it("copying for 12 s: the m:ss timer in tabular figures", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T10:00:12.000Z"));
    const out = renderToStaticMarkup(
      <CreationProgress
        phase="cloning"
        where="Company server"
        host="github.com"
        startedAt={Date.parse("2026-12-09T10:00:00.000Z")}
      />,
    );
    expect(text(out)).toBe("Copying from github.com… 0:12");
    expect(out).toMatch(/<span[^>]*class="[^"]*tabular-nums[^"]*"[^>]*>0:12<\/span>/);
  });

  it("the form: Creating… on the button, Close instead of Cancel, fields disabled, the progress line", () => {
    const out = form({
      pending: true,
      progress: { phase: "creating", where: "Company server", host: null, startedAt: Date.now() },
    });
    expect(text(out)).toContain("Creating…");
    expect(text(out)).toContain("Close");
    expect(text(out)).not.toContain("Cancel");
    expect(text(out)).toContain("Creating the folder on Company server…");
    expect(out).toMatch(/id="project-name"[^>]*disabled=""|disabled=""[^>]*id="project-name"/);
    expect(out).toMatch(/id="project-parent"[^>]*disabled=""|disabled=""[^>]*id="project-parent"/);
    expect(out).toMatch(
      /data-testid="new-project-submit"[^>]*disabled=""|disabled=""[^>]*data-testid="new-project-submit"/,
    );
  });
});

describe("errors in place (UI-SPEC § 2.5)", () => {
  const withPatch = (code: WorkProjectCreationError, gitOpen = false) => {
    const p = creationErrorPatch(code, CTX, gitOpen);
    return form({
      draft: {
        ...EMPTY_DRAFT,
        name: "Spring campaign",
        gitOpen,
        url: gitOpen ? "https://github.com/acme/site" : "",
        nameError: p.nameError,
        teamError: p.teamError,
        urlError: p.urlError,
      },
      formError: p.formError,
    });
  };

  it("a taken name goes under Name, the value kept", () => {
    const out = withPatch("name_taken");
    expect(out).toContain('value="Spring campaign"');
    expect(out).toMatch(
      /aria-invalid="true"[^>]*id="project-name"|id="project-name"[^>]*aria-invalid="true"/,
    );
    expect(text(out)).toContain(
      "Marketing already has a project called Spring campaign. Choose another name.",
    );
    expect(out).not.toContain('data-testid="new-project-error"');
  });

  it("no longer allowed goes under Team", () => {
    const out = withPatch("no_longer_allowed");
    expect(text(out)).toContain("You can't create projects in Marketing anymore. Choose another team.");
    expect(out).not.toContain('data-testid="new-project-error"');
  });

  it("a site the server refused goes under the Git URL; admins get the way to the list", () => {
    const out = withPatch("clone_host_not_allowed", true);
    expect(text(out)).toContain(
      "github.com isn't on your organization's list of allowed sites. Ask an admin to add it.",
    );
    expect(out).not.toContain("/settings/work-zone-policy");
    const p = creationErrorPatch("clone_host_not_allowed", { ...CTX, canManageWorkZone: true }, true);
    const admin = form({
      canManageWorkZone: true,
      draft: {
        ...EMPTY_DRAFT,
        name: "Site",
        gitOpen: true,
        url: "https://github.com/acme/site",
        urlError: p.urlError,
      },
    });
    expect(admin).toContain('href="/settings/work-zone-policy#clone-hosts"');
    expect(text(admin)).toContain(
      "github.com isn't on your organization's list of allowed sites. Add it in Settings › Work Zone policy.",
    );
  });

  it("a device error reads in the form: role=alert, the alert icon, never the server's words", () => {
    const out = withPatch("device_offline");
    expect(out).toContain('data-testid="new-project-error"');
    expect(out).toContain('role="alert"');
    expect(out).toContain("<svg");
    expect(text(out)).toContain(
      "Company server went offline. Choose another computer or try again in a moment.",
    );
  });
});

describe("CreatedPanel (UI-SPEC § 2.6)", () => {
  const done = (over: Partial<WorkProjectCreation> = {}): WorkProjectCreation => ({
    id: id("d1"),
    state: "done",
    phase: "done",
    name: "Spring campaign",
    parentId: MARKETING,
    deviceId: SERVER,
    sourceKind: "empty",
    cloneHost: null,
    error: null,
    unitId: id("e1"),
    folderId: id("f1"),
    folder: "marketing/spring-campaign-2",
    suffixed: true,
    createdAt: "2026-12-09T10:00:00.000Z",
    expiresAt: "2026-12-09T10:10:00.000Z",
    ...over,
  });

  it("createdView: the folder's own name, the team and the device", () => {
    expect(createdView(done(), { team: "Marketing", device: "Company server", mine: false })).toEqual({
      unitId: id("e1"),
      folderId: id("f1"),
      name: "Spring campaign",
      team: "Marketing",
      folder: "spring-campaign-2",
      where: "Company server",
      suffixed: true,
      existing: false,
    });
    expect(
      createdView(done({ folder: "spring-campaign", suffixed: false }), {
        team: "Marketing",
        device: "Ana's MacBook",
        mine: true,
      }),
    ).toMatchObject({ folder: "spring-campaign", where: "your computer", suffixed: false });
    expect(
      createdView(
        done({
          state: "pending",
          phase: "creating",
          unitId: null,
          folderId: null,
          folder: null,
          suffixed: false,
        }),
        {
          team: "Marketing",
          device: "Company server",
          mine: false,
        },
      ),
    ).toBeNull();
  });

  it("reads Spring campaign is ready, the folder, the suffix note, Open project and Start a session", () => {
    const view = createdView(done(), { team: "Marketing", device: "Company server", mine: false });
    if (!view) throw new Error("expected a view");
    const out = renderToStaticMarkup(
      <CreatedPanel created={view} onOpenProject={noop} onStartSession={noop} />,
    );
    expect(text(out)).toContain("Spring campaign is ready");
    expect(text(out)).toContain("«Marketing / spring-campaign-2» on Company server");
    expect(text(out)).toContain("(The name was taken, so we used spring-campaign-2.)");
    expect(out).toContain('data-testid="new-project-open"');
    expect(out).toContain('data-testid="new-project-start-session"');
    expect(text(out)).toContain("Open project");
    expect(text(out)).toContain("Start a session");
    expect(out).toMatch(/<h2[^>]*>Spring campaign is ready<\/h2>/);
    // Start a session is the primary action and takes the focus.
    expect(out).toMatch(
      /data-testid="new-project-start-session"[^>]*autofocus|autofocus[^>]*data-testid="new-project-start-session"/i,
    );
  });

  it("no suffix: no note", () => {
    const view = createdView(done({ folder: "marketing/spring-campaign", suffixed: false }), {
      team: "Marketing",
      device: "Company server",
      mine: false,
    });
    if (!view) throw new Error("expected a view");
    const out = renderToStaticMarkup(
      <CreatedPanel created={view} onOpenProject={noop} onStartSession={noop} />,
    );
    expect(text(out)).toContain("«Marketing / spring-campaign» on Company server");
    expect(text(out)).not.toContain("The name was taken");
  });
});
