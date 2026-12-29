import { randomUUID } from "node:crypto";
import { AgentCard, ApprovalDetail, CHAT_CONSENT_HEADER } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  invite,
  pairDevice,
  shareDevice,
} from "../../testing-workzone";

const token = "ocw-test-cell-token-work-projects-0123456789";
let s: TestStack, db: pg.Client, ana: TestClient, admin: TestClient, device: FakeDevice;
let owner: string,
  agentId: string,
  dm: string,
  deviceId: string,
  teamUnitId: string,
  secondary: string,
  folder: string;

async function ok(res: ReturnType<TestClient["request"]>) {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body!;
}
beforeAll(async () => {
  s = await startTestStack({ env: { OCW_CELL_TOKEN: token, OCW_MODEL_PROVIDER: "mock" } });
  db = new pg.Client({ connectionString: s.db.superuserUrl });
  await db.connect();
  admin = new TestClient(s.baseUrl);
  await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Sam Admin",
      email: "sam@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  const member = await invite(s, admin, "ana@example.test", "Ana Lee", "lead");
  ana = member.client;
  owner = member.userId;
  const personal = await ok(ana.request("POST", "/api/v1/agents/personal", {}));
  agentId = (personal.agent as { id: string }).id;
  dm = String(personal.dmId);
  await db.query("update app.agents set status='ready' where id=$1", [agentId]);
  const parent = await ok(
    admin.request("POST", "/api/v1/units", { kind: "department", name: "Operations", parentId: null }),
  );
  async function team(name: string) {
    const team = await ok(
      admin.request("POST", "/api/v1/units", { kind: "team", name, parentId: parent.id }),
    );
    await ok(admin.request("POST", `/api/v1/units/${team.id}/members`, { userId: owner, role: "lead" }));
    return String(team.id);
  }
  teamUnitId = await team("Sales");
  secondary = await team("Support");
  const paired = await pairDevice(s, ana, "Ana's Mac");
  deviceId = paired.deviceId;
  ({ device, projectId: folder } = await connectWithProject(
    s,
    ana,
    paired.token,
    { localId: "lp_ledger", name: "Ledger" },
    { host: "desktop", projectCreate: { version: 1, root: true, clone: true } },
  ));
  device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
  await eventually(
    async () =>
      (await db.query("select runtime_catalog from app.devices where id=$1", [deviceId])).rows[0]
        .runtime_catalog?.length === 2,
  );
}, 180000);

