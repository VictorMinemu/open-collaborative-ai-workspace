import type { WorkProjectIndex, WorkProjectSummary, WorkSession } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import * as legacy from "../session-sidebar";
import {
  buildWorkZoneSidebar,
  elapsedLabel,
  isActiveSession,
  isSettledAway,
  liveCount,
  NEEDS_YOU_CAP,
  needsViewer,
  orderActiveSessions,
  PERSONAL_REPO_CAP,
  projectInitials,
  rowProject,
  rowStatusText,
  SECTION_PROJECT_CAP,
  SETTLED_PAGE,
  type SidebarInput,
  SUB_ROW_CAP,
  searchSidebar,
  shortAgo,
} from "./model";
import { moveToSlot, orderToSave } from "./order";
import { sectionKeyOf } from "./use-sidebar-collapse";

/**
 * The Work Zone sidebar model (07.10-03, UI-SPEC § 4-§ 7, PD-07): a pure grouping of what `/work-sessions` and
 * `/work-projects` returned. It never decides access; it only places rows.
 */

const NOW = Date.parse("2026-10-27T12:00:00Z");
const VIEWER = "01a11635-d6e7-7c87-9f17-0000000000a1";
const OTHER = "01a11635-d6e7-7c87-9f17-0000000000a2";

const ENG = { id: "01a11635-d6e7-7c87-9f17-0000000000e1", name: "Engineering", kind: "department" } as const;
const OPS = { id: "01a11635-d6e7-7c87-9f17-0000000000e2", name: "Operations", kind: "department" } as const;
const ADS = { id: "01a11635-d6e7-7c87-9f17-0000000000e3", name: "Ads", kind: "department" } as const;
const WEB = { id: "01a11635-d6e7-7c87-9f17-0000000000f1", name: "Web", kind: "team" } as const;

type Unit = { id: string; name: string; kind: "team" | "department" };

let n = 0;
const uid = (prefix: string) => {
  n += 1;
  return `01a11635-d6e7-7c87-9f17-${prefix}${String(n).padStart(10, "0")}`;
};

function project(
  name: string,
  over: Partial<Omit<WorkProjectSummary, "top">> & { top?: Unit; viewerIsMember?: boolean } = {},
): WorkProjectSummary {
  const { top = ENG, viewerIsMember = true, ...rest } = over;
  return {
    id: uid("d1"),
    name,
    trail: [top.name],
    peopleCount: 2,
    repoCount: 1,
    parent: top,
    membership: "member",
    ...rest,
    top: { ...top, viewerIsMember },
  };
}

function session(over: Partial<WorkSession> = {}): WorkSession {
  const id = uid("c1");
  return {
    id,
    conversationId: id,
    projectId: "01a11635-d6e7-7c87-9f17-0000000000b1",
    projectName: "web-app",
    deviceId: "01a11635-d6e7-7c87-9f17-0000000000c1",
    deviceName: "Ana's MacBook",
    deviceOnline: true,
    runtime: "claude-code",
    model: null,
    permissionMode: "default",
    worktree: false,
    branch: "main",
    status: "idle",
    title: "A session",
    titleSource: "user",
    createdBy: OTHER,
    createdByName: "Leo Park",
    queuedCount: 0,
    pendingApprovals: 0,
    lastError: null,
    settings: {} as WorkSession["settings"],
    fullAccess: false,
    runningSince: null,
    diffStat: null,
    createdAt: "2026-10-27T10:00:00Z",
    updatedAt: "2026-10-27T11:00:00Z",
    teamProject: null,
    ...over,
  };
}

const at = (p: WorkProjectSummary) => ({ id: p.id, name: p.name });

function index(teamProjects: WorkProjectSummary[], over: Partial<WorkProjectIndex> = {}): WorkProjectIndex {
  return { teamProjects, personalRepos: [], viewerCan: { create: false }, ...over };
}

function build(over: Partial<SidebarInput>) {
  return buildWorkZoneSidebar({
    sessions: [],
    index: index([]),
    viewerId: VIEWER,
    now: NOW,
    openSessionId: null,
    openProjectId: null,
    collapsed: new Set(),
    expanded: new Set(),
    ...over,
  });
}

describe("department sections (D-01, D-02, UI-SPEC § 4)", () => {
  it("groups the viewer's member, team and lead projects under their top unit; manager projects are never rows", () => {
    const portal = project("Customer portal", { parent: WEB });
    const billing = project("Billing", { top: OPS, membership: "team" });
    const led = project("Design system", { membership: "lead" });
    const managed = project("Payroll", { membership: "manager" });
    const onlyManaged = project("Ledger", { top: ADS, membership: "manager" });
    const model = build({ index: index([managed, portal, billing, led, onlyManaged]) });
    expect(model.sections.map((s) => [s.key, s.title])).toEqual([
      [ENG.id, "Engineering"],
      [OPS.id, "Operations"],
    ]);
    expect(model.sections[0]?.projects.map((p) => p.name)).toEqual(["Customer portal", "Design system"]);
    expect(model.sections[1]?.projects.map((p) => p.name)).toEqual(["Billing"]);
    const names = model.sections.flatMap((s) => s.projects.map((p) => p.name));
    expect(names).not.toContain("Payroll");
    expect(names).not.toContain("Ledger");
  });

  it("puts the viewer's own departments first, then the rest, each alphabetically (numeric, accent-blind)", () => {
    const ops9: Unit = { id: uid("e9"), name: "Ops 9", kind: "department" };
    const ops10: Unit = { id: uid("e9"), name: "Ops 10", kind: "department" };
    const eclair: Unit = { id: uid("e9"), name: "Éclair", kind: "department" };
    const model = build({
      index: index([
        project("a", { top: ops10, viewerIsMember: false }),
        project("b", { top: ops9, viewerIsMember: false }),
        project("c", { top: OPS }),
        project("d", { top: eclair }),
        project("e", { top: ADS, viewerIsMember: false }),
      ]),
    });
    expect(model.sections.map((s) => s.title)).toEqual(["Éclair", "Operations", "Ads", "Ops 9", "Ops 10"]);
    expect(model.sections.map((s) => s.viewerIsMember)).toEqual([true, true, false, false, false]);
  });

  it("orders projects alphabetically and gives a team pill only to a project below its department", () => {
    const model = build({
      index: index([
        project("zeta"),
        project("Customer portal", { parent: WEB }),
        project("alpha"),
        project("Beta 10"),
        project("Beta 9"),
      ]),
    });
    const rows = model.sections[0]?.projects ?? [];
    expect(rows.map((p) => p.name)).toEqual(["alpha", "Beta 9", "Beta 10", "Customer portal", "zeta"]);
    expect(rows.map((p) => p.pill)).toEqual([null, null, null, "Web", null]);
  });

  it("marks the open project (any tab)", () => {
    const portal = project("Customer portal");
    const other = project("Other");
    const model = build({ index: index([portal, other]), openProjectId: portal.id });
    expect(model.sections[0]?.projects.map((p) => [p.name, p.active])).toEqual([
      ["Customer portal", true],
      ["Other", false],
    ]);
  });

  it("has no section before the projects index arrives", () => {
    expect(build({ index: null }).sections).toEqual([]);
  });
});

