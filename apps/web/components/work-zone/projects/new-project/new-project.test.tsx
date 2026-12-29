import {
  EventTypes,
  type WorkProjectCreation,
  type WorkProjectCreationTarget,
  type WorkProjectParent,
} from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const post = vi.fn();
const get = vi.fn();
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      post: (...args: unknown[]) => post(...args),
      get: (...args: unknown[]) => get(...args),
    },
  };
});
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

const {
  createWorkProjectCreation,
  creationPollInterval,
  fetchWorkProjectCreation,
  onCreationFrame,
  wpcKeys,
} = await import("@/lib/work-project-creation-queries");
const { NewProjectForm, chosenParent, EMPTY_DRAFT } = await import("../new-project-dialog");
const {
  buildCreationRequest,
  cloneUrlFieldError,
  defaultWhere,
  folderCallback,
  gitHostsHint,
  nameAfterUrlBlur,
  nameFieldError,
  ownTeam,
  PERSONAL_PARENT,
  chosenTeam,
  previewLine,
  readNewProjectPrefs,
  whereRows,
  writeNewProjectPrefs,
} = await import("./model");
const { CreationPreview } = await import("./creation-preview");
const { WhereList } = await import("./where-list");
const { GitUrlDisclosure, gitTogglePatch } = await import("./git-url-disclosure");

/**
 * The New project dialog (07.22-20, D-05, D-07, D-20, UI-SPEC § 2.1-2.3), rendered to static markup: the presentational
 * form takes the dialog's draft, so every state renders without a DOM.
 */

const id = (n: string) => `01a11635-d6e7-7c87-9f17-0000000000${n}`;
const GROWTH = id("a1");
const MARKETING = id("a2");
const DESIGN = id("a3");
const SERVER = id("c1");
const BUILD = id("c2");
const OLD = id("c3");
const MINE = id("c4");
const LEO_MAC = id("c5");

const parent = (over: Partial<WorkProjectParent> & Pick<WorkProjectParent, "id" | "name">) =>
  ({ kind: "team", trail: [], topId: GROWTH, ...over }) satisfies WorkProjectParent;
const growth = parent({ id: GROWTH, name: "Growth", kind: "department", viewerIsMember: true });
const marketing = parent({ id: MARKETING, name: "Marketing", trail: ["Growth"], viewerIsMember: true });
const design = parent({ id: DESIGN, name: "Design", trail: ["Growth"], viewerIsMember: false });
const parents = [growth, design, marketing];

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
const build = target({ deviceId: BUILD, name: "Build box" });
const old = target({ deviceId: OLD, name: "Old box", online: false });
const mine = target({ deviceId: MINE, name: "Ana's MacBook", hostKind: "desktop", mine: true });
const leoMac = target({ deviceId: LEO_MAC, name: "Leo's MacBook", hostKind: "desktop" });
const targets = [mine, company, leoMac, old, build];
const HOSTS = ["github.com", "gitlab.com", "bitbucket.org", "codeberg.org"];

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
      parents={parents}
      parentsLoading={false}
      parent={marketing}
      targets={{ devices: targets, cloneHosts: HOSTS }}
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

