import { describe, expect, it } from "vitest";
import { Project } from "./device";
import { DeviceToServerFrame, DiffResultFrame } from "./device-link";
import { SERVER_ONLY_SESSION_EVENTS, SessionEvent, WorkPauseReason } from "./session-events";
import { SessionVisibilityKind, WORK_PROJECT_LIMITS } from "./work-projects";
import {
  ASSIGN_REFUSAL_TEXT,
  AssignPreview,
  AssignRefusal,
  AssignWorkSessionResult,
  AudiencePeople,
  AudiencePreview,
  CreatePromptRequest,
  CreateWorkSessionRequest,
  SessionAudienceInput,
  UpdateWorkSessionRequest,
  UpdateWorkSessionVisibilityRequest,
  UpdateWorkSessionVisibilityResult,
  WorkPrompt,
  WorkSession,
  WorkSessionAgentRef,
  WorkSessionAssign,
  WorkSessionAttention,
  WorkSessionChanges,
  WorkSessionDetail,
  WorkSessionDiff,
  WorkSessionOrigin,
  WorkSessionRemovedEvent,
  WorkSessionVisibilityChangedEvent,
  WorkSessionVisibilityView,
} from "./work-session";

/** Distinct valid UUIDs (v4 layout) for bound and uniqueness tests. */
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ids = (count: number, from = 1) => Array.from({ length: count }, (_, i) => uuid(from + i));
const [a, b, c] = ids(3);
const now = "2026-10-22T10:00:00.000Z";

it("accepts an omitted mode or explicit queue and rejects unsupported prompt modes", () => {
  const body = "Review the change";
  expect(CreatePromptRequest.parse({ body })).toEqual({ body });
  expect(CreatePromptRequest.parse({ body, requestedMode: "queue" })).toEqual({
    body,
    requestedMode: "queue",
  });
  for (const requestedMode of ["interrupt", "steer", "", null, 1]) {
    expect(CreatePromptRequest.safeParse({ body, requestedMode }).success).toBe(false);
  }
});

it("requires a complete target for a privileged prompt and never trusts a client capability", () => {
  const body = "Review the change";
  const target = {
    body,
    operationId: a,
    requestedMode: "steer",
    expectedActivePromptId: b,
    expectedAttemptId: c,
    expectedQueueRevision: 1,
  };
  expect(CreatePromptRequest.parse(target)).toEqual(target);
  expect(CreatePromptRequest.parse({ ...target, requestedMode: "interrupt" })).toEqual({
    ...target,
    requestedMode: "interrupt",
  });
  for (const invalid of [
    { operationId: undefined },
    { expectedActivePromptId: undefined },
    { expectedAttemptId: undefined },
    { expectedQueueRevision: undefined },
    { expectedQueueRevision: 0 },
    { supportsSteer: true },
    { controlTarget: {} },
    { requestedMode: "queue" },
    { attachmentIds: [a] },
    { authorAgentId: a },
    { attemptId: a },
    { delivery: "steer" },
  ]) {
    expect(CreatePromptRequest.safeParse({ ...target, ...invalid }).success).toBe(false);
  }
});