describe("sessions under a project (D-04, UI-SPEC § 6)", () => {
  const portal = project("Customer portal");
  const ref = at(portal);

  it("puts child sessions right under their parent, taking no place from the others (ADR-0158)", () => {
    const portal = project("Portal");
    const mk = (title: string, minute: number, over: Partial<WorkSession> = {}) =>
      session({ title, teamProject: at(portal), updatedAt: `2026-10-27T11:0${minute}:00Z`, ...over });
    const lead = mk("Lead", 5);
    const kids = [4, 3, 2, 1].map((m) => mk(`Kid ${m}`, m, { parentSessionId: lead.id }));
    const others = [mk("B", 3), mk("C", 2), mk("D", 1)];
    const titles = (over: Partial<SidebarInput> = {}) => {
      const row = build({ index: index([portal]), sessions: [...kids, ...others, lead], ...over }).sections[0]
        ?.projects[0];
      return [row?.sessions.map((s) => s.title), row?.more];
    };
    expect(titles()).toEqual([["Lead", "Kid 4", "Kid 3", "Kid 2", "B", "C"], 2]);
    // The open one shows under its parent too.
    expect(titles({ openSessionId: kids[3]?.id ?? null })).toEqual([
      ["Lead", "Kid 4", "Kid 3", "Kid 2", "Kid 1", "B", "C"],
      1,
    ]);
    // Without its parent in the list a child is a row like any other.
    expect(titles({ sessions: kids.slice(0, 2) })).toEqual([["Kid 4", "Kid 3"], 0]);
  });

  it("draws the children of an open session that is not active once, under it", () => {
    const portal = project("Portal");
    const mk = (title: string, minute: number, over: Partial<WorkSession> = {}) =>
      session({ title, teamProject: at(portal), updatedAt: `2026-10-27T11:0${minute}:00Z`, ...over });
    const lead = mk("Lead", 5, { status: "failed" });
    const kids = [2, 1].map((m) => mk(`Kid ${m}`, m, { parentSessionId: lead.id }));
    const row = build({
      index: index([portal]),
      sessions: [mk("B", 4), lead, ...kids],
      openSessionId: lead.id,
    }).sections[0]?.projects[0];
    expect(row?.sessions.map((s) => s.title)).toEqual(["B", "Lead", "Kid 2", "Kid 1"]);
  });

  it("a settled parent leaves; its children stay in sight as rows of their own, once each", () => {
    const portal = project("Portal");
    const mk = (title: string, minute: number, over: Partial<WorkSession> = {}) =>
      session({ title, teamProject: at(portal), updatedAt: `2026-10-27T11:0${minute}:00Z`, ...over });
    const lead = mk("Lead", 5);
    const kids = [2, 1].map((m) => mk(`Kid ${m}`, m, { parentSessionId: lead.id }));
    const others = [mk("B", 4), mk("C", 3)];
    const rows = (parent: WorkSession, openSessionId: string | null) => {
      const model = build({ index: index([portal]), sessions: [parent, ...others, ...kids], openSessionId });
      const row = model.sections[0]?.projects[0];
      return [
        row?.sessions.map((s) => s.title),
        row?.more,
        model.settled?.rows.map((s) => s.title) ?? [],
      ] as const;
    };
    expect(rows(lead, lead.id)).toEqual([["Lead", "Kid 2", "Kid 1", "B", "C"], 0, []]);
    const gone = { ...lead, settledAt: "2026-10-27T11:59:00Z" };
    for (const openId of [null, lead.id, kids[1]?.id ?? null])
      expect(rows(gone, openId)).toEqual([["B", "C", "Kid 2", "Kid 1"], 0, ["Lead"]]);
  });

  it("the open session leaves its project or repository when it is settled, folded or not", () => {
    const portal = project("Portal");
    const repoId = "01a11635-d6e7-7c87-9f17-0000000000b1";
    const settledAt = "2026-10-27T11:59:00Z";
    const inTeam = session({ teamProject: at(portal), settledAt });
    const inRepo = session({ createdBy: VIEWER, settledAt });
    const other = session({ teamProject: at(portal) });
    for (const collapsed of [[], [`project:${portal.id}`, `repo:${repoId}`], [ENG.id, "personal"]])
      for (const open of [inTeam, inRepo]) {
        const model = build({
          index: index([portal]),
          sessions: [inTeam, inRepo, other],
          openSessionId: open.id,
          collapsed: new Set(collapsed),
        });
        const placed = [
          ...model.sections.flatMap((s) => s.projects.flatMap((p) => p.sessions)),
          ...(model.personal?.repos.flatMap((r) => r.sessions) ?? []),
        ];
        expect(placed.map((s) => s.id)).not.toContain(open.id);
        expect(model.settled?.rows.map((s) => s.id)).toContain(open.id);
      }
  });

  it("the open settled session stays while it works, and leaves by itself when that ends (ADR-0049)", () => {
    const portal = project("Portal");
    const settledAt = "2026-10-27T11:59:00Z";
    const placed = (over: Partial<WorkSession>) => {
      const s = session({ teamProject: at(portal), settledAt, ...over });
      const model = build({ index: index([portal]), sessions: [s], openSessionId: s.id });
      return [model.sections[0]?.projects[0]?.sessions.length, model.settled?.total ?? 0];
    };
    for (const work of [{ status: "running" as const }, { pendingApprovals: 1 }, { queuedCount: 1 }])
      expect(placed(work)).toEqual([1, 0]);
    expect(placed({})).toEqual([0, 1]);
    // Inactive for another reason: visible in its group while open, as before.
    expect(placed({ settledAt: null, updatedAt: "2026-10-20T10:00:00Z" })).toEqual([1, 1]);
  });

  it("lists only active sessions, approval first, then live, then most recent, at most 3, then the rest as more", () => {
    const idleNew = session({ teamProject: ref, title: "idle new", updatedAt: "2026-10-27T11:59:00Z" });
    const idleOld = session({ teamProject: ref, title: "idle old", updatedAt: "2026-10-27T09:00:00Z" });
    const running = session({ teamProject: ref, title: "running", status: "running" });
    const approval = session({ teamProject: ref, title: "approval", pendingApprovals: 1 });
    const settled = session({ teamProject: ref, title: "done", status: "completed" });
    const model = build({ index: index([portal]), sessions: [idleOld, settled, idleNew, running, approval] });
    const row = model.sections[0]?.projects[0];
    expect(SUB_ROW_CAP).toBe(3);
    expect(row?.sessions.map((s) => s.title)).toEqual(["approval", "running", "idle new"]);
    expect(row?.more).toBe(1);
  });

  it("a project with no active session is one line: no sub-rows, no more, no live count", () => {
    const model = build({
      index: index([portal]),
      sessions: [session({ teamProject: ref, status: "completed" })],
    });
    expect(model.sections[0]?.projects[0]).toMatchObject({ sessions: [], more: 0, live: 0 });
  });

  it("always shows the open session, even settled or beyond the cap, as an extra row", () => {
    const four = [1, 2, 3, 4].map((i) =>
      session({ teamProject: ref, title: `s${i}`, updatedAt: `2026-10-27T11:0${i}:00Z` }),
    );
    const beyond = four[0] as WorkSession;
    let row = build({ index: index([portal]), sessions: four, openSessionId: beyond.id }).sections[0]
      ?.projects[0];
    expect(row?.sessions.map((s) => s.title)).toEqual(["s4", "s3", "s2", "s1"]);
    expect(row?.more).toBe(0);
    const settled = session({ teamProject: ref, title: "settled", status: "failed" });
    row = build({ index: index([portal]), sessions: [...four, settled], openSessionId: settled.id })
      .sections[0]?.projects[0];
    expect(row?.sessions.map((s) => s.title)).toEqual(["s4", "s3", "s2", "settled"]);
    expect(row?.more).toBe(1);
  });

  it("counts live sessions (provisioning, running, waiting approval) for the project's live count", () => {
    const sessions = [
      session({ teamProject: ref, status: "provisioning" }),
      session({ teamProject: ref, status: "running" }),
      session({ teamProject: ref, status: "waiting_approval" }),
      session({ teamProject: ref, status: "host_offline" }),
      session({ teamProject: ref, status: "idle", queuedCount: 2 }),
    ];
    expect(liveCount(sessions)).toBe(3);
    expect(build({ index: index([portal]), sessions }).sections[0]?.projects[0]?.live).toBe(3);
  });

  it("places a session under its member project and lists it in the scope; a manager project's session is not", () => {
    const managed = project("Payroll", { membership: "manager" });
    const mine = session({ teamProject: ref });
    const admins = session({ teamProject: at(managed) });
    const model = build({ index: index([portal, managed]), sessions: [mine, admins] });
    expect(model.scope.has(mine.id)).toBe(true);
    expect(model.scope.has(admins.id)).toBe(false);
    expect(model.sections.flatMap((s) => s.projects.flatMap((p) => p.sessions.map((x) => x.id)))).toEqual([
      mine.id,
    ]);
  });
});