describe("model (D-05, R5, R7)", () => {
  it("ownTeam: the deepest parent the viewer is a member of, else the first", () => {
    expect(ownTeam(parents)).toBe(marketing);
    expect(ownTeam([design, { ...growth, viewerIsMember: false }])).toBe(design);
    expect(ownTeam([])).toBeNull();
  });

  it("chosenParent: the person's choice, else defaultParentId when listed, else the own team", () => {
    expect(chosenParent(parents, null)).toBe(marketing);
    expect(chosenParent(parents, null, DESIGN)).toBe(design);
    expect(chosenParent(parents, null, id("ff"))).toBe(marketing);
    expect(chosenParent(parents, GROWTH, DESIGN)).toBe(growth);
  });

  it("whereRows: shared servers first, alphabetical, then each own device by name; others' desktops absent", () => {
    const rows = whereRows(targets);
    expect(rows.map((r) => r.label)).toEqual(["Build box", "Company server", "Ana's MacBook"]);
    expect(rows.map((r) => r.caption)).toEqual([
      "Server · Online",
      "Server · Online",
      "Your computer · Online",
    ]);
    expect(rows.some((r) => r.deviceId === LEO_MAC || r.deviceId === OLD)).toBe(false);
    const offline = whereRows([{ ...mine, online: false, ready: false, reason: "offline" }]);
    expect(offline).toEqual([
      expect.objectContaining({
        label: "Ana's MacBook",
        caption: "Offline · open the desktop app on it",
        disabled: true,
      }),
    ]);
  });

  it("ADR-0106: Personal lists only own devices, each by name, with why one can't create", () => {
    const studio = target({ deviceId: id("e1"), name: "Studio server", mine: true });
    const box = target({
      deviceId: id("e2"),
      name: "Attic box",
      hostKind: "desktop",
      mine: true,
      ready: false,
      reason: "no_root",
    });
    const rows = whereRows([...targets, studio, box], { personal: true });
    expect(rows.map((r) => [r.label, r.caption, r.disabled])).toEqual([
      ["Ana's MacBook", "Your computer · Online", false],
      ["Attic box", "No projects folder · set one up on it", true],
      ["Studio server", "Your server · Online", false],
    ]);
    expect(defaultWhere([...targets, studio], null, { personal: true })).toBe(MINE);
    expect(defaultWhere([company, box], null, { personal: true })).toBeNull();
  });

  it("ADR-0132 chosenTeam: the choice, else the team it was opened from, else Personal on an own computer", () => {
    const own = { ownReady: true };
    // Belonging to a team never shares a new project with it by default.
    expect(chosenTeam(parents, null, undefined, own)).toBe(PERSONAL_PARENT);
    expect(chosenTeam(parents, GROWTH, undefined, own)).toBe(growth);
    expect(chosenTeam(parents, null, DESIGN, own)).toBe(design);
    // No own computer can create one now: the own team, on a server.
    expect(chosenTeam(parents, null)).toBe(marketing);
    expect(chosenTeam(parents, PERSONAL_PARENT, DESIGN)).toBe(PERSONAL_PARENT);
    expect(chosenTeam(parents, null, DESIGN)).toBe(design);
    expect(chosenTeam([design], null)).toBe(design);
    expect(chosenTeam([design], null, undefined, { ownReady: true })).toBe(PERSONAL_PARENT);
    expect(chosenTeam([], null)).toBe(PERSONAL_PARENT);
  });

  it("defaultWhere: the stored device when listed and online, else the first server, else My computer", () => {
    expect(defaultWhere(targets, SERVER)).toBe(SERVER);
    expect(defaultWhere(targets, MINE)).toBe(MINE);
    expect(defaultWhere(targets, OLD)).toBe(BUILD);
    expect(defaultWhere(targets, LEO_MAC)).toBe(BUILD);
    expect(defaultWhere(targets, null)).toBe(BUILD);
    expect(defaultWhere([mine, leoMac], null)).toBe(MINE);
    expect(defaultWhere([{ ...mine, online: false }, company], MINE)).toBe(SERVER);
    expect(defaultWhere([{ ...mine, online: false }], null)).toBeNull();
    expect(defaultWhere([], null)).toBeNull();
  });

  it("in the desktop app, the computer it runs on is named and leads the person's own", () => {
    const attic = target({ deviceId: id("e3"), name: "Attic PC", mine: true, hostKind: "desktop" });
    const here = { personal: true, thisDeviceId: MINE };
    expect(whereRows([attic, mine], here).map((r) => [r.label, r.caption])).toEqual([
      ["Ana's MacBook", "This computer · Online"],
      ["Attic PC", "Your computer · Online"],
    ]);
    // A personal project opens on the computer the person is at, not on the last one used elsewhere.
    expect(defaultWhere([attic, mine], attic.deviceId, here)).toBe(MINE);
    // A team project keeps the remembered choice.
    expect(defaultWhere([company, mine], SERVER, { thisDeviceId: MINE })).toBe(SERVER);
    const update = { ...mine, ready: false, reason: "too_old" as const };
    expect(whereRows([update], here)[0]).toMatchObject({
      caption: "This computer · Needs an update to create projects",
      disabled: true,
    });
    expect(whereRows([{ ...mine, online: false, ready: false, reason: "offline" }], here)[0]?.caption).toBe(
      "This computer · Not connected",
    );
  });

  it("previewLine: the exact D-05 line, with the shared folderSlug", () => {
    expect(previewLine({ team: "Marketing", name: "Spring campaign", where: "Company server" })).toBe(
      "Creates «Marketing / spring-campaign» on Company server",
    );
    expect(previewLine({ team: "Marketing", name: "  ", where: "Company server" })).toBe(
      "Creates «Marketing / …» on Company server",
    );
    expect(
      previewLine({ team: "Marketing", name: "Spring campaign", where: "Ana's MacBook", mine: true }),
    ).toBe("Creates «Marketing / spring-campaign» on your computer");
    expect(previewLine({ team: "Marketing", name: "Café Été", where: "Build box" })).toBe(
      "Creates «Marketing / cafe-ete» on Build box",
    );
  });

  it("nameFieldError: empty and slug-less names", () => {
    expect(nameFieldError("")).toBe("Enter a name");
    expect(nameFieldError("   ")).toBe("Enter a name");
    expect(nameFieldError("🎉")).toBe("Use at least one letter or number.");
    expect(nameFieldError("Spring campaign")).toBeNull();
    // A computer can't announce a project under a name that reads as a path.
    for (const name of ["Web / Q4", "a\\b", "~notes"])
      expect(nameFieldError(name)).toBe("Use a name without / or \\, and not starting with ~.");
  });

  it("remembers the chosen device in ocw.workZone.newProject, ignoring anything malformed", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    } as unknown as Storage;
    expect(readNewProjectPrefs(storage)).toEqual({});
    writeNewProjectPrefs({ deviceId: SERVER }, storage);
    expect(JSON.parse(store.get("ocw.workZone.newProject") ?? "")).toEqual({ deviceId: SERVER });
    expect(readNewProjectPrefs(storage)).toEqual({ deviceId: SERVER });
    store.set("ocw.workZone.newProject", "{nope");
    expect(readNewProjectPrefs(storage)).toEqual({});
    store.set("ocw.workZone.newProject", JSON.stringify({ deviceId: "x".repeat(200) }));
    expect(readNewProjectPrefs(storage)).toEqual({});
    expect(readNewProjectPrefs(null)).toEqual({});
  });
});