describe("checkout projections", () => {
  const file = { path: "src/new.txt", oldPath: "src/old.txt", status: "renamed", additions: 0, deletions: 0 };
  const minimal = { files: [file], truncated: false, branch: "main", headSha: "abc123" };
  const patch =
    "diff --git a/src/old.txt b/src/new.txt\nsimilarity index 100%\nrename from src/old.txt\nrename to src/new.txt\n";
  for (const [label, schema, legacy] of [
    ["DiffResultFrame", DiffResultFrame, { ...minimal, type: "diff.result", requestId: uuid(10), patch }],
    [
      "DeviceToServerFrame",
      DeviceToServerFrame,
      { ...minimal, type: "diff.result", requestId: uuid(10), patch },
    ],
    ["WorkSessionChanges", WorkSessionChanges, { ...minimal, at: now }],
    ["WorkSessionDiff", WorkSessionDiff, { ...minimal, patch, generatedAt: now }],
  ] as const) {
    it(`preserves legacy data and independently pinned and current digests for ${label}`, () => {
      expect(schema.parse(legacy)).toEqual(legacy);
      expect(schema.safeParse({ ...legacy, headSha: "/local/path" }).success).toBe(false);
      for (const length of [40, 64]) {
        const modern = {
          ...legacy,
          branch: null,
          projectLocalId: "lp_project",
          baseState: "commit",
          baseSha: "a".repeat(length),
          headSha: "b".repeat(length),
          dirty: true,
        };
        expect(schema.parse(modern)).toEqual(modern);
        for (const invalid of [
          { baseSha: "a".repeat(length - 1) },
          { baseSha: "A".repeat(length) },
          { baseSha: undefined },
          { headSha: "abc123" },
          { baseState: "unborn" },
          { baseState: "unknown" },
          { baseState: "non_git" },
          { baseState: undefined },
          { projectLocalId: "../project" },
          { projectLocalId: "https://origin.invalid" },
          { projectLocalId: "C:\\project" },
          { branch: "/host/branch" },
          { branch: "../../outside" },
          { dirty: false },
          { git: false },
        ])
          expect(schema.safeParse({ ...modern, ...invalid }).success).toBe(false);
      }
      for (const baseState of ["unknown", "unborn", "non_git"]) {
        const empty = {
          ...legacy,
          files: [],
          baseState,
          branch: null,
          headSha: null,
          dirty: false,
          git: baseState !== "non_git",
          ...("patch" in legacy ? { patch: "" } : {}),
        };
        expect(schema.parse(empty)).toEqual(empty);
      }
    });
    it(`checks both paths even in a truncated dirty response for ${label}`, () => {
      const next = { ...legacy, baseState: "unknown", dirty: true, headSha: null, truncated: true };
      for (const unsafe of [
        "/host/item",
        "C:\\outside",
        "//remote/share",
        "src/../../private",
        "~/key",
        "danger\nnext",
        "file\u0000",
        "a\\b",
        "a//b",
        "a/./b",
      ]) {
        for (const key of ["path", "oldPath"]) {
          expect(schema.safeParse({ ...next, files: [{ ...file, [key]: unsafe }] }).success).toBe(false);
        }
      }
      const trimmed = { ...next, files: [], ...("patch" in legacy ? { patch: "" } : {}) };
      expect(schema.parse(trimmed)).toEqual(trimmed);
    });
  }

  it("removes legacy unsafe entries at decode without forwarding either side of a rename", () => {
    const incoming = {
      ...minimal,
      type: "diff.result",
      requestId: uuid(11),
      patch,
      files: [file, { ...file, path: "/host/file" }, { ...file, oldPath: "../old" }],
    };
    const safe = { ...incoming, files: [file], dirty: true, truncated: true };
    expect(DiffResultFrame.parse(incoming)).toEqual(safe);
    expect(DeviceToServerFrame.parse(incoming)).toEqual(safe);
  });

  it("rejects unsafe patch headers in both on-demand responses and transport frames", () => {
    for (const head of [
      "diff --git a/src/x b/../../hidden",
      "diff --git /root/x b/src/x",
      'diff --git "a/../private" "b/x"',
      "--- /host/a",
      "+++ C:\\outside",
      "rename from ../outside",
      "rename to /host/file",
      "copy from /host/file",
      "copy to ../../hidden",
      "Binary files /host/a and b/x differ",
      "diff --cc ../other",
      "Index: ~/other",
      "diff --git\ta/path b/../../private",
      "rename from\t/home/private",
      "---\t/host/private",
      "+++\t/host/private",
      "copy to /host/private\r",
      "diff --git a/path b/path /host/private",
    ]) {
      const unsafe = { ...minimal, patch: `${head}\n` };
      expect(WorkSessionDiff.safeParse({ ...unsafe, generatedAt: now }).success).toBe(false);
      expect(DiffResultFrame.safeParse({ ...unsafe, type: "diff.result", requestId: uuid(12) }).success).toBe(
        false,
      );
    }
  });
});

/** A `work_session.updated` payload as the API sent it before 07.9 (no visibility, no team project). */
const oldSession = {
  id: uuid(100),
  conversationId: uuid(101),
  projectId: uuid(102),
  projectName: "web",
  deviceId: uuid(103),
  deviceName: "Ana's MacBook",
  deviceOnline: true,
  runtime: "claude-code",
  model: null,
  permissionMode: "default",
  worktree: false,
  branch: "main",
  status: "idle",
  title: "Fix the login redirect",
  titleSource: "user",
  createdBy: uuid(104),
  createdByName: "Ana",
  queuedCount: 0,
  pendingApprovals: 0,
  lastError: null,
  settings: { requested: {}, effective: null, pending: false },
  fullAccess: false,
  runningSince: null,
  diffStat: null,
  createdAt: now,
  updatedAt: now,
};

const person = (n: number, name: string) => ({ userId: uuid(n), name, avatarUrl: null });