describe("row status text (the old RowStatus texts and tones)", () => {
  it("words each state as the old row did", () => {
    expect(rowStatusText(session({ status: "waiting_approval" }), NOW)).toEqual({
      tone: "warning",
      text: "Needs approval",
    });
    expect(rowStatusText(session({ pendingApprovals: 2 }), NOW)).toEqual({
      tone: "warning",
      text: "Needs approval",
    });
    expect(rowStatusText(session({ status: "running", runningSince: "2026-10-27T11:59:48Z" }), NOW)).toEqual({
      tone: "primary",
      text: "Working 12s",
    });
    expect(rowStatusText(session({ status: "running" }), NOW)).toEqual({ tone: "primary", text: "Working" });
    expect(rowStatusText(session({ status: "provisioning" }), NOW)).toEqual({
      tone: "muted",
      text: "Starting",
    });
    expect(rowStatusText(session({ status: "host_offline" }), NOW)).toEqual({
      tone: "muted",
      text: "Offline",
    });
    expect(rowStatusText(session({ queuedCount: 2 }), NOW)).toEqual({ tone: "muted", text: "2 queued" });
    expect(rowStatusText(session({ updatedAt: "2026-10-27T09:00:00Z" }), NOW)).toEqual({
      tone: "muted",
      text: "3h",
    });
  });
});

describe("moved helpers", () => {
  it("stay importable from session-sidebar with the same behaviour", () => {
    expect(legacy.isActiveSession).toBe(isActiveSession);
    expect(legacy.projectInitials).toBe(projectInitials);
    expect(legacy.shortAgo).toBe(shortAgo);
    expect(legacy.elapsedLabel).toBe(elapsedLabel);
    expect(legacy.rowProject).toBe(rowProject);
    expect(legacy.orderActiveSessions).toBe(orderActiveSessions);
    expect(projectInitials("Customer portal")).toBe("CP");
    expect(shortAgo("2026-10-27T11:58:00Z", NOW)).toBe("2m");
    expect(elapsedLabel("2026-10-27T10:55:00Z", NOW)).toBe("1h 5m");
    expect(isActiveSession(session({ status: "idle", updatedAt: "2026-10-25T11:00:00Z" }), NOW)).toBe(false);
  });
});

describe("a session that only gets its process back after a restart (ADR-0210)", () => {
  const resuming = { state: "continuing", until: null, detail: null, promptId: null } as const;
  const back = (over: Partial<WorkSession> = {}) => session({ status: "provisioning", resuming, ...over });
  const old = "2026-10-20T09:00:00Z";

  it("stays where it was: settled, or out of sight when nobody touched it for a day", () => {
    const settled = back({ settledAt: old });
    expect(isSettledAway(settled)).toBe(true);
    expect(isActiveSession(settled, NOW)).toBe(false);
    expect(isActiveSession(back({ updatedAt: old }), NOW)).toBe(false);
    expect(isActiveSession(back({ updatedAt: "2026-10-27T11:00:00Z" }), NOW)).toBe(true);
    expect(liveCount([settled, back()])).toBe(0);
  });

  it("is work as before when a turn, a message or an approval waits in it", () => {
    for (const over of [
      { resuming: { ...resuming, promptId: "018f3c1e-0000-7000-8000-000000000001" } },
      { queuedCount: 1 },
      { pendingApprovals: 1 },
      { resuming: null },
    ])
      expect(isActiveSession(back({ settledAt: old, ...over }), NOW)).toBe(true);
  });

  it("keeps its place among the others and never reads Starting", () => {
    const portal = project("Portal");
    const mk = (title: string, minute: number, over: Partial<WorkSession> = {}) =>
      session({ title, teamProject: at(portal), updatedAt: `2026-10-27T11:0${minute}:00Z`, ...over });
    const row = build({
      index: index([portal]),
      sessions: [mk("Returning", 1, { status: "provisioning", resuming }), mk("Idle", 2)],
    }).sections[0]?.projects[0];
    expect(row?.sessions.map((s) => s.title)).toEqual(["Idle", "Returning"]);
    expect(rowStatusText(back(), NOW).text).toBe("Reconnecting");
    expect(rowStatusText(back({ resuming: { ...resuming, state: "queued" } }), NOW).text).toBe("Waiting");
    expect(rowStatusText(back({ resuming: { ...resuming, state: "retrying" } }), NOW).text).toBe("Waiting");
  });
});

describe("isActiveSession with settledAt (07.13.1.1.2, D-02)", () => {
  const SETTLED = "2026-10-27T11:59:00Z";
  const recent = "2026-10-27T11:59:00Z";

  it("a settled idle session is not active, even touched a minute ago", () => {
    expect(isActiveSession(session({ status: "idle", updatedAt: recent, settledAt: SETTLED }), NOW)).toBe(
      false,
    );
  });

  it("a settled host-offline session is not active", () => {
    expect(isActiveSession(session({ status: "host_offline", settledAt: SETTLED }), NOW)).toBe(false);
  });

  it("work in progress wins: provisioning, running, waiting for approval, a pending approval or a queued prompt", () => {
    for (const status of ["running", "provisioning", "waiting_approval"] as const) {
      expect(isActiveSession(session({ status, settledAt: SETTLED }), NOW)).toBe(true);
    }
    expect(isActiveSession(session({ status: "idle", settledAt: SETTLED, queuedCount: 1 }), NOW)).toBe(true);
    expect(isActiveSession(session({ status: "idle", settledAt: SETTLED, pendingApprovals: 1 }), NOW)).toBe(
      true,
    );
  });

  it("without settledAt the 07.10 rule is unchanged (the 24 h idle window, host offline)", () => {
    for (const settledAt of [null, undefined]) {
      expect(isActiveSession(session({ status: "idle", updatedAt: recent, settledAt }), NOW)).toBe(true);
      expect(
        isActiveSession(session({ status: "idle", updatedAt: "2026-10-26T11:59:59Z", settledAt }), NOW),
      ).toBe(false);
      expect(isActiveSession(session({ status: "host_offline", settledAt }), NOW)).toBe(true);
      expect(isActiveSession(session({ status: "completed", updatedAt: recent, settledAt }), NOW)).toBe(
        false,
      );
    }
  });
});

// ---------------------------------------------------------------- 07.10-03 Task 2: Personal, collapse, caps

const REPO_A = "01a11635-d6e7-7c87-9f17-0000000000b1";
const REPO_B = "01a11635-d6e7-7c87-9f17-0000000000b2";
const REPO_C = "01a11635-d6e7-7c87-9f17-0000000000b3";
const DEVICE = "01a11635-d6e7-7c87-9f17-0000000000c1";
const personalRepo = (projectId: string, name: string) => ({
  projectId,
  name,
  deviceId: DEVICE,
  deviceName: "Pia's Mac",
  deviceOnline: true,
});