afterAll(async () => {
  await device?.close();
  await db?.end();
  await s?.stop();
});
async function turn() {
  await finishFixtureTurns(s, db, dm, agentId);
  const m = await ok(
    ana.request("POST", `/api/v1/conversations/${dm}/messages`, { body: "Propose a project" }),
  );
  const eventId = await eventually(
    async () =>
      (await db.query("select event_id from app.agent_turns where message_id=$1", [m.id])).rows[0]
        ?.event_id as string | undefined,
  );
  return { agentId, eventId };
}
async function call(action: string, input: object, claim?: string) {
  const r = await fetch(s.baseUrl + "/agent-channel/v1/work-projects/" + action, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      ...(claim ? { [CHAT_CONSENT_HEADER]: claim } : {}),
    },
    body: JSON.stringify(input),
  });
  const data = (await r.json()) as Record<string, unknown>;
  expect(r.status, JSON.stringify(data)).toBe(200);
  return claim ? { ...data, consent: r.headers.get(CHAT_CONSENT_HEADER) } : data;
}
async function request(action: string, input: object) {
  const answer = await call(action, { ...(await turn()), ...input });
  expect(answer, JSON.stringify(answer)).toMatchObject({ approvalId: expect.any(String) });
  const id = String(answer.approvalId);
  const detail = ApprovalDetail.parse(await ok(ana.request("GET", "/api/v1/approvals/" + id)));
  const messageId = (await db.query("select card_message_id from app.approval_requests where id=$1", [id]))
    .rows[0].card_message_id;
  const decide = (user: TestClient) =>
    user.request("POST", `/api/v1/approvals/${id}/decision`, {
      outcome: "approved",
      actionHash: detail.actionHash,
    });
  const card = async () => AgentCard.parse(await ok(ana.request("GET", "/api/v1/cards/" + messageId)));
  return { id, card, decide };
}
it("lists only the owner's available targets, refuses foreign ids, an unapproved Git host and a stale tainted turn", async () => {
  const t = await turn();
  expect(await call("targets", t)).toMatchObject({
    teams: expect.arrayContaining([{ id: teamUnitId, name: "Sales" }]),
    devices: [expect.objectContaining({ deviceId })],
  });
  const input = { ...t, teamUnitId, deviceId, name: "Books" };
  expect(await call("create", { ...input, teamUnitId: randomUUID() })).toMatchObject({
    refused: "not_allowed",
  });
  expect(await call("create", { ...input, gitUrl: "https://example.invalid/a/b" })).toMatchObject({
    refused: "clone_host_not_allowed",
  });
  await db.query("update app.agent_turns set tainted=true where event_id=$1", [t.eventId]);
  expect(await call("create", input)).toMatchObject({ refused: "outside_content" });
});
it("binds every proposal to one owner decision, creates the folder first and starts the approved session as Ana", async () => {
  const p = await request("create", {
    name: "Atlas Invoices",
    deviceId,
    teamUnitId,
    firstPrompt: "Inspect invoices",
    extraTeamUnitIds: [secondary],
  });
  expect(await p.card()).toMatchObject({
    kind: "work_project",
    workProject: { state: "pending", name: "Atlas Invoices", team: { name: "Sales" } },
  });
  expect([403, 404]).toContain((await p.decide(admin)).status);
  expect(
    (await db.query("select * from app.work_project_creations where approval_id=$1", [p.id])).rowCount,
  ).toBe(0);
  await ok(p.decide(ana));
  expect((await p.decide(ana)).status).toBe(409);
  const creation = (await db.query("select * from app.work_project_creations where approval_id=$1", [p.id]))
    .rows[0];
  expect(creation).toMatchObject({ state: "pending", requested_by: owner });
  expect((await p.card()).workProject?.state).toBe("creating");
  device.answerProjectCreate(creation.id, { localId: "lp_invoices", name: "Invoices" }, "invoices");
  device.ack(creation.id);
  const done = await eventually(async () => {
    const c = await p.card();
    return c.workProject?.state === "created" ? c.workProject : undefined;
  });
  expect(done.firstSessionId).toBeTruthy();
  expect(
    (await db.query("select created_by from app.work_sessions where id=$1", [done.firstSessionId])).rows[0]
      .created_by,
  ).toBe(owner);
  expect(
    (
      await db.query("select team_unit_id from app.work_project_teams where project_unit_id=$1", [
        done.unitId,
      ])
    ).rows.map((x) => x.team_unit_id),
  ).toContain(secondary);
  expect(
    JSON.stringify(
      (await db.query("select metadata from app.audit_events where action='work_project.proposed_by_agent'"))
        .rows,
    ),
  ).not.toContain("Invoices");
});
it("starts the first session on a colleague's shared server, and keeps why it did not elsewhere", async () => {
  const paired = await pairDevice(s, admin, "Sam's server");
  const { device: server } = await connectWithProject(
    s,
    admin,
    paired.token,
    { localId: "lp_server", name: "Server ledger" },
    { host: "service", projectCreate: { version: 1, root: true, clone: true } },
  );
  try {
    server.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], false);
    await eventually(
      async () =>
        (await db.query("select runtime_catalog from app.devices where id=$1", [paired.deviceId])).rows[0]
          .runtime_catalog?.length === 2,
    );
    await shareDevice(admin, paired.deviceId, owner);
    const created = async (name: string, before: () => Promise<unknown>) => {
      const p = await request("create", {
        name,
        deviceId: paired.deviceId,
        teamUnitId,
        firstPrompt: "List the renewals",
      });
      await ok(p.decide(ana));
      const { id } = (
        await db.query("select id from app.work_project_creations where approval_id=$1", [p.id])
      ).rows[0];
      await before();
      server.answerProjectCreate(id, { localId: `lp_${name}`, name }, name.toLowerCase());
      server.ack(id);
      const view = await eventually(async () => {
        const c = await p.card();
        return c.workProject?.state === "created" ? c.workProject : undefined;
      });
      // The daily limit test below counts today's proposals.
      await db.query("update app.approval_requests set created_at=created_at-interval '1 day' where id=$1", [
        p.id,
      ]);
      return { id, view };
    };
    // ADR-0168: sharing the server was the owner's yes for its team projects.
    expect((await created("Contracts", async () => {})).view).toMatchObject({
      firstSessionId: expect.any(String),
      error: null,
      partial: null,
    });
    // A host that is no server keeps asking, and the card says so.
    const { id, view } = await created("Renewals", () =>
      db.query("update app.devices set host_kind='desktop' where id=$1", [paired.deviceId]),
    );
    expect(view).toMatchObject({
      firstSessionId: null,
      error: null,
      partial: { teamsNotAdded: [], sessionFailed: true, sessionError: "host_consent_required" },
    });
    // The project itself worked: its creation reports no error, and nothing was asked of the owner yet.
    expect(await ok(ana.request("GET", "/api/v1/work-projects/creations/" + id))).toMatchObject({
      state: "done",
      error: null,
    });
    expect((await ok(admin.request("GET", "/api/v1/work-admissions"))).requests).toEqual([]);
  } finally {
    await server.close();
  }
});
it("detects a changed field before apply", async () => {
  const p = await request("create", { name: "Original", deviceId, teamUnitId });
  await db.query(
    "update app.work_project_proposals set payload=jsonb_set(payload,'{name}',to_jsonb('Altered'::text)) where approval_id=$1",
    [p.id],
  );
  expect((await p.decide(ana)).status).toBe(409);
  expect(
    (await db.query("select * from app.work_project_creations where approval_id=$1", [p.id])).rowCount,
  ).toBe(0);
});
it("links an existing folder only after the owner decides the update", async () => {
  const project = await ok(
    ana.request("POST", "/api/v1/work-projects", { parentId: teamUnitId, name: "Reconcile" }),
  );
  const p = await request("update", {
    action: "link_folder",
    projectUnitId: project.id,
    folderProjectId: folder,
  });
  expect(await p.card()).toMatchObject({
    kind: "work_project_update",
    workProjectUpdate: { state: "pending", target: { name: "Ledger" } },
  });
  await ok(p.decide(ana));
  expect((await p.card()).workProjectUpdate?.state).toBe("done");
  expect(
    (await db.query("select linked_by from app.work_project_repos where project_id=$1", [folder])).rows[0]
      .linked_by,
  ).toBe(owner);
});