const teamView = {
  kind: "teams",
  projectDefault: "project",
  project: { kind: "team", id: uuid(200), name: "Customer portal" },
  owner: { userId: uuid(104), name: "Ana Ruiz" },
  teams: [
    { id: uuid(201), name: "Web", kind: "team", memberCount: 6, selected: true, active: true },
    { id: uuid(202), name: "Design", kind: "department", memberCount: 3, selected: true, active: false },
  ],
  people: [
    { ...person(301, "Bea"), active: true },
    { ...person(302, "Carlos"), active: true },
    { ...person(303, "Dani"), active: false },
  ],
  viewers: {
    count: 12,
    people: [
      { ...person(104, "Ana Ruiz"), reason: "owner", via: null },
      { ...person(305, "Eva"), reason: "device_owner", via: null },
      { ...person(306, "Fran"), reason: "lead", via: null },
      { ...person(307, "Gus"), reason: "member", via: null },
      ...ids(8, 400).map((userId, i) => ({
        userId,
        name: `Person ${i}`,
        avatarUrl: "/api/v1/users/x/avatar",
        reason: "team",
        via: { id: uuid(201), name: "Web" },
      })),
    ],
    more: 0,
  },
  alwaysVisible: {
    admins: true,
    deviceOwner: { userId: uuid(305), firstName: "Eva", deviceName: "Eva's MacBook", isViewer: false },
  },
  viewerCan: { change: true },
  viewerState: null,
};

const personalView = {
  kind: "project",
  projectDefault: null,
  project: { kind: "personal", deviceName: "Ana's MacBook" },
  owner: { userId: uuid(104), name: "Ana Ruiz" },
  teams: [],
  people: [],
  viewers: {
    count: 2,
    people: [
      { ...person(104, "Ana Ruiz"), reason: "owner", via: null },
      { ...person(308, "Hugo"), reason: "device", via: { id: uuid(103), name: "Ana's MacBook" } },
    ],
    more: 0,
  },
  alwaysVisible: { admins: true, deviceOwner: null },
  viewerCan: { change: false },
  viewerState: null,
};