describe("Personal (D-06, UI-SPEC § 7, PD-07 (b))", () => {
  it("is null when the viewer has no unlinked repository and no session under one", () => {
    expect(build({}).personal).toBeNull();
  });

  it("lists the index's personal repositories with their active sessions; active ones first, then by name", () => {
    const scratch = session({ projectId: REPO_B, projectName: "scratch", title: "on scratch" });
    const model = build({
      index: index([], {
        personalRepos: [
          personalRepo(REPO_A, "zeta-tools"),
          personalRepo(REPO_B, "scratch"),
          personalRepo(REPO_C, "alpha"),
        ],
      }),
      sessions: [scratch],
    });
    expect(model.personal?.repos.map((r) => [r.name, r.sessions.map((s) => s.title)])).toEqual([
      ["scratch", ["on scratch"]],
      ["alpha", []],
      ["zeta-tools", []],
    ]);
    expect(model.scope.has(scratch.id)).toBe(true);
    expect(model.personal?.repos[0]).toMatchObject({ hiddenProject: false, live: 0 });
  });

  it("offers Share on the viewer's own folders and says why not on the others (ADR-0127)", () => {
    const linked = session({
      projectId: REPO_C,
      projectName: "portal-api",
      teamProject: at(project("Portal")),
      createdBy: VIEWER,
    });
    const temporary = session({
      projectId: uid("b9"),
      projectName: "temp",
      teamProject: null,
      createdBy: VIEWER,
    });
    const given = {
      index: index([], {
        personalRepos: [
          { ...personalRepo(REPO_A, "mine"), sharedWith: 0 },
          { ...personalRepo(REPO_B, "theirs"), sharedBy: { userId: OTHER, name: "Leo Park" } },
        ],
      }),
      sessions: [linked, temporary],
    };
    const share = Object.fromEntries((build(given).personal?.repos ?? []).map((r) => [r.name, r.share]));
    expect(share).toEqual({
      mine: { kind: "own" },
      theirs: { kind: "blocked", reason: "Only Leo Park can share it: it's on their computer." },
      "portal-api": {
        kind: "blocked",
        reason: "Its team project decides who can use it. Add people there.",
      },
      temp: {
        kind: "blocked",
        reason: "Temporary and removed folders can't be shared. Create a project to share.",
      },
    });
  });

  it("orders repositories with an active session by their latest activity", () => {
    const older = session({ projectId: REPO_A, projectName: "older", updatedAt: "2026-10-27T10:00:00Z" });
    const newer = session({ projectId: REPO_B, projectName: "newer", updatedAt: "2026-10-27T11:30:00Z" });
    const model = build({
      index: index([], { personalRepos: [personalRepo(REPO_A, "older"), personalRepo(REPO_B, "newer")] }),
      sessions: [older, newer],
    });
    expect(model.personal?.repos.map((r) => r.name)).toEqual(["newer", "older"]);
  });

  it("puts a hidden-project session under its repository, flagged, and never names the project", () => {
    const hidden = session({
      projectId: REPO_A,
      projectName: "payroll-api",
      teamProject: null,
      teamProjectHidden: true,
      status: "running",
    });
    const model = build({ index: index([]), sessions: [hidden] });
    expect(model.personal?.repos).toHaveLength(1);
    expect(model.personal?.repos[0]).toMatchObject({
      projectId: REPO_A,
      name: "payroll-api",
      hiddenProject: true,
      live: 1,
    });
    expect(model.personal?.repos[0]?.sessions.map((s) => s.id)).toEqual([hidden.id]);
    expect(model.scope.has(hidden.id)).toBe(true);
  });

  it("a session the viewer created in a project they left lands under its repository, without the hint (X1)", () => {
    const left = project("Left project", { membership: "manager" });
    const mine = session({
      projectId: REPO_A,
      projectName: "web-app",
      teamProject: at(left),
      createdBy: VIEWER,
    });
    const model = build({ index: index([left]), sessions: [mine] });
    expect(model.sections).toEqual([]);
    expect(model.personal?.repos[0]).toMatchObject({
      projectId: REPO_A,
      name: "web-app",
      hiddenProject: false,
    });
    expect(model.scope.has(mine.id)).toBe(true);
  });

  it("an admin-only session (named, not the viewer's project, not theirs, repository not personal) is nowhere", () => {
    const managed = project("Payroll", { membership: "manager" });
    const theirs = session({ projectId: REPO_A, teamProject: at(managed), createdBy: OTHER });
    const elsewhere = session({ projectId: REPO_B, teamProject: null, createdBy: OTHER });
    const model = build({ index: index([managed]), sessions: [theirs, elsewhere] });
    expect(model.sections).toEqual([]);
    expect(model.personal).toBeNull();
    expect(model.scope.size).toBe(0);
  });

  it("someone else's session on a repository personal to the viewer (a shared device) is under that repository", () => {
    const shared = session({ projectId: REPO_A, projectName: "scratch", createdBy: OTHER });
    const model = build({
      index: index([], { personalRepos: [personalRepo(REPO_A, "scratch")] }),
      sessions: [shared],
    });
    expect(model.personal?.repos[0]?.sessions.map((s) => s.id)).toEqual([shared.id]);
  });

  it("shows 3 sessions per repository, then +N more that expands inline", () => {
    const five = [1, 2, 3, 4, 5].map((i) =>
      session({
        projectId: REPO_A,
        projectName: "scratch",
        createdBy: VIEWER,
        updatedAt: `2026-10-27T11:0${i}:00Z`,
      }),
    );
    let repo = build({ index: index([]), sessions: five }).personal?.repos[0];
    expect(repo).toMatchObject({ more: 2, expanded: false });
    expect(repo?.sessions).toHaveLength(SUB_ROW_CAP);
    repo = build({ index: index([]), sessions: five, expanded: new Set([`repo:${REPO_A}`]) }).personal
      ?.repos[0];
    expect(repo).toMatchObject({ more: 0, expanded: true });
    expect(repo?.sessions).toHaveLength(5);
  });

  it("shows 5 repositories, then {n} more that expands inline; the open session's repository always shows", () => {
    expect(PERSONAL_REPO_CAP).toBe(5);
    const repos = Array.from({ length: 8 }, (_, i) =>
      personalRepo(`01a11635-d6e7-7c87-9f17-0000000001${String(i).padStart(2, "0")}`, `repo ${i + 1}`),
    );
    const last = repos[7] as (typeof repos)[number];
    const settled = session({ projectId: last.projectId, projectName: last.name, status: "completed" });
    let personal = build({ index: index([], { personalRepos: repos }) }).personal;
    expect(personal?.repos.map((r) => r.name)).toEqual(["repo 1", "repo 2", "repo 3", "repo 4", "repo 5"]);
    expect(personal).toMatchObject({ moreRepos: 3, expanded: false });
    personal = build({
      index: index([], { personalRepos: repos }),
      sessions: [settled],
      openSessionId: settled.id,
    }).personal;
    // The cap counts the kept repository: 4 by name, then the open one.
    expect(personal?.repos.map((r) => r.name)).toEqual(["repo 1", "repo 2", "repo 3", "repo 4", "repo 8"]);
    expect(personal?.repos.at(-1)?.sessions.map((s) => s.id)).toEqual([settled.id]);
    expect(personal?.moreRepos).toBe(3);
    personal = build({
      index: index([], { personalRepos: repos }),
      expanded: new Set(["personal"]),
    }).personal;
    expect(personal?.repos).toHaveLength(8);
    expect(personal).toMatchObject({ moreRepos: 0, expanded: true });
  });

  it("collapsed, keeps only the repository of the open session (and needs), and counts the rest", () => {
    const open = session({ projectId: REPO_A, projectName: "scratch", createdBy: VIEWER });
    const other = session({ projectId: REPO_A, projectName: "scratch", createdBy: VIEWER });
    const model = build({
      index: index([], { personalRepos: [personalRepo(REPO_A, "scratch"), personalRepo(REPO_B, "tools")] }),
      sessions: [open, other],
      openSessionId: open.id,
      collapsed: new Set(["personal"]),
    });
    expect(model.personal).toMatchObject({ collapsed: true, hidden: 1, moreRepos: 0 });
    expect(model.personal?.repos.map((r) => [r.name, r.sessions.map((s) => s.id), r.more])).toEqual([
      ["scratch", [open.id], 0],
    ]);
  });
});

describe("collapsed department sections (D-01, UI-SPEC § 4)", () => {
  it("keep the open project, the project of the open session and those with a session that needs the viewer", () => {
    const a = project("A");
    const b = project("B");
    const c = project("C");
    const d = project("D");
    const openSession = session({ teamProject: at(b), status: "completed" });
    const bOther = session({ teamProject: at(b) });
    const needed = session({ teamProject: at(c), pendingApprovals: 1 });
    const cOther = session({ teamProject: at(c), status: "running" });
    const model = build({
      index: index([a, b, c, d]),
      sessions: [openSession, bOther, needed, cOther, session({ teamProject: at(d) })],
      openSessionId: openSession.id,
      openProjectId: a.id,
      collapsed: new Set([ENG.id]),
      needs: new Set([needed.id]),
    });
    const section = model.sections[0];
    expect(section).toMatchObject({ collapsed: true, hidden: 1, moreProjects: 0 });
    expect(section?.projects.map((p) => [p.name, p.sessions.map((s) => s.id), p.more])).toEqual([
      ["A", [], 0],
      ["B", [openSession.id], 0],
      ["C", [needed.id], 0],
    ]);
    // The live count still reads every live session of the project.
    expect(section?.projects[2]?.live).toBe(1);
  });

  it("with nothing to keep, show no project and count them all", () => {
    const model = build({ index: index([project("A"), project("B")]), collapsed: new Set([ENG.id]) });
    expect(model.sections[0]).toMatchObject({ collapsed: true, hidden: 2, projects: [] });
  });
});