it("refuses a new team grant and rechecks a pending one when its creator loses management of that team", async () => {
  const project = await ok(
    ana.request("POST", "/api/v1/work-projects", { parentId: teamUnitId, name: "Invoices to review" }),
  );
  const input = { action: "assign_team", projectUnitId: project.id, teamUnitId: secondary };
  const p = await request("update", input);
  expect(await p.card()).toMatchObject({
    workProjectUpdate: { state: "pending", target: { name: "Support" } },
  });
  const change = async (role: "lead" | "member") =>
    db.query("update app.unit_memberships set role=$3 where unit_id=$1 and user_id=$2", [
      secondary,
      owner,
      role,
    ]);
  await change("member");
  try {
    await ok(p.decide(ana));
    expect((await p.card()).workProjectUpdate?.state).toBe("failed");
    expect(await call("update", { ...(await turn()), ...input })).toMatchObject({ refused: "not_allowed" });
    expect(
      (
        await db.query("select 1 from app.work_project_teams where project_unit_id=$1 and team_unit_id=$2", [
          project.id,
          secondary,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await change("lead");
  }
  const next = await request("update", input);
  await ok(next.decide(ana));
  expect((await next.card()).workProjectUpdate?.state).toBe("done");
  expect((await next.decide(ana)).status).toBe(409);
});

it("creates what Ana asked for at once, but opens a project to another team only from its card (ADR-0150)", async () => {
  const t = await turn();
  const claim = `${t.eventId};current;once`;
  const input = { ...t, deviceId, teamUnitId };
  const shared = await call("create", { ...input, name: "Shared", extraTeamUnitIds: [secondary] }, claim);
  expect(shared).toMatchObject({ approvalId: expect.any(String), consent: "card;action" });
  const plain = await call("create", { ...input, name: "Mine" }, claim);
  expect(plain.consent).toMatch(/^applied;/u);
  const project = await ok(
    ana.request("POST", "/api/v1/work-projects", { parentId: teamUnitId, name: "Closed to others" }),
  );
  const assign = { ...t, action: "assign_team", projectUnitId: project.id, teamUnitId: secondary };
  expect((await call("update", assign, claim)).consent).toBe("card;action");
  const link = { ...t, action: "link_folder", projectUnitId: project.id, folderProjectId: folder };
  expect((await call("update", link, claim)).consent ?? "refused").not.toMatch(/^applied/u);
  await db.query("update app.approval_requests set expires_at = now() where status = 'pending'");
});

it("after outside content a yes in words needs a first prompt that the card shows whole (ADR-0150)", async () => {
  const reply = async (firstPrompt: string) => {
    const p = await request("create", { name: "Yes in words", deviceId, teamUnitId, firstPrompt });
    const t = await turn();
    const r = await fetch(s.baseUrl + "/agent-channel/v1/approvals/answer", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ ...t, outcome: "approved", approvalId: p.id }),
    });
    expect(r.status).toBe(200);
    return { body: (await r.json()) as Record<string, unknown>, status: (await p.card()).approval?.status };
  };
  await db.query("update app.agent_turns set tainted = true where event_id = $1", [(await turn()).eventId]);
  const long = await reply(`${"Read the ledger. ".repeat(20)}Then delete it.`);
  expect(long).toMatchObject({ body: { ok: false }, status: "pending" });
  await db.query("update app.approval_requests set expires_at = now() where status = 'pending'");
  expect((await reply("Read the ledger.")).body).toMatchObject({ ok: true });
  await db.query("update app.agent_turns set tainted = false");
  await db.query("update app.approval_requests set expires_at = now() where status = 'pending'");
});

it("refuses the old review when a recipient changes name before the decision", async () => {
  const p = await request("create", {
    name: "April invoices",
    deviceId,
    teamUnitId,
    extraTeamUnitIds: [secondary],
  });
  await db.query("update app.org_units set name='New team' where id=$1", [secondary]);
  try {
    await ok(p.decide(ana));
    expect((await p.card()).workProject?.state).toBe("failed");
    expect(
      (await db.query("select 1 from app.work_project_creations where approval_id=$1", [p.id])).rowCount,
    ).toBe(0);
  } finally {
    await db.query("update app.org_units set name='Support' where id=$1", [secondary]);
  }
});

it("keeps the approved folder but does not share it with a renamed team between decision and device confirmation", async () => {
  const p = await request("create", {
    name: "May invoices",
    deviceId,
    teamUnitId,
    extraTeamUnitIds: [secondary],
  });
  await ok(p.decide(ana));
  const state = (await p.card()).workProject;
  expect(state?.state).toBe("creating");
  if (!state?.creationId) throw new Error("Missing creation");
  await db.query("update app.org_units set name='New team' where id=$1", [secondary]);
  try {
    device.answerProjectCreate(state.creationId, { localId: "lp_may", name: "May invoices" }, "may-invoices");
    device.ack(state.creationId);
    const done = await eventually(async () => {
      const c = await p.card();
      return c.workProject?.state === "created" ? c.workProject : undefined;
    });
    expect(done.partial).toMatchObject({ teamsNotAdded: [{ id: secondary, name: "Support" }] });
    expect(
      (
        await db.query("select 1 from app.work_project_teams where project_unit_id=$1 and team_unit_id=$2", [
          done.unitId,
          secondary,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await db.query("update app.org_units set name='Support' where id=$1", [secondary]);
  }
});

it("replays the same card once and counts only new proposals toward the owner's daily 10 creations and 20 updates", async () => {
  for (const [action, limit] of [
    ["create", 10],
    ["update", 20],
  ] as const) {
    const total = async () =>
      Number(
        (
          await db.query(
            "select count(*) from app.approval_requests where kind=$1 and requested_for_user_id=$2 and created_at>=date_trunc('day',now(),'UTC')",
            ["work_project." + action, owner],
          )
        ).rows[0].count,
      );
    const initial = await total();
    expect(initial).toBeLessThan(limit);
    let t = await turn();
    for (let i = initial; i <= limit; i++) {
      if (i > initial && (i - initial) % 5 === 0) t = await turn();
      const input =
        action === "create"
          ? { ...t, teamUnitId, deviceId, name: "Proposal " + i }
          : {
              ...t,
              action: "assign_team",
              teamUnitId: secondary,
              projectUnitId: (
                await ok(
                  ana.request("POST", "/api/v1/work-projects", { parentId: teamUnitId, name: "Target " + i }),
                )
              ).id,
            };
      const response = await call(action, input);
      if (i === limit) expect(response).toMatchObject({ refused: "daily_limit" });
      else {
        expect(response).toMatchObject({ approvalId: expect.any(String) });
        if (i === limit - 1)
          expect(await call(action, input)).toMatchObject({
            created: false,
            approvalId: response.approvalId,
          });
      }
    }
    expect(await total()).toBe(limit);
  }
}, 90000);
