import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256Hex } from "./lib/crypto";
import { finishFixtureTurns, startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { eventually, type FakeDevice } from "./testing-device";
import { connectWithProject, invite, pairDevice, startSession } from "./testing-workzone";

/**
 * 07.9-12 Task 3 (C-02, WZP-07; 07.4 #169): the phase's cross-tenant matrix, derived from the authz registry. Every
 * registered route whose URL names `/work-projects`, `/visibility` or `/audience/` has one organization-B case, run by
 * organization B's ADMIN with organization A's ids: a route with an id answers 404 (the body never names A's objects),
 * a route without one answers organization B's own (empty) result. No case changes anything of organization A: its
 * project rows, audiences and audit rows are compared before and after. The registered set must equal the covered set:
 * a new route without a case fails this test.
 */

let stack: TestStack;
let su: pg.Client;
let victor: TestClient;
let eve: TestClient;
let device: FakeDevice | null = null;

/** Organization A's objects every case names. */
const tokenB = `ocw_cell_${randomUUID()}${randomUUID()}`;
const a = {
  agentId: "",
  eventId: "",
  server: "",
  /** 07.40: a shared team account on the connector, its audience Engineering and Platform. */
  teamAccount: "",
  org: "",
  dept: "",
  team: "",
  project: "",
  repo: "",
  session: "",
  deviceId: "",
  creation: "",
};
/** Organization B's own team project (to mix B's ids with A's) and the department it sits under. */
let bProject = "";
let bDept = "";

type Res = { status: number; body: Record<string, unknown> | null };

async function ok(res: Promise<Res>) {
  const r = await res;
  if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${JSON.stringify(r.body)}`);
  // biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
  return r.body as Record<string, any>;
}

/** Organization B: Eve leaves A and becomes the admin of her own organization (the 07.5 / 07.9-04 matrix pattern). */
async function moveToOrgB(userId: string): Promise<string> {
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
    orgB,
    `o-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [userId]);
  await su.query("delete from app.org_members where user_id = $1", [userId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    userId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [orgB, userId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, userId]);
  return orgB;
}

beforeAll(async () => {
  stack = await startTestStack({
    env: { OCW_MODEL_PROVIDER: "mock", OCW_CELL_TOKEN: `ocw_cell_${randomUUID()}${randomUUID()}` },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  victor = new TestClient(stack.baseUrl);
  const setup = await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  a.org = setup.organization.id;
  const { client: eveClient, userId: eveId } = await invite(
    stack,
    victor,
    "eve@example.test",
    "Eve",
    "developer",
  );
  eve = eveClient;
  const orgB = await moveToOrgB(eveId);
  await su.query(
    "insert into app.agent_credentials (organization_id,kind,token_hash) values ($1,'channel_plugin',$2)",
    [orgB, sha256Hex(tokenB)],
  );
  const personal = await ok(victor.request("POST", "/api/v1/agents/personal", {}));
  a.agentId = personal.agent.id;
  await su.query("update app.agents set status='ready' where id=$1", [a.agentId]);
  await finishFixtureTurns(stack, su, personal.dmId, a.agentId);
  const message = await ok(
    victor.request("POST", `/api/v1/conversations/${personal.dmId}/messages`, { body: "Propose a project" }),
  );
  a.eventId = await eventually(
    async () =>
      (
        await su.query<{ event_id: string }>(
          "select event_id from app.agent_turns where message_id=$1 and agent_id=$2 and organization_id=$3",
          [message.id, a.agentId, a.org],
        )
      ).rows[0]?.event_id,
  );
  const connector = await ok(
    victor.request("POST", "/api/v1/mcp-servers", {
      name: "Visibility test",
      url: "https://mcp.example.com/mcp",
      transport: "streamable-http",
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
    }),
  );
  a.server = connector.id;
  expect(await ok(victor.request("GET", impactPath()))).toEqual({ losing: 0 });

  // Organization A: Engineering › Platform (team) and Atlas (team project, Platform assigned, a linked repo, a session
  // with a `teams` audience).
  a.dept = (
    await ok(
      victor.request("POST", "/api/v1/units", { kind: "department", name: "Engineering", parentId: null }),
    )
  ).id;
  a.team = (
    await ok(victor.request("POST", "/api/v1/units", { kind: "team", name: "Platform", parentId: a.dept }))
  ).id;
  a.project = (
    await ok(victor.request("POST", "/api/v1/work-projects", { name: "Atlas", parentId: a.dept }))
  ).id;
  await ok(victor.request("POST", `/api/v1/work-projects/${a.project}/teams`, { unitId: a.team }));
  // 07.40 (ADR-0115 §1): a shared team account on A's connector whose audience names Engineering and Platform; its
  // audience route matches `/audience/` and gets its organization-B case below.
  a.teamAccount = (
    await su.query(
      `insert into app.connector_accounts (organization_id, server_id, custody, method, audience_kind, label, label_key, aad_form, status)
         values ($1, $2, 'org', 'secret', 'units', 'Platform desk', 'platform desk', 4, 'connected') returning id`,
      [a.org, a.server],
    )
  ).rows[0].id as string;
  for (const unit of [a.dept, a.team]) {
    await su.query(
      `insert into app.connector_account_audiences (organization_id, account_id, kind, target_id, created_by)
         select $1, $2, 'unit', $3, user_id from app.org_members where organization_id = $1 and role = 'admin' limit 1`,
      [a.org, a.teamAccount, unit],
    );
  }
  const paired = await pairDevice(stack, victor, "Victor's Mac");
  a.deviceId = paired.deviceId;
  const connected = await connectWithProject(stack, victor, paired.token, {
    localId: "atlas",
    name: "atlas-repo",
  });
  device = connected.device;
  a.repo = connected.projectId;
  await ok(victor.request("POST", `/api/v1/work-projects/${a.project}/repos`, { projectId: a.repo }));
  a.session = await startSession(victor, connected.device, a.repo);
  await ok(
    victor.request("PUT", `/api/v1/work-sessions/${a.session}/visibility`, {
      kind: "teams",
      teamIds: [a.team],
    }),
  );

  // 07.22-07: a pending project creation of organization A (Víctor's, on his Mac).
  a.creation = (
    await su.query(
      `insert into app.work_project_creations (organization_id, requested_by, parent_unit_id, device_id, name, slug, source, expires_at)
         select $1, user_id, $2, $3, 'Atlas copy', 'atlas-copy', 'empty', now() + interval '1 hour'
           from app.org_members where organization_id = $1 and role = 'admin' limit 1 returning id`,
      [a.org, a.dept, a.deviceId],
    )
  ).rows[0].id as string;

  // Organization B's own team project.
  bDept = (
    await ok(eve.request("POST", "/api/v1/units", { kind: "department", name: "B dept", parentId: null }))
  ).id;
  bProject = (await ok(eve.request("POST", "/api/v1/work-projects", { name: "B project", parentId: bDept })))
    .id;
}, 240_000);

afterAll(async () => {
  await device?.close();
  await su?.end();
  await stack?.stop();
});

/** Everything of organization A a case could touch: project rows, audiences, units and audit rows. */
async function snapshotOfA(): Promise<string> {
  const rows = async (sql: string) => (await su.query(sql, [a.org])).rows;
  return JSON.stringify({
    units: await rows(
      "select id, kind, name, parent_id from app.org_units where organization_id = $1 order by id",
    ),
    memberships: await rows(
      "select unit_id, user_id, role from app.unit_memberships where organization_id = $1 order by unit_id, user_id",
    ),
    settings: await rows(
      "select unit_id, default_visibility, archived_at, archived_by from app.work_project_settings where organization_id = $1",
    ),
    teams: await rows(
      "select project_unit_id, team_unit_id from app.work_project_teams where organization_id = $1 order by team_unit_id",
    ),
    repos: await rows("select project_id, unit_id from app.work_project_repos where organization_id = $1"),
    sessions: await rows(
      "select id, visibility, title, status from app.work_sessions where organization_id = $1 order by id",
    ),
    grants: await rows(
      "select subject_kind, subject_id, revoked_at from app.work_session_grants where organization_id = $1 order by subject_id",
    ),
    accountAudiences: await rows(
      "select account_id, kind, target_id from app.connector_account_audiences where organization_id = $1 order by target_id",
    ),
    audit: await rows("select count(*)::int as n from app.audit_events where organization_id = $1"),
  });
}

/** The words of organization A that must never appear in an answer to organization B. */
const SECRETS = () => [
  "Atlas",
  "Platform",
  "Engineering",
  "atlas-repo",
  "Victor's Mac",
  a.project,
  a.team,
  a.session,
  a.agentId,
  a.eventId,
  a.server,
  a.teamAccount,
  "Platform desk",
];

function expectNoLeak(key: string, r: Res): void {
  const text = JSON.stringify(r.body ?? {});
  for (const s of SECRETS()) expect(text, `${key} leaks ${s}`).not.toContain(s);
}

type Case = (key: string) => Promise<void>;

const notFound =
  (method: string, path: () => string, body?: () => unknown): Case =>
  async (key) => {
    const r = await eve.request(method, path(), body?.());
    expect(r.status, `${key}: ${JSON.stringify(r.body)}`).toBe(404);
    expectNoLeak(key, r);
  };

const impactPath = () =>
  `/api/v1/mcp-servers/${a.server}/audience/impact?audience=${encodeURIComponent(JSON.stringify({ kind: "everyone" }))}`;

// The other cell has its own valid credential and the exact coordinates of a live owner turn.
const foreignTurn =
  (fields: () => object): Case =>
  async (key) => {
    const path = key.slice("POST ".length);
    const response = await fetch(stack.baseUrl + path, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      body: JSON.stringify({ eventId: a.eventId, agentId: a.agentId, ...fields() }),
    });
    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status, key).toBe(404);
    expect(body).toMatchObject({ error: { code: "unknown_turn" } });
    expectNoLeak(key, { status: response.status, body });
  };

const CASES: Record<string, Case> = {
  "GET /api/v1/mcp-servers/:id/audience/impact": notFound("GET", impactPath),
  // 07.40: B's admin cannot narrow A's shared account, by A's unit or by B's own.
  "DELETE /api/v1/connector-accounts/:accountId/audience/:kind/:targetId": async (key) => {
    await notFound(
      "DELETE",
      () => `/api/v1/connector-accounts/${a.teamAccount}/audience/unit/${a.team}`,
    )(key);
    await notFound("DELETE", () => `/api/v1/connector-accounts/${a.teamAccount}/audience/unit/${bDept}`)(key);
  },
  "POST /agent-channel/v1/work-projects/targets": foreignTurn(() => ({})),
  "POST /agent-channel/v1/work-projects/create": foreignTurn(() => ({
    name: "Atlas copy",
    deviceId: a.deviceId,
    teamUnitId: a.team,
  })),
  "POST /agent-channel/v1/work-projects/update": foreignTurn(() => ({
    action: "assign_team",
    projectUnitId: a.project,
    teamUnitId: a.team,
  })),
  // ---- team projects (07.9-04)
  "GET /api/v1/work-projects": async (key) => {
    const r = await eve.request("GET", "/api/v1/work-projects");
    expect(r.status, key).toBe(200);
    expectNoLeak(key, r);
    const body = r.body as { teamProjects: Array<{ id: string }>; personalRepos: unknown[] };
    expect(body.teamProjects.map((p) => p.id)).toEqual([bProject]);
    expect(body.personalRepos).toEqual([]);
  },
  "GET /api/v1/work-projects/parents": async (key) => {
    const r = await eve.request("GET", "/api/v1/work-projects/parents");
    expect(r.status, key).toBe(200);
    expectNoLeak(key, r);
    expect((r.body as { parents: Array<{ name: string }> }).parents.map((p) => p.name)).toEqual(["B dept"]);
  },
  "POST /api/v1/work-projects": notFound(
    "POST",
    () => "/api/v1/work-projects",
    () => ({ name: "Intruder", parentId: a.dept }),
  ),
  "GET /api/v1/work-projects/:unitId": notFound("GET", () => `/api/v1/work-projects/${a.project}`),
  // ---- project creation (07.22-07): A's unit and A's device are not found in B; A's creation is not B's to read.
  "POST /api/v1/work-projects/creations": async (key) => {
    const create = (parentId: string) =>
      eve.request("POST", "/api/v1/work-projects/creations", {
        name: "Intruder",
        parentId,
        deviceId: a.deviceId,
        source: { kind: "empty" },
      });
    // 07.22-12: unknown and foreign ids answer the same 404 as POST /work-projects.
    const inA = await create(a.dept);
    expect(inA.status, key).toBe(404);
    expect((inA.body as { error: { code: string } }).error.code).toBe("unit_not_found");
    expectNoLeak(key, inA);
    const onA = await create(bDept);
    expect(onA.status, key).toBe(404);
    expect((onA.body as { error: { code: string } }).error.code).toBe("device_not_found");
    expectNoLeak(key, onA);
  },
  "GET /api/v1/work-projects/creations/:id": notFound(
    "GET",
    () => `/api/v1/work-projects/creations/${a.creation}`,
  ),
  "GET /api/v1/work-projects/creation-targets": async (key) => {
    // Even while A's Mac is a capable server shared with everyone, it is never a target in B.
    await su.query(
      "update app.devices set host_kind = 'service', shared = true, project_create_version = 1, project_root_configured = true where id = $1",
      [a.deviceId],
    );
    try {
      const r = await eve.request("GET", "/api/v1/work-projects/creation-targets");
      expect(r.status, key).toBe(200);
      expectNoLeak(key, r);
      expect((r.body as { devices: unknown[] }).devices).toEqual([]);
    } finally {
      await su.query(
        "update app.devices set host_kind = null, shared = false, project_create_version = null, project_root_configured = false where id = $1",
        [a.deviceId],
      );
    }
  },
  "PATCH /api/v1/work-projects/:unitId": notFound(
    "PATCH",
    () => `/api/v1/work-projects/${a.project}`,
    () => ({ defaultVisibility: "owner" }),
  ),
  "GET /api/v1/work-projects/:unitId/assignable-teams": notFound(
    "GET",
    () => `/api/v1/work-projects/${a.project}/assignable-teams`,
  ),
  "POST /api/v1/work-projects/:unitId/teams": async (key) => {
    await notFound(
      "POST",
      () => `/api/v1/work-projects/${a.project}/teams`,
      () => ({ unitId: a.team }),
    )(key);
    // B's own project with A's team: the team is not found in B.
    await notFound(
      "POST",
      () => `/api/v1/work-projects/${bProject}/teams`,
      () => ({ unitId: a.team }),
    )(key);
  },
  "DELETE /api/v1/work-projects/:unitId/teams/:teamId": async (key) => {
    await notFound("DELETE", () => `/api/v1/work-projects/${a.project}/teams/${a.team}`)(key);
    await notFound("DELETE", () => `/api/v1/work-projects/${bProject}/teams/${a.team}`)(key);
  },
  "GET /api/v1/work-projects/:unitId/linkable-repos": notFound(
    "GET",
    () => `/api/v1/work-projects/${a.project}/linkable-repos`,
  ),
  "POST /api/v1/work-projects/:unitId/repos": async (key) => {
    await notFound(
      "POST",
      () => `/api/v1/work-projects/${a.project}/repos`,
      () => ({ projectId: a.repo }),
    )(key);
    // B's own project with A's repository: the repository is not found in B.
    await notFound(
      "POST",
      () => `/api/v1/work-projects/${bProject}/repos`,
      () => ({ projectId: a.repo }),
    )(key);
  },
  "GET /api/v1/work-projects/:unitId/repos/:projectId/impact": async (key) => {
    await notFound("GET", () => `/api/v1/work-projects/${a.project}/repos/${a.repo}/impact`)(key);
    await notFound("GET", () => `/api/v1/work-projects/${bProject}/repos/${a.repo}/impact`)(key);
  },
  "DELETE /api/v1/work-projects/:unitId/repos/:projectId": async (key) => {
    await notFound("DELETE", () => `/api/v1/work-projects/${a.project}/repos/${a.repo}`)(key);
    await notFound("DELETE", () => `/api/v1/work-projects/${bProject}/repos/${a.repo}`)(key);
  },
  // ---- archive (07.22, D-17)
  // ADR-0132
  "DELETE /api/v1/work-projects/:unitId": notFound("DELETE", () => `/api/v1/work-projects/${a.project}`),
  "POST /api/v1/work-projects/:unitId/archive": notFound(
    "POST",
    () => `/api/v1/work-projects/${a.project}/archive`,
  ),
  "POST /api/v1/work-projects/:unitId/restore": notFound(
    "POST",
    () => `/api/v1/work-projects/${a.project}/restore`,
  ),
  // ---- session audiences (07.9-06)
  "GET /api/v1/work-sessions/:id/visibility": notFound(
    "GET",
    () => `/api/v1/work-sessions/${a.session}/visibility`,
  ),
  "PUT /api/v1/work-sessions/:id/visibility": async (key) => {
    for (const body of [{ kind: "owner" }, { kind: "project" }, { kind: "teams", teamIds: [a.team] }]) {
      await notFound(
        "PUT",
        () => `/api/v1/work-sessions/${a.session}/visibility`,
        () => body,
      )(key);
    }
  },
  "GET /api/v1/work-sessions/:id/visibility/people": notFound(
    "GET",
    () => `/api/v1/work-sessions/${a.session}/visibility/people`,
  ),
  "GET /api/v1/projects/:projectId/audience/people": notFound(
    "GET",
    () => `/api/v1/projects/${a.repo}/audience/people`,
  ),
  "GET /api/v1/projects/:projectId/audience/preview": async (key) => {
    await notFound("GET", () => `/api/v1/projects/${a.repo}/audience/preview?kind=project`)(key);
    await notFound(
      "GET",
      () => `/api/v1/projects/${a.repo}/audience/preview?kind=teams&teamIds=${a.team}`,
    )(key);
  },
};

const PHASE_ROUTE = /\/work-projects|\/visibility|\/audience\//u;

describe("the phase's cross-tenant matrix, derived from the authz registry (C-02, WZP-07)", () => {
  it("every registered project, audience and visibility route has an organization-B case; none reaches organization A", async () => {
    const routes = stack.built.authz.routes;
    const registered = [...routes.keys()].filter((k) => !k.startsWith("HEAD ") && PHASE_ROUTE.test(k)).sort();
    expect(registered).toEqual(Object.keys(CASES).sort());

    const before = await snapshotOfA();
    for (const [key, run] of Object.entries(CASES)) {
      expect(routes.get(key), key).toBe(key.startsWith("POST /agent-channel/") ? "cell" : "user");
      await run(key);
    }
    expect(await snapshotOfA()).toEqual(before);
  });

  it("07.10: the index's parent, top, membership and the parents' topId never carry the other organization's units, both directions", async () => {
    type Index = {
      teamProjects: Array<{
        id: string;
        parent: { id: string; name: string };
        top: { id: string; name: string; viewerIsMember: boolean };
        membership: string;
      }>;
    };
    type Parents = { parents: Array<{ id: string; topId: string }> };
    const aUnits = [a.dept, a.team, a.project, "Engineering", "Platform", "Atlas"];
    const bUnits = [bDept, bProject, "B dept", "B project"];
    const scan = (text: string, forbidden: string[], who: string) => {
      for (const s of forbidden) expect(text, `${who} names ${s}`).not.toContain(s);
    };

    // Organization B's admin: B's project sits under B's own department; nothing of A, in either response.
    const bIndex = (await ok(eve.request("GET", "/api/v1/work-projects"))) as Index;
    expect(bIndex.teamProjects).toEqual([
      expect.objectContaining({
        id: bProject,
        parent: { id: bDept, name: "B dept", kind: "department" },
        top: { id: bDept, name: "B dept", kind: "department", viewerIsMember: true },
        membership: "lead",
      }),
    ]);
    const bParents = (await ok(eve.request("GET", "/api/v1/work-projects/parents"))) as Parents;
    expect(bParents.parents.map((p) => [p.id, p.topId])).toEqual([[bDept, bDept]]);
    scan(JSON.stringify(bIndex), aUnits, "B's index");
    scan(JSON.stringify(bParents), aUnits, "B's parents");

    // Organization A's admin: A's project under A's department; nothing of B.
    const aIndex = (await ok(victor.request("GET", "/api/v1/work-projects"))) as Index;
    expect(aIndex.teamProjects.map((p) => [p.id, p.parent.id, p.top.id, p.membership])).toEqual([
      [a.project, a.dept, a.dept, "lead"],
    ]);
    const aParents = (await ok(victor.request("GET", "/api/v1/work-projects/parents"))) as Parents;
    for (const p of aParents.parents) expect(p.topId).toBe(a.dept);
    scan(JSON.stringify(aIndex), bUnits, "A's index");
    scan(JSON.stringify(aParents), bUnits, "A's parents");
  });

  it("organization A still reads its own objects through the same routes (the cases above prove isolation, not breakage)", async () => {
    const detail = await ok(victor.request("GET", `/api/v1/work-projects/${a.project}`));
    expect(detail.teams.map((t: { id: string }) => t.id)).toEqual([a.team]);
    const view = await ok(victor.request("GET", `/api/v1/work-sessions/${a.session}/visibility`));
    expect(view.kind).toBe("teams");
  });
});