describe("the project cap of a section (D-09, UI-SPEC § 4)", () => {
  const names = Array.from({ length: 20 }, (_, i) => `P${String(i + 1).padStart(2, "0")}`);

  it("over 15: every active project, the open one, then alphabetical fill to 15, in name order; then {n} more", () => {
    expect(SECTION_PROJECT_CAP).toBe(15);
    const projects = names.map((name) => project(name));
    const p19 = projects[18] as WorkProjectSummary;
    const p20 = projects[19] as WorkProjectSummary;
    const p17 = projects[16] as WorkProjectSummary;
    const model = build({
      index: index(projects),
      sessions: [session({ teamProject: at(p19) }), session({ teamProject: at(p20), status: "running" })],
      openProjectId: p17.id,
    });
    const section = model.sections[0];
    expect(section?.projects.map((p) => p.name)).toEqual([...names.slice(0, 12), "P17", "P19", "P20"]);
    expect(section).toMatchObject({ moreProjects: 5, expanded: false, collapsed: false, hidden: 0 });
  });

  it("expanded inline, shows all of them", () => {
    const projects = names.map((name) => project(name));
    const section = build({ index: index(projects), expanded: new Set([`section:${ENG.id}`]) }).sections[0];
    expect(section?.projects).toHaveLength(20);
    expect(section).toMatchObject({ moreProjects: 0, expanded: true });
  });

  it("at 15 or fewer, shows every project with no more row", () => {
    const projects = names.slice(0, 15).map((name) => project(name));
    expect(build({ index: index(projects) }).sections[0]).toMatchObject({ moreProjects: 0, expanded: false });
  });
});

describe("projects and repositories fold (ADR-0159)", () => {
  const portal = project("Customer portal");
  const repoId = "01a11635-d6e7-7c87-9f17-0000000000b7";
  const personal = { personalRepos: [{ projectId: repoId, name: "scratch" }] } as Partial<WorkProjectIndex>;
  const inPortal = (over: Partial<WorkSession> = {}) => session({ teamProject: at(portal), ...over });
  const closed = new Set([`project:${portal.id}`, `repo:${repoId}`]);
  const projectOf = (over: Partial<SidebarInput>) =>
    build({ index: index([portal]), ...over }).sections[0]?.projects[0];

  it("a closed project hides its sessions and says how many; an open one says it can close", () => {
    const sessions = [inPortal(), inPortal(), inPortal(), inPortal(), inPortal()];
    expect(projectOf({ sessions, collapsed: closed })).toMatchObject({
      sessions: [],
      more: 0,
      fold: { collapsed: true, hidden: 5 },
    });
    expect(projectOf({ sessions })).toMatchObject({ more: 2, fold: { collapsed: false, hidden: 0 } });
  });

  it("a closed project keeps the open session and what waits on the viewer, and its live count", () => {
    const open = inPortal({ status: "completed" });
    const waits = inPortal({
      status: "waiting_approval",
      pendingApprovals: 1,
      attention: { approval: true, lastTurnEndedAt: null },
    });
    const quiet = inPortal({ status: "running" });
    const row = projectOf({ sessions: [open, waits, quiet], collapsed: closed, openSessionId: open.id });
    expect(row?.sessions.map((s) => s.id)).toEqual([open.id, waits.id]);
    expect(row).toMatchObject({ live: 2, fold: { collapsed: true, hidden: 1 } });
  });

  it("a closed project keeps a child right under the parent it also keeps (ADR-0158)", () => {
    const waits = { approval: true, lastTurnEndedAt: null };
    const asks = (over: Partial<WorkSession>) =>
      inPortal({ status: "waiting_approval", pendingApprovals: 1, attention: waits, ...over });
    const lead = asks({ title: "Lead" });
    const kid = asks({ title: "Kid", parentSessionId: lead.id });
    const grandkid = asks({ title: "Grandkid", parentSessionId: kid.id });
    const other = asks({ title: "Other" });
    const quiet = inPortal({ title: "Quiet kid", status: "running", parentSessionId: lead.id });
    const titles = (sessions: WorkSession[]) =>
      projectOf({ sessions, collapsed: closed })?.sessions.map((s) => s.title);
    expect(titles([grandkid, kid, other, quiet, lead])).toEqual(["Other", "Lead", "Kid", "Grandkid"]);
    // Alone, a child is a row like any other.
    expect(titles([kid, quiet])).toEqual(["Kid"]);
  });

  it("a project with no session to show has nothing to fold", () => {
    expect(projectOf({ sessions: [], collapsed: closed })?.fold).toBeNull();
    expect(projectOf({ sessions: [inPortal({ status: "completed" })] })?.fold).toBeNull();
  });

  it("a repository of Personal folds the same way, its inline expansion aside", () => {
    const sessions = [1, 2, 3, 4].map(() => session({ projectId: repoId }));
    const repo = (over: Partial<SidebarInput>) =>
      build({ index: index([], personal), sessions, ...over }).personal?.repos[0];
    expect(repo({ collapsed: closed, expanded: new Set([`repo:${repoId}`]) })).toMatchObject({
      sessions: [],
      more: 0,
      expanded: false,
      fold: { collapsed: true, hidden: 4 },
    });
    expect(repo({})).toMatchObject({ more: 1, fold: { collapsed: false } });
  });

  it("inside a closed department a kept row offers no fold of its own", () => {
    const open = inPortal();
    const row = projectOf({ sessions: [open], collapsed: new Set([ENG.id]), openSessionId: open.id });
    expect(row?.sessions).toHaveLength(1);
    expect(row?.fold).toBeNull();
  });
});

describe("the sidebar's keys as stored sections (useSidebarCollapse, ADR-0159)", () => {
  it("maps each model key to its section key", () => {
    expect(
      ["needs", "personal", "settled", ENG.id, `project:${ENG.id}`, `repo:${ENG.id}`].map(sectionKeyOf),
    ).toEqual([
      "wz:needs",
      "wz:personal",
      "wz:settled",
      `wz:unit:${ENG.id}`,
      `wz:project:${ENG.id}`,
      `wz:repo:${ENG.id}`,
    ]);
  });
});

