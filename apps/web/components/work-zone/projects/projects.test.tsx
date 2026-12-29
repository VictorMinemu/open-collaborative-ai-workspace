import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Project, WorkProjectDetail, WorkProjectIndex, WorkSession } from "@ocw/contracts";
import { QueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "@/lib/api";
import {
  archivePath,
  PROJECT_ARCHIVED_TEXT,
  settleArchive,
  workProjectErrorMessage,
  wpKeys,
} from "@/lib/work-project-queries";
import { wzKeys } from "@/lib/workzone-queries";
import { chosenParent, NEW_PROJECT_COPY, parentLabel } from "./new-project-dialog";
import { repoCount, teamCaption, trailText } from "./project-labels";
import {
  ARCHIVED_COPY,
  addActionsLabel,
  archivedLine,
  NO_ACCESS_COPY,
  PROJECT_ACTIONS_COPY,
  ProjectArchivedBanner,
  ProjectHeaderActions,
  ProjectNoAccess,
} from "./project-page";
import {
  NewSessionAction,
  newSessionTarget,
  ProjectSessionsBody,
  projectSessions,
  SESSIONS_COPY,
  SESSIONS_PAGE,
} from "./project-sessions";
import { ARCHIVE_COPY, ProjectArchiveBody } from "./project-settings";
import { INDEX_COPY, ProjectsIndexBody } from "./projects-index";

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown } & Record<string, unknown>) => (
    <a href={href} {...(rest as object)}>
      {children as never}
    </a>
  ),
}));

/**
 * The Work Zone project pages (07.9-11, UI-SPEC Surface 4 part 1, D-01, D-10, D-13, D-14): every state of the index and
 * the Sessions tab, as static markup. The API decides what is listed; these components only render it.
 */

const html = (node: React.ReactElement) => renderToStaticMarkup(node);
/** Visible words only (tags stripped, entities of the copy decoded). */
const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const PORTAL = "01a11635-d6e7-7c87-9f17-0000000000d1";
const OTHER = "01a11635-d6e7-7c87-9f17-0000000000d2";
const REPO = "01a11635-d6e7-7c87-9f17-0000000000b1";
const REPO2 = "01a11635-d6e7-7c87-9f17-0000000000b2";
const DEVICE = "01a11635-d6e7-7c87-9f17-0000000000c1";
const ANA = "01a11635-d6e7-7c87-9f17-0000000000a1";

/** 07.10 (R1): where a project sits and how the viewer belongs; the index page itself does not read them. */
const where = {
  parent: { id: "01a11635-d6e7-7c87-9f17-0000000000e2", name: "Web", kind: "team" },
  top: {
    id: "01a11635-d6e7-7c87-9f17-0000000000e1",
    name: "Engineering",
    kind: "department",
    viewerIsMember: true,
  },
  membership: "member",
} as const;

const index = (over: Partial<WorkProjectIndex> = {}): WorkProjectIndex => ({
  teamProjects: [
    {
      id: PORTAL,
      name: "Customer portal",
      trail: ["Engineering", "Web"],
      peopleCount: 3,
      repoCount: 2,
      ...where,
    },
  ],
  personalRepos: [
    {
      projectId: REPO,
      name: "scratch",
      deviceId: DEVICE,
      deviceName: "Víctor's MacBook",
      deviceOnline: true,
    },
  ],
  viewerCan: { create: false },
  ...over,
});

const repo = (
  over: Partial<WorkProjectDetail["repos"][number]> = {},
): WorkProjectDetail["repos"][number] => ({
  projectId: REPO,
  name: "web-app",
  deviceId: DEVICE,
  deviceName: "Ana's MacBook",
  deviceOnline: true,
  branch: "main",
  available: true,
  ...over,
});