describe("session audience input (07.9-01, D-04, D-07)", () => {
  it("has exactly one request shape per visibility kind", () => {
    expect([...SessionAudienceInput.options.map((o) => o.shape.kind.value)].sort()).toEqual(
      [...SessionVisibilityKind.options].sort(),
    );
  });

  it("parses the four kinds", () => {
    for (const input of [
      { kind: "owner" },
      { kind: "project" },
      { kind: "teams", teamIds: [a] },
      { kind: "people", userIds: [a, b] },
    ]) {
      expect(SessionAudienceInput.parse(input), input.kind).toEqual(input);
      expect(UpdateWorkSessionVisibilityRequest.parse(input), input.kind).toEqual(input);
    }
  });

  it("refuses a request whose kind and entries disagree, empty or oversized lists and duplicates", () => {
    const tooManyTeams = ids(WORK_PROJECT_LIMITS.teamIdsMax + 1);
    const tooManyPeople = ids(WORK_PROJECT_LIMITS.userIdsMax + 1);
    expect(tooManyTeams).toHaveLength(51);
    expect(tooManyPeople).toHaveLength(101);
    for (const bad of [
      { kind: "teams" },
      { kind: "teams", teamIds: [] },
      { kind: "teams", teamIds: tooManyTeams },
      { kind: "people", userIds: [] },
      { kind: "people", userIds: tooManyPeople },
      { kind: "teams", teamIds: [a, a] },
      { kind: "people", userIds: [a, b, a] },
      { kind: "owner", userIds: [a] },
      { kind: "project", teamIds: [a] },
      { kind: "teams", teamIds: [a], userIds: [b] },
      { kind: "everyone" },
      { kind: "people", userIds: [a], extra: true },
      { kind: "people", userIds: ["not-a-uuid"] },
      {},
    ]) {
      expect(SessionAudienceInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    // The bounds are exactly the limits (50 teams, 100 people).
    expect(SessionAudienceInput.safeParse({ kind: "teams", teamIds: ids(50) }).success).toBe(true);
    expect(SessionAudienceInput.safeParse({ kind: "people", userIds: ids(100) }).success).toBe(true);
  });

  it("CreateWorkSessionRequest parses as before without visibility and accepts an audience", () => {
    const projectId = uuid(102);
    const before = CreateWorkSessionRequest.parse({ projectId });
    expect(before).toEqual({ projectId, runtime: "claude-code", worktree: false });
    expect(before).not.toHaveProperty("visibility");
    expect(
      CreateWorkSessionRequest.parse({ projectId, visibility: { kind: "people", userIds: [a] } }).visibility,
    ).toEqual({ kind: "people", userIds: [a] });
    expect(
      CreateWorkSessionRequest.safeParse({ projectId, visibility: { kind: "teams", teamIds: [] } }).success,
    ).toBe(false);
  });

  it("CreateWorkSessionRequest takes an optional boolean rememberMode (07.13.1.1.3 D-03, D-04)", () => {
    const projectId = uuid(103);
    expect(CreateWorkSessionRequest.parse({ projectId })).not.toHaveProperty("rememberMode");
    expect(
      CreateWorkSessionRequest.parse({ projectId, permissionMode: "plan", rememberMode: false }).rememberMode,
    ).toBe(false);
    expect(CreateWorkSessionRequest.parse({ projectId, rememberMode: true }).rememberMode).toBe(true);
    expect(CreateWorkSessionRequest.safeParse({ projectId, rememberMode: "no" }).success).toBe(false);
  });
});

describe("work session list DTO summary (07.9-01, R1)", () => {
  it("an old replayed DTO without visibility or teamProject still parses", () => {
    const parsed = WorkSession.parse(oldSession);
    expect(parsed.visibility).toBeUndefined();
    expect(parsed.teamProject).toBeUndefined();
  });

  it("parses the summary and the team project; refuses a negative count", () => {
    const visibility = { kind: "teams", activeCount: 2, differsFromDefault: true, firstTeamName: "Web" };
    const teamProject = { id: uuid(200), name: "Customer portal" };
    const parsed = WorkSession.parse({ ...oldSession, visibility, teamProject });
    expect(parsed.visibility).toEqual(visibility);
    expect(parsed.teamProject).toEqual(teamProject);
    expect(WorkSession.parse({ ...oldSession, teamProject: null }).teamProject).toBeNull();
    expect(
      WorkSession.safeParse({ ...oldSession, visibility: { ...visibility, activeCount: -1 } }).success,
    ).toBe(false);
    expect(WorkSession.safeParse({ ...oldSession, visibility: { ...visibility, kind: "org" } }).success).toBe(
      false,
    );
  });
});

describe("work session per-viewer fields (07.10-02, PD-03, PD-04)", () => {
  it("teamProjectHidden: true parses with teamProject null; a DTO without it (replayed, ws:) parses; a non-boolean is refused", () => {
    const hidden = WorkSession.parse({ ...oldSession, teamProject: null, teamProjectHidden: true });
    expect(hidden).toMatchObject({ teamProject: null, teamProjectHidden: true });
    expect(WorkSession.parse(oldSession).teamProjectHidden).toBeUndefined();
    expect(WorkSession.safeParse({ ...oldSession, teamProjectHidden: "yes" }).success).toBe(false);
  });

  it("WorkSessionAttention: approval with a null or ISO lastTurnEndedAt parses; a missing approval is refused", () => {
    expect(WorkSessionAttention.parse({ approval: true, lastTurnEndedAt: null })).toEqual({
      approval: true,
      lastTurnEndedAt: null,
    });
    expect(WorkSessionAttention.parse({ approval: false, lastTurnEndedAt: now }).lastTurnEndedAt).toBe(now);
    expect(WorkSessionAttention.safeParse({ lastTurnEndedAt: null }).success).toBe(false);
    expect(WorkSessionAttention.safeParse({ approval: true, lastTurnEndedAt: "yesterday" }).success).toBe(
      false,
    );
  });

  it("a WorkSession parses with attention (list, detail, user:) and without it (ws:, replayed)", () => {
    const attention = { approval: true, lastTurnEndedAt: now };
    expect(WorkSession.parse({ ...oldSession, attention }).attention).toEqual(attention);
    expect(WorkSession.parse(oldSession).attention).toBeUndefined();
    expect(WorkSession.safeParse({ ...oldSession, attention: { approval: "yes" } }).success).toBe(false);
  });
});

describe("a session that comes back after a restart (ADR-0200)", () => {
  const resuming = {
    state: "retrying",
    until: now,
    detail: "The folder isn’t available on the computer yet.",
    promptId: a,
  };

  it("has its own optional field, and leaves the closed list of waits as installed apps know it", () => {
    expect(WorkSession.parse({ ...oldSession, resuming }).resuming).toEqual(resuming);
    expect(WorkSession.parse({ ...oldSession, resuming: null }).resuming).toBeNull();
    expect(WorkSession.parse(oldSession).resuming).toBeUndefined();
    expect(WorkPauseReason.options).toEqual(["usage", "account", "access"]);
  });

  it("is read by a page of before, which only does not know the field", () => {
    const before = WorkSession.omit({ resuming: true });
    expect(before.parse({ ...oldSession, resuming })).toEqual(before.parse(oldSession));
  });
});

describe("visibility panel view (07.9-01, D-04, D-11, D-12, R2, R12)", () => {
  it("parses a team-project view and a personal view", () => {
    expect(WorkSessionVisibilityView.parse(teamView).viewers.people).toHaveLength(12);
    expect(WorkSessionVisibilityView.parse(personalView).project).toEqual({
      kind: "personal",
      deviceName: "Ana's MacBook",
    });
    expect(
      WorkSessionVisibilityView.parse({ ...personalView, viewerState: "left_project" }).viewerState,
    ).toBe("left_project");
  });

  it("parses the hidden form (07.10-07, HI-01): a project the viewer can't open, with no id and no name", () => {
    const hidden = { ...teamView, project: { kind: "hidden" }, projectDefault: null, teams: [], people: [] };
    expect(WorkSessionVisibilityView.parse(hidden).project).toEqual({ kind: "hidden" });
    // Strict: the hidden variant never carries the project's id or name.
    expect(
      WorkSessionVisibilityView.parse({ ...hidden, project: { kind: "hidden", id: uuid(1), name: "x" } })
        .project,
    ).toEqual({ kind: "hidden" });
  });

  it("refuses more than 50 viewer rows, an unknown reason, a project kind outside team/personal", () => {
    const rows = ids(WORK_PROJECT_LIMITS.viewersMax + 1, 500).map((userId) => ({
      userId,
      name: "x",
      avatarUrl: null,
      reason: "member",
      via: null,
    }));
    expect(
      WorkSessionVisibilityView.safeParse({ ...teamView, viewers: { count: 51, people: rows, more: 0 } })
        .success,
    ).toBe(false);
    expect(
      WorkSessionVisibilityView.safeParse({
        ...teamView,
        viewers: { count: 50, people: rows.slice(0, 50), more: 1 },
      }).success,
    ).toBe(true);
    const badReason = {
      ...teamView,
      viewers: { ...teamView.viewers, people: [{ ...person(104, "Ana"), reason: "admin", via: null }] },
    };
    expect(WorkSessionVisibilityView.safeParse(badReason).success).toBe(false);
    expect(
      WorkSessionVisibilityView.safeParse({ ...teamView, project: { kind: "org", id: uuid(1), name: "x" } })
        .success,
    ).toBe(false);
    expect(WorkSessionVisibilityView.safeParse({ ...teamView, viewerState: "gone" }).success).toBe(false);
    expect(
      WorkSessionVisibilityView.safeParse({
        ...teamView,
        alwaysVisible: { admins: false, deviceOwner: null },
      }).success,
    ).toBe(false);
  });

  it("the update result reports who lost access, at most three names", () => {
    const result = { visibility: teamView, removedCount: 4, removedNames: ["Bea", "Carlos", "Dani"] };
    expect(UpdateWorkSessionVisibilityResult.parse(result).removedCount).toBe(4);
    expect(
      UpdateWorkSessionVisibilityResult.safeParse({
        ...result,
        removedNames: ["Bea", "Carlos", "Dani", "Eva"],
      }).success,
    ).toBe(false);
    expect(UpdateWorkSessionVisibilityResult.safeParse({ ...result, removedCount: -1 }).success).toBe(false);
  });

  it("the draft people search and preview are bounded", () => {
    const people = ids(10, 600).map((userId) => ({ userId, name: "x", avatarUrl: null }));
    expect(AudiencePeople.parse({ people }).people).toHaveLength(10);
    expect(
      AudiencePeople.safeParse({ people: [...people, { userId: uuid(700), name: "y", avatarUrl: null }] })
        .success,
    ).toBe(false);
    const preview = {
      count: 9,
      people: people.slice(0, 5),
      alwaysVisible: { admins: true, deviceOwner: null },
    };
    expect(AudiencePreview.parse(preview).count).toBe(9);
    expect(AudiencePreview.safeParse({ ...preview, people: people.slice(0, 6) }).success).toBe(false);
  });

  it("WorkSessionDetail carries an optional viewerState", () => {
    const detail = { session: oldSession, prompts: [], approvals: [], events: [], lastSeq: 0 };
    expect(WorkSessionDetail.parse(detail).viewerState).toBeUndefined();
    expect(WorkSessionDetail.parse({ ...detail, viewerState: null }).viewerState).toBeNull();
    expect(WorkSessionDetail.parse({ ...detail, viewerState: "left_project" }).viewerState).toBe(
      "left_project",
    );
    expect(WorkSessionDetail.safeParse({ ...detail, viewerState: "removed" }).success).toBe(false);
  });

  it("realtime payloads carry ids only", () => {
    expect(WorkSessionRemovedEvent.parse({ id: a })).toEqual({ id: a });
    expect(WorkSessionVisibilityChangedEvent.parse({ workSessionId: c })).toEqual({ workSessionId: c });
    expect(WorkSessionRemovedEvent.safeParse({ id: "x" }).success).toBe(false);
    expect(Object.keys(WorkSessionRemovedEvent.shape)).toEqual(["id"]);
    expect(Object.keys(WorkSessionVisibilityChangedEvent.shape)).toEqual(["workSessionId"]);
  });
});

describe("Project.teamProject (07.9-01, R5)", () => {
  const project = {
    id: uuid(102),
    deviceId: uuid(103),
    deviceName: "Ana's MacBook",
    deviceOnline: true,
    name: "web",
    gitRemote: null,
    defaultBranch: "main",
    available: true,
    createdAt: now,
  };

  it("D-14: a repository in a project the caller cannot open carries no project, only the flag", () => {
    const hidden = Project.parse({ ...project, teamProject: null, teamProjectHidden: true });
    expect(hidden).toMatchObject({ teamProject: null, teamProjectHidden: true });
    expect(Project.parse(project).teamProjectHidden).toBeUndefined();
    expect(Project.safeParse({ ...project, teamProjectHidden: "yes" }).success).toBe(false);
  });

  it("parses without teamProject, with null and with the team project and its default", () => {
    expect(Project.parse(project).teamProject).toBeUndefined();
    expect(Project.parse({ ...project, teamProject: null }).teamProject).toBeNull();
    const teamProject = { id: uuid(200), name: "Customer portal", defaultVisibility: "owner" };
    expect(Project.parse({ ...project, teamProject }).teamProject).toEqual(teamProject);
    expect(
      Project.safeParse({ ...project, teamProject: { ...teamProject, defaultVisibility: "teams" } }).success,
    ).toBe(false);
  });
});

describe("bot-authored prompts, the session's bot and the per-viewer origin (07.16 D-06, D-08, D-13, PD-19)", () => {
  /** A `prompt.updated` payload as 07.15 stored it (no agent author, no taint). */
  const oldPrompt = {
    id: uuid(300),
    workSessionId: oldSession.id,
    authorUserId: uuid(104),
    authorName: "Ana",
    originDeviceId: null,
    body: "Run the tests",
    status: "queued",
    position: 1,
    createdAt: now,
    dispatchedAt: null,
    completedAt: null,
  };
  const scout = { agentId: uuid(400), displayName: "Scout", handle: "scout" };

  it("a prompt written by a bot carries the bot and the taint; the author stays the sponsor", () => {
    const parsed = WorkPrompt.parse({ ...oldPrompt, authorAgent: scout, tainted: true });
    expect(parsed.authorAgent).toEqual(scout);
    expect(parsed.tainted).toBe(true);
    expect(parsed.authorUserId).toBe(uuid(104));
    expect(WorkPrompt.parse({ ...oldPrompt, authorAgent: null }).authorAgent).toBeNull();
  });

  it("a stored 07.15 prompt without them still parses", () => {
    const parsed = WorkPrompt.parse(oldPrompt);
    expect(parsed.authorAgent).toBeUndefined();
    expect(parsed.tainted).toBeUndefined();
  });

  it("the agent ref is bounded", () => {
    expect(WorkSessionAgentRef.safeParse(scout).success).toBe(true);
    expect(WorkSessionAgentRef.safeParse({ ...scout, handle: "x".repeat(65) }).success).toBe(false);
    expect(WorkSessionAgentRef.safeParse({ ...scout, agentId: "scout" }).success).toBe(false);
  });

  it("a session names the bot that started it; older payloads parse without it", () => {
    expect(WorkSession.parse({ ...oldSession, startedByAgent: scout }).startedByAgent).toEqual(scout);
    expect(WorkSession.parse({ ...oldSession, startedByAgent: null }).startedByAgent).toBeNull();
    expect(WorkSession.parse(oldSession).startedByAgent).toBeUndefined();
  });

  it("the detail carries an optional, nullable origin; threads are channels with a root", () => {
    const detail = { session: oldSession, prompts: [oldPrompt], approvals: [], events: [], lastSeq: 0 };
    const origin = {
      conversationId: uuid(500),
      kind: "channel",
      name: "billing",
      threadRootId: uuid(501),
      messageId: uuid(502),
    };
    expect(WorkSessionDetail.parse({ ...detail, origin }).origin).toEqual(origin);
    expect(WorkSessionDetail.parse({ ...detail, origin: null }).origin).toBeNull();
    expect(WorkSessionDetail.parse(detail).origin).toBeUndefined();
    for (const kind of ["channel", "dm", "group", "ai_chat"]) {
      expect(WorkSessionOrigin.safeParse({ ...origin, kind, threadRootId: null }).success, kind).toBe(true);
    }
    expect(WorkSessionDetail.safeParse({ ...detail, origin: { ...origin, kind: "thread" } }).success).toBe(
      false,
    );
  });
});

describe("owner, Assign to me and the typed rename (07.13.1.1-01, D-04, D-05, D-06, D-11, D-12, D-14, D-15)", () => {
  it("a typed title is trimmed, 1-200 characters, one line, with no host path and no extra key", () => {
    expect(UpdateWorkSessionRequest.parse({ title: "  Fix login  " })).toEqual({ title: "Fix login" });
    expect(UpdateWorkSessionRequest.parse({ title: "x".repeat(200) }).title).toHaveLength(200);
    for (const title of [
      "",
      "   ",
      "x".repeat(201),
      "Fix\nlogin",
      "Fix\rlogin",
      "Fix\u2028login",
      "Fix\u0000login",
      "Fix\u001blogin",
      "Fix\u0085login",
      "Look at /Users/ana/x",
      "Look at C:\\x",
      "Read ~/notes",
    ]) {
      expect(UpdateWorkSessionRequest.safeParse({ title }).success, JSON.stringify(title)).toBe(false);
    }
    expect(UpdateWorkSessionRequest.safeParse({ title: "Fix login", source: "user" }).success).toBe(false);
    expect(UpdateWorkSessionRequest.safeParse({}).success).toBe(false);
  });

  it("IN-04: no bidi override or invisible format character, so a title cannot pose as another one", () => {
    for (const title of [
      "Fix \u202Enigol",
      "Fix\u202Alogin",
      "\u2066Fix login\u2069",
      "Fix\u200Elogin",
      "Fix\u200Flogin",
      "Fix\u200Blogin",
      "Fix\u2060login",
      "Fix\uFEFFlogin",
      "Fix\u00ADlogin",
    ]) {
      expect(UpdateWorkSessionRequest.safeParse({ title }).success, JSON.stringify(title)).toBe(false);
    }
    // The joiners scripts and emoji need stay allowed (Persian ZWNJ, a ZWJ emoji sequence).
    for (const title of [
      "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645",
      "Team \u{1F468}\u200D\u{1F4BB} work",
    ]) {
      expect(UpdateWorkSessionRequest.safeParse({ title }).success, JSON.stringify(title)).toBe(true);
    }
  });

  it("the creation title rule is unchanged", () => {
    const body = { projectId: a, title: "  Fix the login redirect on Safari  " };
    expect(CreateWorkSessionRequest.parse(body).title).toBe("Fix the login redirect on Safari");
  });

  it("names the seven assign refusals in order, each with one fixed sentence", () => {
    expect(AssignRefusal.options).toEqual([
      "not_on_server",
      "bot_session",
      "archived",
      "device_revoked",
      "device_not_shared",
      "not_allowed",
      "already_owner",
    ]);
    for (const code of AssignRefusal.options) {
      const text = ASSIGN_REFUSAL_TEXT[code];
      expect(text.length, code).toBeGreaterThan(1);
      expect(text.endsWith("."), code).toBe(true);
    }
    expect(Object.keys(ASSIGN_REFUSAL_TEXT).sort()).toEqual([...AssignRefusal.options].sort());
  });

  it("parses the assign state, the preview and the result", () => {
    expect(WorkSessionAssign.parse({ allowed: true, reason: null })).toEqual({ allowed: true, reason: null });
    expect(WorkSessionAssign.parse({ allowed: false, reason: "not_on_server" }).reason).toBe("not_on_server");
    expect(WorkSessionAssign.safeParse({ allowed: false, reason: "desktop" }).success).toBe(false);
    const preview = {
      allowed: true,
      reason: null,
      previousOwnerLosesAccess: true,
      othersLosingAccess: 2,
      cancelledPrompts: 1,
      turnRunning: false,
    };
    expect(AssignPreview.parse(preview)).toEqual(preview);
    expect(AssignPreview.safeParse({ ...preview, othersLosingAccess: -1 }).success).toBe(false);
    expect(AssignPreview.safeParse({ ...preview, cancelledPrompts: 1.5 }).success).toBe(false);
    const result = { session: oldSession, removedCount: 1, cancelledPrompts: 0, settingsDowngraded: false };
    expect(AssignWorkSessionResult.parse(result).removedCount).toBe(1);
    expect(AssignWorkSessionResult.safeParse({ ...result, removedCount: -1 }).success).toBe(false);
  });

  it("a session carries an optional, nullable, viewer-neutral device host kind", () => {
    expect(WorkSession.parse(oldSession).deviceHostKind).toBeUndefined();
    expect(WorkSession.parse({ ...oldSession, deviceHostKind: "service" }).deviceHostKind).toBe("service");
    expect(WorkSession.parse({ ...oldSession, deviceHostKind: "desktop" }).deviceHostKind).toBe("desktop");
    expect(WorkSession.parse({ ...oldSession, deviceHostKind: null }).deviceHostKind).toBeNull();
    expect(WorkSession.safeParse({ ...oldSession, deviceHostKind: "laptop" }).success).toBe(false);
  });

  it("the detail carries an optional per-viewer assign state", () => {
    const detail = { session: oldSession, prompts: [], approvals: [], events: [], lastSeq: 0 };
    expect(WorkSessionDetail.parse(detail).assign).toBeUndefined();
    const assign = { allowed: false, reason: "bot_session" };
    expect(WorkSessionDetail.parse({ ...detail, assign }).assign).toEqual(assign);
  });

  it("session.owner_changed is a session event only the API writes", () => {
    const e = { type: "session.owner_changed", fromUserId: a, toUserId: b };
    expect(SessionEvent.parse(e)).toEqual(e);
    expect(SessionEvent.safeParse({ ...e, toUserId: "bob" }).success).toBe(false);
    expect(SessionEvent.safeParse({ type: "session.owner_changed", fromUserId: a }).success).toBe(false);
    expect(SERVER_ONLY_SESSION_EVENTS.has("session.owner_changed")).toBe(true);
    expect(SERVER_ONLY_SESSION_EVENTS.has("account.switched")).toBe(true);
  });
});

describe("the settled state and the per-viewer archive hint (07.13.1.1.2-01, D-01, D-05)", () => {
  it("an older API's session (no settledAt, no canArchive) parses unchanged", () => {
    const parsed = WorkSession.parse(oldSession);
    expect(parsed.settledAt).toBeUndefined();
    expect(parsed.canArchive).toBeUndefined();
    const withOlderFields = { ...oldSession, canRename: true, deviceHostKind: "service" };
    expect(WorkSession.parse(withOlderFields)).toEqual(withOlderFields);
  });

  it("settledAt is a nullable ISO timestamp", () => {
    expect(WorkSession.parse({ ...oldSession, settledAt: null }).settledAt).toBeNull();
    expect(WorkSession.parse({ ...oldSession, settledAt: now }).settledAt).toBe(now);
    expect(WorkSession.safeParse({ ...oldSession, settledAt: "yesterday" }).success).toBe(false);
  });

  it("canArchive is an optional boolean", () => {
    expect(WorkSession.parse({ ...oldSession, canArchive: true }).canArchive).toBe(true);
    expect(WorkSession.parse({ ...oldSession, canArchive: false }).canArchive).toBe(false);
    expect(WorkSession.safeParse({ ...oldSession, canArchive: "yes" }).success).toBe(false);
  });
});

describe("steer state on the prompt and session DTOs (07.13.1.1.4 D-01, D-03, D-08)", () => {
  /** A `prompt.updated` payload as stored before 07.13.1.1.4 (no `steeredInto`). */
  const storedPrompt = {
    id: uuid(500),
    workSessionId: oldSession.id,
    authorUserId: uuid(104),
    authorName: "Ana",
    originDeviceId: null,
    body: "Also add a test",
    status: "dispatched",
    position: 2,
    createdAt: now,
    dispatchedAt: now,
    completedAt: null,
  };

  it("WorkPrompt.steeredInto: absent on older payloads, null for its own turn, an id when steered", () => {
    expect(WorkPrompt.parse(storedPrompt).steeredInto).toBeUndefined();
    expect(WorkPrompt.parse({ ...storedPrompt, steeredInto: null }).steeredInto).toBeNull();
    expect(WorkPrompt.parse({ ...storedPrompt, steeredInto: uuid(501) }).steeredInto).toBe(uuid(501));
    expect(WorkPrompt.safeParse({ ...storedPrompt, steeredInto: "p1" }).success).toBe(false);
  });

  it("WorkSession.steerable: absent on older payloads, a boolean otherwise", () => {
    expect(WorkSession.parse(oldSession).steerable).toBeUndefined();
    expect(WorkSession.parse({ ...oldSession, steerable: true }).steerable).toBe(true);
    expect(WorkSession.parse({ ...oldSession, steerable: false }).steerable).toBe(false);
    expect(WorkSession.safeParse({ ...oldSession, steerable: "yes" }).success).toBe(false);
  });
});