describe("Needs you (D-05, UI-SPEC § 3, PD-05, PD-07)", () => {
  const portal = project("Customer portal", { parent: WEB });
  const ref = at(portal);
  const attention = (approval: boolean, lastTurnEndedAt: string | null = null) => ({
    approval,
    lastTurnEndedAt,
  });
  const approval = (over: Partial<WorkSession> = {}) =>
    session({ status: "waiting_approval", pendingApprovals: 1, attention: attention(true), ...over });

  describe("needsViewer", () => {
    it("is an approval when the API says the viewer may decide a pending one, even while it is open", () => {
      const s = approval();
      expect(needsViewer(s, {}, NOW, null)).toBe("approval");
      expect(needsViewer(s, {}, NOW, s.id)).toBe("approval");
    });

    it("is nothing without attention (a ws: snapshot) or when the viewer can't decide", () => {
      expect(
        needsViewer(session({ status: "waiting_approval", pendingApprovals: 1 }), {}, NOW, null),
      ).toBeNull();
      expect(needsViewer(approval({ attention: attention(false) }), {}, NOW, null)).toBeNull();
    });

    it("is the viewer's turn when their last turn ended within 24 h, unseen, idle with an empty queue, not open", () => {
      const ended = "2026-10-27T11:30:00Z";
      const s = session({ status: "idle", attention: attention(false, ended) });
      expect(needsViewer(s, {}, NOW, null)).toBe("turn");
      expect(needsViewer(s, { [s.id]: "2026-10-27T11:00:00Z" }, NOW, null)).toBe("turn");
      // Seen at or after the turn ended: nothing.
      expect(needsViewer(s, { [s.id]: ended }, NOW, null)).toBeNull();
      expect(needsViewer(s, { [s.id]: "2026-10-27T11:45:00Z" }, NOW, null)).toBeNull();
      // Open now, running again, queued or settled: nothing.
      expect(needsViewer(s, {}, NOW, s.id)).toBeNull();
      expect(needsViewer({ ...s, status: "running" }, {}, NOW, null)).toBeNull();
      expect(needsViewer({ ...s, queuedCount: 1 }, {}, NOW, null)).toBeNull();
      expect(needsViewer({ ...s, status: "completed" }, {}, NOW, null)).toBeNull();
      // Someone else's turn (the API sends null) and a turn over 24 h old: nothing.
      expect(needsViewer({ ...s, attention: attention(false) }, {}, NOW, null)).toBeNull();
      expect(
        needsViewer({ ...s, attention: attention(false, "2026-10-26T11:59:59Z") }, {}, NOW, null),
      ).toBeNull();
      expect(needsViewer({ ...s, attention: attention(false, "2026-10-26T12:00:01Z") }, {}, NOW, null)).toBe(
        "turn",
      );
    });
  });

  it("lists approvals first, then turns, each most recent first, from the viewer's scope only", () => {
    const managed = project("Payroll", { membership: "manager" });
    const oldApproval = approval({
      teamProject: ref,
      title: "old approval",
      updatedAt: "2026-10-27T10:00:00Z",
    });
    const newApproval = approval({
      teamProject: ref,
      title: "new approval",
      updatedAt: "2026-10-27T11:50:00Z",
    });
    const turn = session({
      teamProject: ref,
      title: "turn",
      attention: attention(false, "2026-10-27T11:55:00Z"),
      updatedAt: "2026-10-27T11:55:00Z",
    });
    // An admin-only session: a pending approval the admin may decide, in a project they only manage (PD-07 (c)).
    const adminOnly = approval({ teamProject: at(managed), title: "admin only" });
    const quiet = session({ teamProject: ref, title: "quiet" });
    const model = build({
      index: index([portal, managed]),
      sessions: [turn, oldApproval, adminOnly, quiet, newApproval],
    });
    expect(model.needsYou?.rows.map((r) => [r.session.title, r.reason, r.place])).toEqual([
      ["new approval", "approval", "Customer portal"],
      ["old approval", "approval", "Customer portal"],
      ["turn", "turn", "Customer portal"],
    ]);
    expect(model.needsYou?.more).toBe(0);
  });

  it("is null when nothing waits on the viewer", () => {
    expect(build({ index: index([portal]), sessions: [session({ teamProject: ref })] }).needsYou).toBeNull();
  });

  it("names a hidden project's session by its repository, never by the project", () => {
    const hidden = approval({ teamProject: null, teamProjectHidden: true, projectName: "pia-linked" });
    expect(build({ sessions: [hidden] }).needsYou?.rows.map((r) => r.place)).toEqual(["pia-linked"]);
  });

  it("shows 5, then the rest behind Show {n} more, all of them when expanded", () => {
    const many = Array.from({ length: 7 }, (_, i) =>
      approval({ teamProject: ref, title: `a${i}`, updatedAt: `2026-10-27T11:0${i}:00Z` }),
    );
    expect(NEEDS_YOU_CAP).toBe(5);
    const model = build({ index: index([portal]), sessions: many });
    expect(model.needsYou?.rows.map((r) => r.session.title)).toEqual(["a6", "a5", "a4", "a3", "a2"]);
    expect(model.needsYou?.more).toBe(2);
    expect(model.needsYou?.expanded).toBe(false);
    const open = build({ index: index([portal]), sessions: many, expanded: new Set(["needs"]) });
    expect(open.needsYou?.rows).toHaveLength(7);
    expect(open.needsYou?.more).toBe(0);
    expect(open.needsYou?.expanded).toBe(true);
  });

  it("collapsed, shows no row and counts them all", () => {
    const model = build({
      index: index([portal]),
      sessions: [approval({ teamProject: ref })],
      collapsed: new Set(["needs"]),
    });
    expect(model.needsYou).toMatchObject({ collapsed: true, rows: [], hidden: 1 });
  });

  it("a collapsed department keeps the project and only the session that needs the viewer (D-01)", () => {
    const other = project("Design system");
    const waiting = approval({ teamProject: ref, title: "waiting" });
    const running = session({ teamProject: ref, title: "running", status: "running" });
    const model = build({
      index: index([portal, other]),
      sessions: [waiting, running],
      collapsed: new Set([ENG.id]),
    });
    const eng = model.sections[0];
    expect(eng?.projects.map((p) => p.name)).toEqual(["Customer portal"]);
    expect(eng?.projects[0]?.sessions.map((s) => s.title)).toEqual(["waiting"]);
    expect(eng?.hidden).toBe(1);
  });

  it("never lists a settled session with no work in progress; an approval waiting on the viewer still shows (D-02)", () => {
    const ended = "2026-10-27T11:30:00Z";
    const turn = session({ teamProject: ref, title: "turn", attention: attention(false, ended) });
    expect(build({ index: index([portal]), sessions: [turn] }).needsYou?.rows).toHaveLength(1);
    const settledTurn = { ...turn, settledAt: "2026-10-27T11:40:00Z" };
    expect(build({ index: index([portal]), sessions: [settledTurn] }).needsYou).toBeNull();
    const settledApproval = approval({ teamProject: ref, settledAt: "2026-10-27T11:40:00Z" });
    expect(
      build({ index: index([portal]), sessions: [settledApproval] }).needsYou?.rows.map((r) => r.reason),
    ).toEqual(["approval"]);
  });

  it("a turn the viewer already saw is not in it", () => {
    const turn = session({ teamProject: ref, attention: attention(false, "2026-10-27T11:30:00Z") });
    expect(build({ index: index([portal]), sessions: [turn] }).needsYou?.rows).toHaveLength(1);
    const seen = { [turn.id]: "2026-10-27T11:31:00Z" };
    expect(build({ index: index([portal]), sessions: [turn], seen }).needsYou).toBeNull();
  });
});

describe("Settled (D-04, UI-SPEC § 8, scope rule)", () => {
  const portal = project("Customer portal");
  const managed = project("Payroll", { membership: "manager" });
  const done = (title: string, updatedAt: string, over: Partial<WorkSession> = {}) =>
    session({ teamProject: at(portal), title, status: "completed", updatedAt, ...over });

  it("lists the settled sessions of the viewer's scope only, most recent first; never an admin-only one", () => {
    const a = done("a", "2026-10-20T10:00:00Z");
    const b = done("b", "2026-10-21T10:00:00Z", { status: "failed" });
    const adminOnly = done("admin only", "2026-10-22T10:00:00Z", { teamProject: at(managed) });
    const mine = session({
      title: "mine",
      status: "completed",
      createdBy: VIEWER,
      updatedAt: "2026-10-19T00:00:00Z",
    });
    const active = session({ teamProject: at(portal), title: "active", status: "running" });
    const model = build({
      index: index([portal, managed]),
      sessions: [a, adminOnly, b, active, mine],
      collapsed: new Set(),
    });
    expect(model.settled?.rows.map((s) => s.title)).toEqual(["b", "a", "mine"]);
    expect(model.settled?.total).toBe(3);
  });

  it("files a settled idle session in Settled and not under its project; a running settled one stays active (D-02)", () => {
    const idle = session({
      teamProject: at(portal),
      title: "settled idle",
      status: "idle",
      updatedAt: "2026-10-27T11:58:00Z",
      settledAt: "2026-10-27T11:58:00Z",
    });
    const running = session({
      teamProject: at(portal),
      title: "settled running",
      status: "running",
      settledAt: "2026-10-27T11:58:00Z",
    });
    const model = build({ index: index([portal]), sessions: [idle, running] });
    expect(model.settled?.rows.map((s) => s.title)).toEqual(["settled idle"]);
    const project = model.sections[0]?.projects.find((p) => p.name === "Customer portal");
    expect(project?.sessions.map((s) => s.title)).toEqual(["settled running"]);
  });

  it("is collapsed by default (no rows drawn, no count) and absent when nothing settled", () => {
    const model = build({
      index: index([portal]),
      sessions: [done("a", "2026-10-20T10:00:00Z")],
      collapsed: new Set(["settled"]),
    });
    expect(model.settled).toMatchObject({ collapsed: true, rows: [], total: 1, more: 0 });
    expect(build({ index: index([portal]), sessions: [] }).settled).toBeNull();
  });

  it("shows 10, then Show {n} more; expanded shows all of them", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      done(`s${i}`, `2026-10-2${Math.floor(i / 10)}T1${i % 10}:00:00Z`),
    );
    expect(SETTLED_PAGE).toBe(10);
    const model = build({ index: index([portal]), sessions: many });
    expect(model.settled?.rows).toHaveLength(10);
    expect(model.settled?.more).toBe(2);
    const open = build({ index: index([portal]), sessions: many, expanded: new Set(["settled"]) });
    expect(open.settled?.rows).toHaveLength(12);
    expect(open.settled).toMatchObject({ more: 0, expanded: true });
  });
});