const detail = (over: Partial<WorkProjectDetail> = {}): WorkProjectDetail => ({
  id: PORTAL,
  name: "Customer portal",
  parentId: OTHER,
  trail: ["Engineering", "Web"],
  defaultVisibility: "project",
  access: { count: 3, people: [] },
  teams: [],
  repos: [repo()],
  viewerCan: { manage: false, assignTeams: false, members: false },
  ...over,
});

let n = 0;
function session(over: Partial<WorkSession> = {}): WorkSession {
  n += 1;
  const id = `01a11635-d6e7-7c87-9f17-${String(n).padStart(12, "0")}`;
  return {
    id,
    conversationId: id,
    projectId: REPO,
    projectName: "web-app",
    deviceId: DEVICE,
    deviceName: "Ana's MacBook",
    deviceOnline: true,
    runtime: "claude-code",
    model: null,
    permissionMode: "default",
    worktree: false,
    branch: "fix/login",
    status: "idle",
    title: `Session ${n}`,
    titleSource: "user",
    createdBy: ANA,
    createdByName: "Ana Ruiz",
    queuedCount: 0,
    pendingApprovals: 0,
    lastError: null,
    settings: {} as WorkSession["settings"],
    fullAccess: false,
    runningSince: null,
    diffStat: null,
    createdAt: "2026-10-22T11:00:00Z",
    updatedAt: `2026-10-22T11:${String(n % 60).padStart(2, "0")}:00Z`,
    visibility: { kind: "project", activeCount: 0, differsFromDefault: false, firstTeamName: null },
    teamProject: { id: PORTAL, name: "Customer portal" },
    ...over,
  };
}

const device = (over: Partial<Project> = {}): Project => ({
  id: REPO,
  deviceId: DEVICE,
  deviceName: "Ana's MacBook",
  deviceOnline: true,
  name: "web-app",
  gitRemote: null,
  defaultBranch: "main",
  available: true,
  createdAt: "2026-10-22T10:00:00Z",
  teamProject: { id: PORTAL, name: "Customer portal", defaultVisibility: "project" },
  ...over,
});

const noop = () => {};

describe("labels", () => {
  it("uses singulars for one and words zero folders", () => {
    expect(teamCaption({ trail: ["Engineering", "Web"], peopleCount: 3, repoCount: 2 })).toBe(
      "Engineering › Web · 3 people · 2 folders",
    );
    expect(teamCaption({ trail: ["Web"], peopleCount: 1, repoCount: 1 })).toBe("Web · 1 person · 1 folder");
    expect(teamCaption({ trail: ["Web"], peopleCount: 3, repoCount: 0 })).toBe("Web · 3 people · No folders");
    expect(repoCount(0)).toBe("No folders");
    expect(trailText([])).toBe("");
    expect(parentLabel({ name: "Web", trail: ["Engineering"] })).toBe("Engineering › Web");
    expect(parentLabel({ name: "Engineering", trail: [] })).toBe("Engineering");
  });
});