describe("NewProjectForm (UI-SPEC § 2.1-2.3)", () => {
  it("renders the title-less body with exactly three fields: Name, Team, Where", () => {
    const out = form();
    const labels = [...out.matchAll(/data-slot="label"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(labels).toEqual(["Name", "Team", "Where"]);
    expect(out).toContain('placeholder="e.g. Spring campaign"');
    expect(out).toContain('data-testid="new-project-parent"');
    expect(out).not.toContain('data-testid="new-project-git-url"');
    expect(out).toContain('data-testid="new-project-submit"');
    expect(text(out)).toContain("Create project");
  });

  it("the Where radiogroup lists servers alphabetically then My computer, the chosen one checked", () => {
    const out = form();
    expect(out).toMatch(/role="radiogroup"[^>]*aria-label="Where"|aria-label="Where"[^>]*role="radiogroup"/);
    expect(out).toContain('data-testid="new-project-where"');
    const rows = [...out.matchAll(/data-testid="where-row"[^>]*data-device-id="([^"]+)"/g)].map((m) => m[1]);
    expect(rows).toEqual([BUILD, SERVER, MINE]);
    expect(out).toContain('aria-label="Company server, Server · Online"');
    expect(out).toContain('aria-label="Ana&#x27;s MacBook, Your computer · Online"');
    expect(out).not.toContain("Leo&#x27;s MacBook");
    expect(out).not.toContain("Old box");
    expect(out).toMatch(new RegExp(`aria-checked="true"[^>]*data-device-id="${SERVER}"`));
  });

  it("the viewer's own offline desktop is listed disabled", () => {
    const out = renderToStaticMarkup(
      <WhereList rows={whereRows([company, { ...mine, online: false }])} value={SERVER} onChange={noop} />,
    );
    expect(out).toMatch(
      new RegExp(`disabled=""[^>]*data-device-id="${MINE}"|data-device-id="${MINE}"[^>]*disabled=""`),
    );
    expect(text(out)).toContain("Offline · open the desktop app on it");
  });

  it("shows the live preview line with the folder name", () => {
    const out = form();
    expect(out).toContain('data-testid="new-project-preview"');
    expect(out).toContain('aria-live="polite"');
    expect(text(out)).toContain("Creates «Marketing / spring-campaign» on Company server");
    const empty = renderToStaticMarkup(<CreationPreview team="Marketing" name="" where="Company server" />);
    expect(text(empty)).toContain("Creates «Marketing / …» on Company server");
    const own = form({ deviceId: MINE });
    // ADR-0106: each computer is named (a person may have several).
    expect(text(own)).toContain("Creates «Marketing / spring-campaign» on Ana's MacBook");
  });

  it("with no device able to create: the none box, the ask sentence, Create without a folder only for managers", () => {
    const none = { devices: [leoMac, old], cloneHosts: HOSTS };
    const out = form({ targets: none, deviceId: null });
    expect(text(out)).toContain("No computer can create projects right now.");
    expect(text(out)).toContain("Ask an admin to turn on project creation on a server.");
    expect(out).not.toContain('href="/settings/devices"');
    expect(out).not.toContain('data-testid="new-project-no-folder"');
    expect(out).not.toContain('data-testid="new-project-preview"');
    expect(out).not.toContain('data-testid="new-project-git-toggle"');

    const admin = form({ targets: none, deviceId: null, canManageWorkZone: true });
    expect(admin).toContain('href="/settings/devices"');
    expect(text(admin)).toContain("Turn it on in Settings › Devices");
    expect(text(admin)).not.toContain("Ask an admin");

    const manager = form({ targets: none, deviceId: null, parent: { ...marketing, viewerCanManage: true } });
    expect(manager).toContain('data-testid="new-project-no-folder"');
    expect(text(manager)).toContain("Create without a folder");
  });

  it("while creating: fields disabled, Spinner + Creating…, Cancel reads Close", () => {
    const out = form({ pending: true });
    expect(text(out)).toContain("Creating…");
    expect(text(out)).toContain("Close");
    expect(out).toMatch(/id="project-name"[^>]*disabled=""|disabled=""[^>]*id="project-name"/);
  });

  it("a form error is announced in place of the status line", () => {
    const out = form({ formError: "Couldn't create the project. Try again." });
    expect(out).toContain('role="alert"');
    expect(text(out)).toContain("Couldn't create the project. Try again.");
  });
});

describe("creation queries (D-07)", () => {
  const creation = (over: Partial<WorkProjectCreation> = {}): WorkProjectCreation => ({
    id: id("d1"),
    state: "pending",
    phase: "creating",
    name: "Spring campaign",
    parentId: MARKETING,
    deviceId: SERVER,
    sourceKind: "empty",
    cloneHost: null,
    error: null,
    unitId: null,
    folderId: null,
    folder: null,
    suffixed: false,
    createdAt: "2026-12-08T10:00:00.000Z",
    expiresAt: "2026-12-08T10:01:00.000Z",
    ...over,
  });

  beforeEach(() => {
    post.mockReset();
    get.mockReset();
  });

  it("posts one WorkProjectCreationRequest to /work-projects/creations", async () => {
    post.mockResolvedValue(creation());
    const body = {
      name: "Spring campaign",
      parentId: MARKETING,
      deviceId: SERVER,
      source: { kind: "empty" },
    } as const;
    await createWorkProjectCreation(body);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]?.[0]).toBe("/api/v1/work-projects/creations");
    expect(post.mock.calls[0]?.[1]).toMatchObject({ body });
  });

  it("reads one creation by id", async () => {
    get.mockResolvedValue(creation());
    await fetchWorkProjectCreation(id("d1"));
    expect(get.mock.calls[0]?.[0]).toBe(`/api/v1/work-projects/creations/${id("d1")}`);
  });

  it("polls every second until done or failed", () => {
    expect(creationPollInterval(undefined)).toBe(1000);
    expect(creationPollInterval(creation())).toBe(1000);
    expect(creationPollInterval(creation({ phase: "cloning" }))).toBe(1000);
    const done = creation({
      state: "done",
      phase: "done",
      unitId: id("e1"),
      folderId: id("e2"),
      folder: "marketing/x",
    });
    expect(creationPollInterval(done)).toBe(false);
    expect(creationPollInterval(creation({ state: "failed", phase: "failed", error: "expired" }))).toBe(
      false,
    );
  });

  it("a work_project.creation user event invalidates that creation only", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    onCreationFrame(qc, { op: "ev", type: EventTypes.workProjectCreation, data: { creationId: id("d1") } });
    expect(spy).toHaveBeenCalledWith({ queryKey: wpcKeys.creation(id("d1")) });
    spy.mockClear();
    onCreationFrame(qc, { op: "ev", type: EventTypes.workProjectUpdated, data: { unitId: id("d1") } });
    onCreationFrame(qc, { op: "ev", type: EventTypes.workProjectCreation, data: { creationId: "nope" } });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("Start from a Git URL (D-05, D-06)", () => {
  const URL = "https://github.com/acme/site";

  it("gitHostsHint: up to four sites joined with or, more folded into a count", () => {
    expect(gitHostsHint(HOSTS)).toBe(
      "Public repositories from github.com, gitlab.com, bitbucket.org or codeberg.org.",
    );
    expect(gitHostsHint([...HOSTS, "git.acme.dev", "*.example.com"])).toBe(
      "Public repositories from github.com, gitlab.com, bitbucket.org and 3 more allowed sites.",
    );
    expect(gitHostsHint(["github.com"])).toBe("Public repositories from github.com.");
    expect(gitHostsHint(["github.com", "gitlab.com"])).toBe(
      "Public repositories from github.com or gitlab.com.",
    );
  });

  it("cloneUrlFieldError: https only, allowed sites, no sign-in details or query", () => {
    expect(cloneUrlFieldError(URL, HOSTS)).toBeNull();
    expect(cloneUrlFieldError("", HOSTS)).toBeNull();
    expect(cloneUrlFieldError("http://github.com/acme/site", HOSTS)?.text).toBe(
      "Use an address that starts with https://",
    );
    expect(cloneUrlFieldError("github.com/acme/site", HOSTS)?.text).toBe(
      "Use an address that starts with https://",
    );
    expect(cloneUrlFieldError("https://git.evil.dev/acme/site", HOSTS)).toEqual({
      kind: "host",
      text: "git.evil.dev isn't on your organization's list of allowed sites.",
    });
    expect(cloneUrlFieldError("https://github.com:8443/acme/site", HOSTS)?.kind).toBe("host");
    expect(cloneUrlFieldError("https://git.acme.dev/a/b", ["*.acme.dev"])).toBeNull();
    expect(cloneUrlFieldError("https://acme.dev/a/b", ["*.acme.dev"])?.kind).toBe("host");
    const signIn = "Remove the sign-in details from the address. Only public repositories can be copied.";
    expect(cloneUrlFieldError("https://u@github.com/acme/site", HOSTS)?.text).toBe(signIn);
    expect(cloneUrlFieldError("https://u:token@github.com/acme/site", HOSTS)?.text).toBe(signIn);
    expect(cloneUrlFieldError("https://github.com/acme/site?x", HOSTS)?.text).toBe(signIn);
    expect(cloneUrlFieldError("https://github.com/acme", HOSTS)?.kind).toBe("invalid");
  });

  it("an empty Name becomes the repository name on blur, never overwriting a typed one", () => {
    expect(nameAfterUrlBlur("", false, URL, HOSTS)).toBe("site");
    expect(nameAfterUrlBlur("", false, "https://github.com/acme/site.git", HOSTS)).toBe("site");
    expect(nameAfterUrlBlur("Spring campaign", true, URL, HOSTS)).toBe("Spring campaign");
    expect(nameAfterUrlBlur("", true, URL, HOSTS)).toBe("");
    expect(nameAfterUrlBlur("", false, "http://github.com/acme/site", HOSTS)).toBe("");
  });

  it("the request copies from Git only with the disclosure open and a valid URL", () => {
    const base = { name: "", parentId: MARKETING, deviceId: SERVER, url: URL, hosts: HOSTS };
    expect(buildCreationRequest({ ...base, gitOpen: true })).toEqual({
      name: "site",
      parentId: MARKETING,
      deviceId: SERVER,
      source: { kind: "clone", url: URL },
    });
    expect(buildCreationRequest({ ...base, name: "Spring campaign", gitOpen: false }).source).toEqual({
      kind: "empty",
    });
  });

  it("closing the disclosure clears the URL", () => {
    expect(gitTogglePatch(false)).toEqual({ gitOpen: true });
    expect(gitTogglePatch(true)).toEqual({ gitOpen: false, url: "", urlError: undefined });
  });

  it("closed by default: the toggle only, with aria-expanded and aria-controls", () => {
    const out = form();
    expect(out).toContain('data-testid="new-project-git-toggle"');
    expect(out).toContain('aria-expanded="false"');
    expect(out).toContain('aria-controls="new-project-git"');
    expect(text(out)).toContain("Start from a Git URL");
    expect(out).not.toContain('data-testid="new-project-git-url"');
    expect(form({ targets: { devices: targets, cloneHosts: [] } })).not.toContain("new-project-git-toggle");
  });

  it("open with a valid URL: the field, the hint and the Copies line", () => {
    const out = form({ draft: { ...EMPTY_DRAFT, gitOpen: true, url: URL } });
    expect(out).toContain('aria-expanded="true"');
    expect(out).toContain('id="new-project-git"');
    expect(out).toContain('data-testid="new-project-git-url"');
    expect(out).toContain('inputMode="url"');
    expect(text(out)).toContain(
      "Public repositories from github.com, gitlab.com, bitbucket.org or codeberg.org.",
    );
    expect(text(out)).toContain("Copies acme/site into «Marketing / site» on Company server");
    const typed = form({
      draft: { ...EMPTY_DRAFT, name: "Spring campaign", nameTyped: true, gitOpen: true, url: URL },
    });
    expect(text(typed)).toContain("Copies acme/site into «Marketing / spring-campaign» on Company server");
    const bad = form({ draft: { ...EMPTY_DRAFT, gitOpen: true, url: "http://github.com/acme/site" } });
    expect(text(bad)).toContain("Creates «Marketing / …» on Company server");
  });

  it("a host error links admins to the list; a server field error shows under the field", () => {
    const host = "https://git.evil.dev/acme/site";
    const err = cloneUrlFieldError(host, HOSTS)?.text;
    const member = renderToStaticMarkup(
      <GitUrlDisclosure
        open
        url={host}
        hosts={HOSTS}
        error={err}
        errorKind="host"
        canManageWorkZone={false}
        onToggle={noop}
        onUrlChange={noop}
        onUrlBlur={noop}
      />,
    );
    expect(text(member)).toContain("git.evil.dev isn't on your organization's list of allowed sites.");
    expect(member).not.toContain("Edit the list");
    const admin = renderToStaticMarkup(
      <GitUrlDisclosure
        open
        url={host}
        hosts={HOSTS}
        error={err}
        errorKind="host"
        canManageWorkZone
        onToggle={noop}
        onUrlChange={noop}
        onUrlBlur={noop}
      />,
    );
    expect(admin).toContain('href="/settings/work-zone-policy#clone-hosts"');
    expect(text(admin)).toContain("Edit the list");
    expect(admin).toContain('aria-invalid="true"');
  });

  it("from New session, a created project hands its folder back (onProjectCreated)", () => {
    const got: string[] = [];
    folderCallback((folderId) => got.push(folderId))({ unitId: id("e1"), folderId: id("e2"), name: "x" });
    folderCallback(undefined)({ unitId: id("e1"), folderId: id("e3"), name: "x" });
    expect(got).toEqual([id("e2")]);
  });
});