describe("searchSidebar (D-08, UI-SPEC § 11, C-01)", () => {
  const portal = project("Customer portal", { parent: WEB });
  const payroll = project("Payroll", { membership: "manager" });
  const ref = at(portal);
  const search = (query: string, over: Partial<Parameters<typeof searchSidebar>[1]> = {}) =>
    searchSidebar(query, {
      sessions: [],
      index: index([portal, payroll]),
      now: NOW,
      openProjectId: null,
      expanded: new Set(),
      ...over,
    });

  it("finds projects of any membership by name, case- and accent-blind; non-member rows are muted", () => {
    const eclair = project("Éclair app");
    const r = search("ECLAIR", { index: index([portal, payroll, eclair]) });
    expect(r.projects.rows.map((p) => p.row.name)).toEqual(["Éclair app"]);
    const pay = search("pay");
    expect(pay.projects.rows.map((p) => [p.row.name, p.muted])).toEqual([["Payroll", true]]);
    const cust = search("portal");
    expect(cust.projects.rows.map((p) => [p.row.name, p.muted, p.row.pill])).toEqual([
      ["Customer portal", false, "Web"],
    ]);
  });

  it("puts exact prefixes first, then names in order, 5 then Show all {n}", () => {
    const names = ["Ops beta", "Alpha ops", "ops alpha", "Zed ops", "Big ops", "Ops 9", "Ops 10"];
    const projects = names.map((n) => project(n));
    const r = search("ops", { index: index(projects) });
    expect(r.projects.total).toBe(7);
    expect(r.projects.rows.map((p) => p.row.name)).toEqual([
      "Ops 9",
      "Ops 10",
      "ops alpha",
      "Ops beta",
      "Alpha ops",
    ]);
    const all = search("ops", { index: index(projects), expanded: new Set(["search:projects"]) });
    expect(all.projects.rows).toHaveLength(7);
    expect(all.projects.expanded).toBe(true);
  });

  it("finds sessions by title, repository or a project the viewer can see named; active and settled", () => {
    const byTitle = session({ title: "Fix the login", updatedAt: "2026-10-27T11:00:00Z" });
    const byRepo = session({
      projectName: "login-service",
      title: "Other",
      updatedAt: "2026-10-27T11:30:00Z",
    });
    const byProject = session({ teamProject: ref, title: "Third", status: "completed" });
    const none = session({ title: "Unrelated" });
    const r = search("login", { sessions: [none, byTitle, byRepo, byProject] });
    // Prefix ("login-service") first, then by recency.
    expect(r.sessions.rows.map((s) => s.title)).toEqual(["Other", "Fix the login"]);
    expect(search("customer", { sessions: [byProject] }).sessions.rows.map((s) => s.title)).toEqual([
      "Third",
    ]);
  });

  it("a session whose project the viewer can't open never matches on a project name (C-01)", () => {
    const hidden = session({
      title: "Rotate keys",
      projectName: "pia-linked",
      teamProject: { id: uid("d1"), name: "Quillback vault" },
      teamProjectHidden: true,
    });
    const r = search("quillback", { sessions: [hidden], index: index([portal]) });
    expect(r.projects.total + r.sessions.total + r.repos.total).toBe(0);
    expect(r.count).toBe(0);
    expect(search("pia-linked", { sessions: [hidden] }).sessions.rows).toHaveLength(1);
  });

  it("caps sessions at 10, then Show all {n}", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      session({
        title: `Settled #${i}`,
        status: "completed",
        updatedAt: `2026-10-27T10:${String(i).padStart(2, "0")}:00Z`,
      }),
    );
    const r = search("settled", { sessions: many });
    expect(r.sessions.total).toBe(12);
    expect(r.sessions.rows).toHaveLength(10);
    expect(r.sessions.rows[0]?.title).toBe("Settled #11");
    expect(
      search("settled", { sessions: many, expanded: new Set(["search:sessions"]) }).sessions.rows,
    ).toHaveLength(12);
  });

  it("finds personal repositories by name, with their live count, 5 then Show all {n}", () => {
    const repos = Array.from({ length: 6 }, (_, i) => personalRepo(uid("b1"), `scratch-${i}`));
    const live = session({ projectId: repos[0]?.projectId, projectName: "scratch-0", status: "running" });
    const r = search("scratch", { sessions: [live], index: index([], { personalRepos: repos }) });
    expect(r.repos.total).toBe(6);
    expect(r.repos.rows.map((x) => x.name)).toEqual([
      "scratch-0",
      "scratch-1",
      "scratch-2",
      "scratch-3",
      "scratch-4",
    ]);
    expect(r.repos.rows[0]?.live).toBe(1);
  });

  it("counts every match and omits empty groups' rows", () => {
    const r = search("zzz");
    expect(r).toMatchObject({
      count: 0,
      projects: { total: 0 },
      sessions: { total: 0 },
      repos: { total: 0 },
    });
  });
});