describe("ProjectsIndexBody", () => {
  it("lists team rows linking to their page, with the caption, and personal rows with New session", () => {
    const out = html(<ProjectsIndexBody data={index()} onNewSession={noop} />);
    expect(out).toContain('data-testid="projects-index-body"');
    expect(out).toContain(`data-testid="project-row-${PORTAL}"`);
    expect(out).toContain(`href="/work-zone/projects/${PORTAL}"`);
    expect(out).toContain('title="Customer portal"');
    expect(text(out)).toContain("Engineering › Web · 3 people · 2 folders");
    expect(out).toContain(`data-testid="personal-row-${REPO}"`);
    expect(text(out)).toContain("Víctor's MacBook");
    expect(text(out)).toContain("Online");
    expect(out).toContain('aria-label="New session in scratch"');
    expect(text(out)).toContain("Personal folders");
    expect(text(out)).toContain("Folders on your computers, outside any team project.");
    expect(text(out)).not.toMatch(/repositor/i);
    // No default-visibility badge on any row (N2).
    expect(text(out)).not.toMatch(/Default|Visible to/);
  });

  it("shares only the viewer's own folders, and lists the ones shared with them apart (ADR-0127)", () => {
    const base = index().personalRepos[0]!;
    const out = html(
      <ProjectsIndexBody
        data={index({
          personalRepos: [
            { ...base, sharedWith: 2 },
            { ...base, projectId: REPO2, name: "notes", sharedBy: { userId: ANA, name: "Ana Ruiz" } },
          ],
        })}
        onNewSession={noop}
        onShare={noop}
      />,
    );
    expect(out).toContain('aria-label="Share scratch"');
    expect(text(out)).toContain("Shared with 2");
    expect(out).not.toContain('aria-label="Share notes"');
    expect(out.indexOf('data-testid="shared-folders"')).toBeLessThan(out.indexOf(`personal-row-${REPO2}`));
    expect(text(out)).toContain("Shared by Ana Ruiz");
    // Nobody yet: no count, and the section of shared folders is not there at all.
    const alone = html(<ProjectsIndexBody data={index()} onNewSession={noop} onShare={noop} />);
    expect(alone).not.toContain("folder-sharing");
    expect(alone).not.toContain("shared-folders");
  });

  it("removes only the viewer's own folders, and lists archived projects to restore or delete (ADR-0132)", () => {
    const base = index().personalRepos[0]!;
    const out = html(
      <ProjectsIndexBody
        data={index({
          archivedProjects: [
            { id: OTHER, name: "Old campaign", trail: ["Growth"], archivedAt: "2026-12-26T10:00:00Z" },
          ],
          personalRepos: [
            { ...base, sharedWith: 0 },
            { ...base, projectId: REPO2, name: "notes", sharedBy: { userId: ANA, name: "Ana Ruiz" } },
          ],
        })}
        onNewSession={noop}
        onRemove={noop}
      />,
    );
    expect(out).toContain('aria-label="Remove scratch from Tandem"');
    expect(out).not.toContain('aria-label="Remove notes from Tandem"');
    expect(out).toContain(`href="/work-zone/projects/${OTHER}?tab=settings"`);
    expect(text(out)).toContain("Archived Open one to restore it or delete it.");
    // Nothing archived, or an older API: no section.
    expect(html(<ProjectsIndexBody data={index()} onNewSession={noop} />)).not.toContain("archived-projects");
  });

  it("shows the team empty state with its body, and the personal dashed box", () => {
    const out = html(
      <ProjectsIndexBody data={index({ teamProjects: [], personalRepos: [] })} onNewSession={noop} />,
    );
    expect(text(out)).toContain("No team projects yet");
    // Without the right to create, the body says whom to ask (UI-SPEC Copywriting, "No right to create").
    expect(text(out)).toContain("Ask your team lead to add you to a project.");
    expect(text(out)).toContain("No personal folders yet.");
    expect(text(out)).not.toContain("New project");
  });

  it("offers New project in the empty state only when the API says the viewer may create one", () => {
    const out = html(
      <ProjectsIndexBody data={index({ teamProjects: [] })} onNewProject={noop} onNewSession={noop} />,
    );
    expect(text(out)).toContain("New project");
    expect(text(out)).toContain(
      "Create one for your team: a shared folder where everyone can see and steer sessions.",
    );
    expect(INDEX_COPY.emptyBody).toBe(
      "Create one for your team: a shared folder where everyone can see and steer sessions.",
    );
  });

  it("captions one person and one repository in the singular, none as No repositories", () => {
    const out = html(
      <ProjectsIndexBody
        data={index({
          teamProjects: [
            { id: PORTAL, name: "Solo", trail: ["Web"], peopleCount: 1, repoCount: 1, ...where },
            { id: OTHER, name: "Empty", trail: ["Web"], peopleCount: 3, repoCount: 0, ...where },
          ],
        })}
        onNewSession={noop}
      />,
    );
    expect(text(out)).toContain("1 person · 1 folder");
    expect(text(out)).toContain("3 people · No folders");
  });

  it("shows two skeleton rows per section while loading", () => {
    const out = html(<ProjectsIndexBody data={undefined} onNewSession={noop} />);
    expect(out.match(/data-slot="skeleton"|animate-pulse/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
  });
});

describe("the project's sessions", () => {
  it("keeps only this team project's sessions from the authorized list, newest first", () => {
    const a = session({ updatedAt: "2026-10-22T10:00:00Z" });
    const b = session({ updatedAt: "2026-10-22T12:00:00Z" });
    const other = session({ teamProject: { id: OTHER, name: "Payments" } });
    const personal = session({ teamProject: null });
    expect(projectSessions([a, other, b, personal], PORTAL).map((s) => s.id)).toEqual([b.id, a.id]);
  });

  it("lists rows with the footnote, never the empty state", () => {
    const rows = [session(), session()];
    const out = html(
      <ProjectSessionsBody
        project={detail()}
        sessions={rows}
        viewerId={ANA}
        target={{ kind: "ready", projectId: REPO }}
        onStart={noop}
      />,
    );
    expect(out.match(/data-testid="project-session-row"/g)).toHaveLength(2);
    expect(text(out)).toContain(SESSIONS_COPY.footnote);
    expect(text(out)).not.toContain("No sessions you can see");
    // The row is WorkZoneHome's: "{repo} · {device} · {relative}" and a link to the session.
    expect(out).toContain(`href="/work-zone/${rows[0]?.id}"`);
    expect(text(out)).toContain("web-app");
  });

  it("shows the sidebar marker on a session whose audience differs from the default", () => {
    const out = html(
      <ProjectSessionsBody
        project={detail()}
        sessions={[
          session({
            visibility: { kind: "owner", activeCount: 0, differsFromDefault: true, firstTeamName: null },
          }),
        ]}
        viewerId={ANA}
        target={{ kind: "ready", projectId: REPO }}
        onStart={noop}
      />,
    );
    expect(out).toContain('data-testid="visibility-marker"');
    expect(text(out)).toContain(", only visible to you");
  });

  it(`shows ${SESSIONS_PAGE} rows, then Show more`, () => {
    const rows = Array.from({ length: SESSIONS_PAGE + 3 }, () => session());
    const out = html(
      <ProjectSessionsBody
        project={detail()}
        sessions={rows}
        viewerId={ANA}
        target={{ kind: "absent" }}
        onStart={noop}
      />,
    );
    expect(out.match(/data-testid="project-session-row"/g)).toHaveLength(SESSIONS_PAGE);
    expect(out).toContain('data-testid="project-sessions-more"');
    expect(text(out)).toContain("Show more");
  });

  it("without visible sessions: the empty state carries the footnote sentence and New session; no footnote line", () => {
    const out = html(
      <ProjectSessionsBody
        project={detail()}
        sessions={[session({ teamProject: { id: OTHER, name: "Payments" } })]}
        viewerId={ANA}
        target={{ kind: "ready", projectId: REPO }}
        onStart={noop}
      />,
    );
    expect(text(out)).toContain("No sessions you can see");
    expect(text(out)).toContain("Start one. Sessions people keep to themselves don't appear here.");
    expect(out).not.toContain('data-testid="project-sessions-footnote"');
    expect(out).toContain('data-testid="project-new-session"');
  });

  it("without folders: No folders yet, worded for editors and naming whom to ask for everyone else (P5)", () => {
    const editor = html(
      <ProjectSessionsBody
        project={detail({ repos: [], viewerCan: { manage: true, assignTeams: true, members: true } })}
        sessions={[]}
        viewerId={ANA}
        target={{ kind: "absent" }}
        onStart={noop}
      />,
    );
    expect(text(editor)).toContain("No folders yet");
    expect(text(editor)).toContain("Add a folder so the team can start sessions here.");
    const member = html(
      <ProjectSessionsBody
        project={detail({ repos: [], leads: [{ userId: ANA, displayName: "Ana Ruiz" }] })}
        sessions={[]}
        viewerId={null}
        target={{ kind: "absent" }}
        onStart={noop}
      />,
    );
    expect(text(member)).toContain("Ask Ana Ruiz to add a folder.");
    expect(SESSIONS_COPY.noReposOther(null)).toBe("Ask an admin to add a folder.");
    expect(text(member)).not.toContain("No sessions you can see");
    expect(member).not.toContain('data-testid="project-sessions-footnote"');
  });

  it("shows three skeleton rows while the list loads", () => {
    const out = html(
      <ProjectSessionsBody
        project={detail()}
        sessions={undefined}
        viewerId={ANA}
        target={{ kind: "absent" }}
        onStart={noop}
      />,
    );
    expect(out).toContain('data-testid="project-sessions-loading"');
  });
});

describe("New session on a project", () => {
  it("preselects the first online repository the viewer can start on", () => {
    expect(
      newSessionTarget(detail({ repos: [repo(), repo({ projectId: REPO2 })] }), [
        device({ deviceOnline: false }),
        device({ id: REPO2 }),
      ]),
    ).toEqual({ kind: "ready", projectId: REPO2 });
  });

  it("is absent without repositories, or when the viewer can start on none of them", () => {
    expect(newSessionTarget(detail({ repos: [] }), [device()])).toEqual({ kind: "absent" });
    expect(newSessionTarget(detail(), [])).toEqual({ kind: "absent" });
    expect(newSessionTarget(detail(), undefined)).toEqual({ kind: "absent" });
    expect(newSessionTarget(detail(), [device({ teamProject: null })])).toEqual({ kind: "absent" });
    expect(newSessionTarget(detail(), [device({ available: false })])).toEqual({ kind: "absent" });
    expect(
      html(<NewSessionAction projectName="Customer portal" target={{ kind: "absent" }} onStart={noop} />),
    ).toBe("");
  });

  it("is disabled with the reason when none is online", () => {
    expect(newSessionTarget(detail(), [device({ deviceOnline: false })])).toEqual({ kind: "offline" });
    const out = html(
      <NewSessionAction projectName="Customer portal" target={{ kind: "offline" }} onStart={noop} />,
    );
    expect(out).toMatch(/data-disabled|aria-disabled="true"|disabled=""/);
    expect(text(out)).toContain("No computer with a folder of Customer portal is online right now.");
    expect(out).toContain("aria-describedby");
  });
});

describe("the project header: Add people and Add team (D-15, UI-SPEC § 5.1)", () => {
  const ALL = { manage: true, assignTeams: true, members: true };
  const header = (viewerCan: WorkProjectDetail["viewerCan"]) =>
    html(
      <ProjectHeaderActions
        project={detail({ viewerCan })}
        onAddPeople={noop}
        onAddTeam={noop}
        newSession={<button type="button" data-testid="project-new-session" />}
      />,
    );

  it("with both rights: Add people, Add team, then New session last; one phone button for both", () => {
    const out = header(ALL);
    expect(out).toContain('data-testid="project-add-people"');
    expect(out).toContain('data-testid="project-add-team"');
    const order = ["project-add-people", "project-add-team", "project-new-session"].map((id) =>
      out.indexOf(`data-testid="${id}"`),
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(out.indexOf('data-testid="project-add-menu"')).toBeLessThan(
      out.indexOf('data-testid="project-new-session"'),
    );
    expect(out).toMatch(
      /data-testid="project-add-menu"[^>]*aria-label="Add people or teams"|aria-label="Add people or teams"[^>]*data-testid="project-add-menu"/,
    );
    expect(text(out)).toContain("Add people");
    expect(text(out)).toContain("Add team");
  });

  it("names the phone button after the one action the viewer has", () => {
    expect(addActionsLabel({ members: true, assignTeams: true })).toBe(PROJECT_ACTIONS_COPY.both);
    expect(addActionsLabel({ members: true, assignTeams: false })).toBe("Add people");
    expect(addActionsLabel({ members: false, assignTeams: true })).toBe("Add team");
    expect(addActionsLabel({ members: false, assignTeams: false })).toBeNull();
    const people = header({ ...ALL, assignTeams: false });
    expect(people).toContain('data-testid="project-add-people"');
    expect(people).not.toContain('data-testid="project-add-team"');
    expect(people).toMatch(/aria-label="Add people"/);
    expect(people).not.toContain("Add people or teams");
  });

  it("without either right: only New session (the API decides, never a role check)", () => {
    const out = header({ manage: true, assignTeams: false, members: false });
    for (const id of ["project-add-people", "project-add-team", "project-add-menu"]) {
      expect(out).not.toContain(`data-testid="${id}"`);
    }
    expect(out).toContain('data-testid="project-new-session"');
  });
});

describe("archive and restore (D-17)", () => {
  const LEA = "01a11635-d6e7-7c87-9f17-0000000000a2";
  const archived = { at: "2026-12-01T12:00:00Z", byUserId: LEA, byName: "Lea Park" };
  const manager = { manage: true, assignTeams: true, members: true, archive: true };

  it("managers get Archive project in Settings with what it does; nobody else, and not once archived", () => {
    const out = html(
      <ProjectArchiveBody project={detail({ viewerCan: manager })} pending={false} onArchive={noop} />,
    );
    expect(out).toContain('data-testid="project-archive"');
    expect(text(out)).toContain("Archive project");
    expect(text(out)).toContain("Hides it from lists and stops new sessions. Nothing is deleted.");
    expect(
      html(
        <ProjectArchiveBody
          project={detail({ viewerCan: { ...manager, archive: false } })}
          pending={false}
          onArchive={noop}
        />,
      ),
    ).toBe("");
    // An older API without the key offers nothing.
    expect(html(<ProjectArchiveBody project={detail()} pending={false} onArchive={noop} />)).toBe("");
    expect(
      html(
        <ProjectArchiveBody
          project={detail({ viewerCan: manager, archived })}
          pending={false}
          onArchive={noop}
        />,
      ),
    ).toBe("");
    expect(ARCHIVE_COPY.archived("Customer portal")).toBe("Customer portal archived");
    expect(ARCHIVE_COPY.undo).toBe("Undo");
  });

  it("an archived project's page says who archived it and when; managers get Restore, members only the banner", () => {
    expect(archivedLine(archived)).toBe("Archived by Lea Park · Dec 1, 2026");
    const lead = html(
      <ProjectArchivedBanner archived={archived} canRestore pending={false} onRestore={noop} />,
    );
    expect(lead).toContain('data-testid="project-archived-banner"');
    expect(text(lead)).toContain("Archived by Lea Park · Dec 1, 2026");
    expect(lead).toContain('data-testid="project-restore"');
    expect(text(lead)).toContain(ARCHIVED_COPY.restore);
    const member = html(
      <ProjectArchivedBanner archived={archived} canRestore={false} pending={false} onRestore={noop} />,
    );
    expect(member).toContain('data-testid="project-archived-banner"');
    expect(member).not.toContain('data-testid="project-restore"');
  });

  it("an archived project's Sessions tab says no new session starts, never 'Start one' (D-17)", () => {
    for (const repos of [[repo()], []]) {
      const out = text(
        html(
          <ProjectSessionsBody
            project={detail({ archived, repos, viewerCan: manager })}
            sessions={[]}
            viewerId={ANA}
            target={{ kind: "absent" }}
            onStart={noop}
          />,
        ),
      );
      expect(out).toContain("This project is archived, so no new sessions start here.");
      expect(out).not.toContain("Start one");
      expect(out).not.toContain("Add a folder");
    }
    // Its sessions stay listed.
    const listed = html(
      <ProjectSessionsBody
        project={detail({ archived })}
        sessions={[session()]}
        viewerId={ANA}
        target={{ kind: "absent" }}
        onStart={noop}
      />,
    );
    expect(listed.match(/data-testid="project-session-row"/g)).toHaveLength(1);
  });

  it("hides New session on an archived project (the API refuses it anyway)", () => {
    expect(newSessionTarget(detail({ archived }), [device()])).toEqual({ kind: "absent" });
    expect(newSessionTarget(detail({ archived: null }), [device()])).toEqual({
      kind: "ready",
      projectId: REPO,
    });
  });

  it("maps a 409 project_archived to one short sentence; other errors keep the API's message", () => {
    expect(PROJECT_ARCHIVED_TEXT).toBe("This project is archived.");
    expect(
      workProjectErrorMessage(
        new ApiRequestError(409, "project_archived", "This project is archived. Ask one…"),
      ),
    ).toBe("This project is archived.");
    expect(workProjectErrorMessage(new ApiRequestError(403, "forbidden", "Not allowed"))).toBe("Not allowed");
  });

  it("archive and restore POST to their routes and refresh the page, the lists, the parents and GET /projects", () => {
    expect(archivePath(PORTAL, true)).toBe(`/api/v1/work-projects/${PORTAL}/archive`);
    expect(archivePath(PORTAL, false)).toBe(`/api/v1/work-projects/${PORTAL}/restore`);
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const after = detail({ archived });
    settleArchive(qc, after);
    expect(qc.getQueryData(wpKeys.project(PORTAL))).toEqual(after);
    const keys = invalidate.mock.calls.map(([f]) => JSON.stringify(f?.queryKey));
    for (const key of [wpKeys.index, wpKeys.parents, wzKeys.projects]) {
      expect(keys).toContain(JSON.stringify(key));
    }
  });
});

describe("no access", () => {
  // U-6, T-07.9-11-01: this page answers outsiders and unknown ids alike, so it names nobody (naming a lead would
  // reveal that the project exists). Everyone who may add people opens the full page instead (D-15).
  it("is one state for forbidden and unknown ids, with Back to projects", () => {
    const out = html(<ProjectNoAccess />);
    expect(text(out)).toContain(NO_ACCESS_COPY.title);
    expect(text(out)).toContain("You're not in this project");
    expect(text(out)).toContain("Ask a project lead to add you.");
    expect(out).toContain('href="/work-zone/projects"');
    expect(text(out)).toContain("Back to projects");
  });
});

describe("NewProjectDialog", () => {
  it("has no Top level option (D-13) and the UI-SPEC copy", () => {
    const source = readFileSync(join(import.meta.dirname, "new-project-dialog.tsx"), "utf8");
    expect(source).not.toMatch(/Top level/i);
    expect(NEW_PROJECT_COPY.placeholder).toBe("e.g. Spring campaign");
    expect(NEW_PROJECT_COPY.nameMissing).toBe("Enter a name");
    expect(NEW_PROJECT_COPY.created("Customer portal")).toBe("Customer portal created");
    expect(NEW_PROJECT_COPY.submit).toBe("Create project");
  });

  // 07.10-05 (R6): the section "+" preselects its unit; a unit the viewer may not use is ignored, never forced.
  it("preselects defaultParentId only when it is one of the viewer's parents; the person's choice wins", () => {
    const web = { id: "01a11635-d6e7-7c87-9f17-0000000000e2", name: "Web" };
    const api = { id: "01a11635-d6e7-7c87-9f17-0000000000e3", name: "API" };
    const parents = [api, web];
    expect(chosenParent(parents, null)).toBe(api);
    expect(chosenParent(parents, null, web.id)).toBe(web);
    expect(chosenParent(parents, null, "01a11635-d6e7-7c87-9f17-00000000dead")).toBe(api);
    expect(chosenParent(parents, api.id, web.id)).toBe(api);
    expect(chosenParent([], null, web.id)).toBeNull();
  });
});