describe("the person's own order (ADR-0177)", () => {
  const hour = (h: number) => `2026-10-27T${String(h).padStart(2, "0")}:00:00Z`;
  const list = (model: ReturnType<typeof build>, key: string) => model.lists.get(key);
  const three = () => {
    const p = project("Portal");
    const [a, b, c] = [9, 10, 11].map((h) =>
      session({ teamProject: at(p), updatedAt: hour(h), title: `S${h}` }),
    ) as [WorkSession, WorkSession, WorkSession];
    return { p, a, b, c, key: `wz:project:${p.id}` };
  };
  const rowsOf = (model: ReturnType<typeof build>, id: string) =>
    model.sections.flatMap((s) => s.projects).find((x) => x.id === id);
  const ids = (sessions: readonly WorkSession[] | undefined) => sessions?.map((s) => s.id);

  it("without one, every list is in its automatic order and says it can be moved", () => {
    const { p, a, b, c, key } = three();
    const model = build({ index: index([p]), sessions: [a, b, c] });
    expect(ids(rowsOf(model, p.id)?.sessions)).toEqual([c.id, b.id, a.id]);
    expect(list(model, key)).toEqual({ key, shown: [c.id, b.id, a.id], rest: [], manual: false });
    expect(list(model, `wz:unit:${ENG.id}`)).toMatchObject({ shown: [p.id], manual: false });
    expect(model.order).toEqual([ENG.id]);
  });

  it("orders the sections with Personal among them; a new one goes last", () => {
    const personalRepos = [{ projectId: uid("b1"), name: "notes" }] as WorkProjectIndex["personalRepos"];
    const teams = [project("A"), project("B", { top: OPS })];
    const orders = { "wz:sections": ["personal", OPS.id, ENG.id] };
    const model = build({ index: index(teams, { personalRepos }), orders });
    expect(model.order).toEqual(["personal", OPS.id, ENG.id]);
    expect(model.sections.map((s) => s.key)).toEqual([OPS.id, ENG.id]);
    expect(list(model, "wz:sections")).toMatchObject({ shown: model.order, manual: true });
    const more = build({ index: index([...teams, project("C", { top: ADS })], { personalRepos }), orders });
    expect(more.order).toEqual(["personal", OPS.id, ENG.id, ADS.id]);
    // Automatic: the departments, then Personal.
    expect(build({ index: index(teams, { personalRepos }) }).order).toEqual([ENG.id, OPS.id, "personal"]);
  });

  it("orders projects and repositories; new ones go after the placed ones", () => {
    const [a, b, c] = [project("A"), project("B"), project("C")];
    const repos = ["r1", "r2", "r3"].map((name) => ({ projectId: uid("b1"), name }));
    const [r1, r2, r3] = repos.map((r) => r.projectId) as [string, string, string];
    const model = build({
      index: index([a, b, c], { personalRepos: repos as WorkProjectIndex["personalRepos"] }),
      // A repository that works comes first automatically; in the person's order it stays where they put it.
      sessions: [session({ projectId: r1, status: "running" })],
      orders: { [`wz:unit:${ENG.id}`]: [c.id, a.id], "wz:personal": [r3, r1] },
    });
    expect(model.sections[0]?.projects.map((p) => p.name)).toEqual(["C", "A", "B"]);
    expect(model.personal?.repos.map((r) => r.projectId)).toEqual([r3, r1, r2]);
  });

  it("a placed session keeps its place when its activity changes; a new one shows above", () => {
    const { p, a, b, c, key } = three();
    const orders = { [key]: [a.id, b.id, c.id] };
    const busy = { ...c, status: "running" as const, updatedAt: hour(12) };
    const model = build({ index: index([p]), sessions: [busy, b, a], orders });
    expect(ids(rowsOf(model, p.id)?.sessions)).toEqual([a.id, b.id, c.id]);
    const fresh = session({ teamProject: at(p), updatedAt: hour(8) });
    const next = build({ index: index([p]), sessions: [busy, b, a, fresh], orders });
    expect(ids(rowsOf(next, p.id)?.sessions)).toEqual([fresh.id, a.id, c.id]);
    expect(list(next, key)?.rest).toEqual([b.id]);
  });

  it("never hides behind the cap a session that works, waits on the person or is open", () => {
    const p = project("Portal");
    const key = `wz:project:${p.id}`;
    const idle = Array.from({ length: SUB_ROW_CAP + 1 }, () => session({ teamProject: at(p) }));
    const working = session({ teamProject: at(p), status: "running" });
    const asks = session({ teamProject: at(p), status: "waiting_approval", pendingApprovals: 1 });
    const queued = session({ teamProject: at(p), queuedCount: 1 });
    const turn = session({
      teamProject: at(p),
      attention: { approval: false, lastTurnEndedAt: hour(11) },
    } as Partial<WorkSession>);
    const open = session({ teamProject: at(p) });
    const all = [...idle, working, asks, queued, turn, open];
    const orders = { [key]: all.map((s) => s.id) };
    const model = build({ index: index([p]), sessions: all, orders, openSessionId: open.id });
    const row = rowsOf(model, p.id);
    expect(ids(row?.sessions)).toEqual([working, asks, queued, turn, open].map((s) => s.id));
    expect(row?.more).toBe(idle.length);
    expect(list(model, key)?.rest).toEqual(idle.map((s) => s.id));
    // Needs you keeps its own order whatever the person's is.
    expect(model.needsYou?.rows.map((r) => r.session.id)).toContain(turn.id);
  });

  it("the drawn rows are the same ones after any of them moves", () => {
    const p = project("Portal");
    const key = `wz:project:${p.id}`;
    const all = Array.from({ length: 6 }, (_, i) =>
      session({ teamProject: at(p), ...(i === 4 ? { status: "running" as const } : {}) }),
    );
    let orders = { [key]: all.map((s) => s.id) };
    const drawn = () => {
      const model = build({ index: index([p]), sessions: all, orders, openSessionId: all[5]?.id ?? null });
      return list(model, key) as NonNullable<ReturnType<typeof list>>;
    };
    const before = drawn();
    for (const id of before.shown)
      for (let slot = 0; slot <= before.shown.length; slot++) {
        const moved = moveToSlot(before.shown, id, slot);
        if (!moved) continue;
        orders = { [key]: orderToSave(moved, before.rest, orders[key]) };
        expect(drawn().shown).toEqual(moved);
        orders = { [key]: orderToSave(before.shown, before.rest, undefined) };
      }
  });

  it("orders child sessions under their own parent, and a hidden parent never hides a working child", () => {
    const p = project("Portal");
    const key = `wz:project:${p.id}`;
    const tops = Array.from({ length: SUB_ROW_CAP + 1 }, () => session({ teamProject: at(p) }));
    const parent = tops.at(-1) as WorkSession;
    const [c1, c2] = [
      session({ teamProject: at(p), parentSessionId: parent.id }),
      session({ teamProject: at(p), parentSessionId: parent.id, status: "running" }),
    ];
    const orders = { [key]: tops.map((s) => s.id), [`wz:session:${parent.id}`]: [c1.id, c2.id] };
    const model = build({ index: index([p]), sessions: [...tops, c1, c2], orders });
    expect(ids(rowsOf(model, p.id)?.sessions)).toEqual([tops[0], tops[1], parent, c1, c2].map((s) => s?.id));
    expect(list(model, key)?.shown).toEqual([tops[0]?.id, tops[1]?.id, parent.id]);
    expect(list(model, `wz:session:${parent.id}`)).toMatchObject({ shown: [c1.id, c2.id], manual: true });
  });

  it("ids that are gone are ignored, and a session that was settled returns to its place", () => {
    const { p, a, b, c, key } = three();
    const orders = { [key]: [uid("c1"), c.id, b.id, a.id] };
    const drawn = (middle: WorkSession, openSessionId: string | null = null) =>
      ids(
        rowsOf(build({ index: index([p]), sessions: [a, middle, c], orders, openSessionId }), p.id)?.sessions,
      );
    const settled = { ...b, settledAt: hour(11) };
    expect(drawn(settled)).toEqual([c.id, a.id]);
    expect(drawn(settled, b.id)).toEqual([c.id, a.id]);
    expect(drawn(b)).toEqual([c.id, b.id, a.id]);
    // A move made meanwhile does not lose the place either.
    expect(orderToSave([a.id, c.id], [], orders[key])).toContain(b.id);
  });

  it("the children of a settled parent take a place in the order, and none in the cap", () => {
    const p = project("Portal");
    const key = `wz:project:${p.id}`;
    const parent = session({ teamProject: at(p), settledAt: hour(11) });
    const child = session({ teamProject: at(p), parentSessionId: parent.id });
    const others = Array.from({ length: SUB_ROW_CAP + 1 }, () => session({ teamProject: at(p) }));
    const [first, second, third, hidden] = others.map((s) => s.id) as [string, string, string, string];
    const model = build({
      index: index([p]),
      sessions: [parent, child, ...others],
      orders: { [key]: [first, child.id, second, third, hidden] },
    });
    expect(list(model, key)).toMatchObject({ shown: [first, child.id, second, third], rest: [hidden] });
  });

  it("a closed list shows what it keeps in the person's order and cannot be moved", () => {
    const { p, a, b, c, key } = three();
    const [x, y] = [a, c].map((s) => ({
      ...s,
      attention: { approval: true, lastTurnEndedAt: null },
      pendingApprovals: 1,
    })) as [WorkSession, WorkSession];
    const base = { index: index([p]), sessions: [x, y, b], orders: { [key]: [y.id, b.id, x.id] } };
    const closed = build({ ...base, collapsed: new Set([`project:${p.id}`]) });
    expect(ids(rowsOf(closed, p.id)?.sessions)).toEqual([y.id, x.id]);
    expect(list(closed, key)).toBeUndefined();
    const department = build({ ...base, collapsed: new Set([ENG.id]) });
    expect(list(department, `wz:unit:${ENG.id}`)).toBeUndefined();
    expect(list(department, key)).toBeUndefined();
    expect(list(department, "wz:sections")).toBeDefined();
  });

  it("the caps of projects and repositories work over the person's order", () => {
    const projects = Array.from({ length: SECTION_PROJECT_CAP + 2 }, (_, i) => project(`P${i + 10}`));
    const last = projects.at(-1) as WorkProjectSummary;
    const repos = Array.from({ length: PERSONAL_REPO_CAP + 2 }, (_, i) => ({
      projectId: uid("b1"),
      name: `r${i}`,
    }));
    const busy = repos.at(-1)?.projectId as string;
    const model = build({
      index: index(projects, { personalRepos: repos as WorkProjectIndex["personalRepos"] }),
      sessions: [session({ projectId: busy, status: "running" })],
      orders: { [`wz:unit:${ENG.id}`]: [last.id], "wz:personal": repos.map((r) => r.projectId) },
    });
    expect(model.sections[0]?.projects[0]?.id).toBe(last.id);
    expect(model.sections[0]).toMatchObject({ moreProjects: 2 });
    expect(list(model, `wz:unit:${ENG.id}`)?.rest).toHaveLength(2);
    expect(model.personal?.repos).toHaveLength(PERSONAL_REPO_CAP);
    expect(model.personal?.repos.at(-1)?.projectId).toBe(busy);
  });

  it("a company-sized sidebar builds quickly", () => {
    const projects = Array.from({ length: 300 }, (_, i) => project(`P${i}`));
    const sessions = Array.from({ length: 3000 }, (_, i) =>
      session({ teamProject: at(projects[i % 300] as WorkProjectSummary) }),
    );
    const orders = Object.fromEntries(
      projects.map((p) => [
        `wz:project:${p.id}`,
        sessions.filter((s) => s.teamProject?.id === p.id).map((s) => s.id),
      ]),
    );
    const start = performance.now();
    build({ index: index(projects), sessions, orders });
    expect(performance.now() - start).toBeLessThan(500);
  });
});
