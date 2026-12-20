import { createHash, randomUUID } from "node:crypto";
import {
  AgentChannelWorkSessionStartResponse,
  BOT_WORK_SESSION_SENTENCES,
  WORK_SESSION_GRAINS as G,
} from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "../../testing";
import { eventually, type FakeDevice } from "../../testing-device";
import { grantSessionActions } from "../../testing-work-session-core";
import {
  CLAUDE_CATALOG,
  CODEX_CATALOG,
  connectWithProject,
  createBotProfile,
  freshBotTurn,
  grantBotConsent,
  grantWorkHost,
  invite,
  pairDevice,
  shareDevice,
} from "../../testing-workzone";
import type { AgentControlsLayer } from "./context";
import type { WorkSessionStartInput, WorkSessionStartOptions, WorkSessionStartResult } from "./start";

/**
 * Phase 07.16-06 (D-02, D-04, D-06, PD-07, PD-23): a bot's Work Zone session is created by the ONE
 * `createWorkSession`, in its sponsor's tenant transaction, with the bot's caps intersected into the one controls
 * context (`bot_profile` refusals). The session and its first prompt are recorded as the bot's; a person's start is
 * unchanged.
 */

const ADMIN = { name: "Víctor Ruiz", email: "victor@example.test", password: "correct-horse-battery" };

const channelToken = randomUUID() + randomUUID();
let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let orgId: string;
let device: FakeDevice;
let deviceId: string;
let projectId: string;
let botId: string;

const input = (over: Partial<WorkSessionStartInput> = {}): WorkSessionStartInput => ({
  projectId,
  deviceId,
  runtime: "claude-code",
  prompt: "fix the login bug",
  ...over,
});

/** The bot's caps as `profileStatus` hands them over (07.16-07); each test overrides one input. */
const layer = (over: Partial<AgentControlsLayer> = {}): AgentControlsLayer => ({
  agentId: botId,
  maxMode: "acceptEdits",
  allowFullAccess: false,
  tainted: false,
  isolated: false,
  models: ["opus", "sonnet"],
  efforts: ["low", "medium", "high"],
  contextWindows: [],
  fastMode: "allowed",
  ...over,
});

/** Start through the app's own module, as `userId` in their tenant transaction (what the bot route does). */
function startAs(
  userId: string,
  body: WorkSessionStartInput,
  opts?: WorkSessionStartOptions,
): Promise<WorkSessionStartResult> {
  return stack.built.core.db.withTenant({ organizationId: orgId, userId }, (tx) =>
    stack.built.workSession.start(tx, { userId, organizationId: orgId, clientKind: null }, body, opts),
  );
}

const botStart = (body: WorkSessionStartInput, l: AgentControlsLayer = layer()) =>
  startAs(samId, body, { agent: { layer: l } });

/**
 * The device takes the session.start command, and the API has processed the ack before the next test (so a later
 * "writes nothing" count never sees this session's ack land).
 */
async function ackStart(sessionId: string) {
  const command = await device.command("session.start", sessionId);
  device.ack(command.id);
  await eventually(async () => {
    const r = await su.query("select status from app.device_commands where id = $1", [command.id]);
    return r.rows[0]?.status === "acked";
  });
}

async function auditOf(action: string, sessionId: string) {
  return (
    await su.query(
      "select user_id, actor_id, metadata from app.audit_events where action = $1 and session_id = $2 order by occurred_at",
      [action, sessionId],
    )
  ).rows as Array<{ user_id: string; actor_id: string; metadata: Record<string, unknown> }>;
}

async function sessionRow(id: string) {
  return (
    await su.query(
      "select created_by, started_by_agent_id, tainted_at, permission_mode, model from app.work_sessions where id = $1",
      [id],
    )
  ).rows[0] as {
    created_by: string;
    started_by_agent_id: string | null;
    tainted_at: Date | null;
    permission_mode: string;
    model: string | null;
  };
}

async function promptRows(id: string) {
  return (
    await su.query(
      "select author_user_id, author_agent_id, proposed_by_agent_id, tainted from app.work_prompts where work_session_id = $1 order by position",
      [id],
    )
  ).rows;
}

const TRACE_TABLES = [
  "work_sessions",
  "conversations",
  "conversation_members",
  "work_prompts",
  "device_commands",
  "audit_events",
  "stream_events",
  "work_session_grants",
] as const;

async function traces(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of TRACE_TABLES) {
    out[t] = (await su.query(`select count(*)::int as n from app.${t}`)).rows[0].n as number;
  }
  return out;
}

/**
 * The counts once earlier sessions' background work has landed (an acked start makes the arbiter dispatch its first
 * prompt and the device link emit events asynchronously): two equal reads 250 ms apart.
 */
async function settledTraces(): Promise<Record<string, number>> {
  let last = await traces();
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const next = await traces();
    if (JSON.stringify(next) === JSON.stringify(last)) return next;
    last = next;
  }
  throw new Error("the stack never settled");
}

/** The bot's start is refused as a settings denial on `field` with `reason`, and leaves no trace. */
async function refused(body: WorkSessionStartInput, l: AgentControlsLayer, field: string, reason: string) {
  const before = await settledTraces();
  const res = await botStart(body, l);
  expect(res, JSON.stringify(res)).toMatchObject({ ok: false, code: "settings_denied", field, reason });
  expect(await traces()).toEqual(before);
}

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: channelToken, OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await admin.request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
    orgName: "Autofy Labs",
  });
  expect(setup.status).toBe(200);
  orgId = (setup.body!.organization as { id: string }).id;
  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam", "developer"));
  const paired = await pairDevice(stack, sam, "Sam's build server");
  deviceId = paired.deviceId;
  ({ device, projectId } = await connectWithProject(
    stack,
    sam,
    paired.token,
    {
      localId: "lp_billing",
      name: "billing-api",
    },
    { host: "service", isolatedServer: true },
  ));
  // Full access and fast mode allowed for Sam everywhere (policy, the device's opt-in, he owns the device): every
  // `bot_profile` below is the bot's own cap, never a member layer.
  const put = await admin.request("PUT", "/api/v1/work-zone-policy", {
    allowFullAccess: true,
    allowFastMode: true,
  });
  expect(put.status, JSON.stringify(put.body)).toBe(200);
  device.capabilities([CLAUDE_CATALOG, CODEX_CATALOG], true, true);
  await eventually(async () => {
    const r = await su.query("select runtime_catalog, full_access_opt_in from app.devices where id = $1", [
      deviceId,
    ]);
    return (r.rows[0].runtime_catalog as unknown[]).length === 2 && r.rows[0].full_access_opt_in === true;
  });
  // Sam's personal bot, seeded directly: no OpenClaw cell is involved in creating a session.
  botId = randomUUID();
  await su.query(
    `insert into app.agents (id, organization_id, name, username, instructions, model_provider, model_id, status, scope, owner_user_id)
     values ($1, $2, 'Scout', 'scout', '', 'mock', 'mock', 'ready', 'personal', $3)`,
    [botId, orgId, samId],
  );
  // The initial selection exercises a supplied layer. Delivery also requires a live profile and owner consent.
  await createBotProfile(sam, botId, {
    deviceId,
    runtime: "claude-code",
    projectIds: [projectId],
    defaultModel: null,
    allowedModels: [],
    defaultEffort: null,
    allowedEfforts: [],
    defaultContextWindow: null,
    allowedContextWindows: [],
    fastMode: "allowed",
    defaultMode: "default",
    maxMode: "fullAccess",
    worktree: true,
    maxConcurrent: 10,
    promptsPerHour: 120,
    wakesPerSessionDay: 20,
    actOnOutsideContent: false,
  });
  await grantBotConsent(sam, deviceId, botId, { allowFullAccess: true });
  await grantSessionActions(admin, { agentId: botId }, [G.VIEW, G.PROMPT]);
  // An administrator approved outside content for this profile without taking over sponsorship.
  await su.query(
    `update app.bot_work_zone_profiles set act_on_outside_content=true,
        act_on_outside_content_by=(select user_id from app.org_members where organization_id=$1 and role='admin' limit 1),
        act_on_outside_content_at=now() where organization_id=$1 and agent_id=$2`,
    [orgId, botId],
  );
}, 180_000);

afterAll(async () => {
  await device?.close().catch(() => {});
  await su?.end();
  await stack?.stop();
});

it("an unapproved bot receives exactly not_allowed with no fallback, provisioning or queued start", async () => {
  const sponsorId = ((await admin.request("GET", "/api/v1/me")).body!.user as { id: string }).id;
  await shareDevice(sam, deviceId, sponsorId, "default");
  const created = await admin.request("POST", "/api/v1/agents", {
    name: "Grant reviewer",
    username: "reviewer",
    instructions: "Review the selected task.",
    modelProvider: "mock",
    modelId: "mock-1",
  });
  expect(created.status).toBe(200);
  const agentId = created.body!.id as string;
  await su.query("update app.agents set status='ready' where id=$1", [agentId]);
  await createBotProfile(admin, agentId, {
    deviceId,
    runtime: "claude-code",
    projectIds: [projectId],
    defaultModel: null,
    allowedModels: [],
    defaultEffort: null,
    allowedEfforts: [],
    defaultContextWindow: null,
    allowedContextWindows: [],
    fastMode: "off",
    defaultMode: "default",
    maxMode: "default",
    worktree: false,
    maxConcurrent: 2,
    promptsPerHour: 10,
    wakesPerSessionDay: 10,
    actOnOutsideContent: false,
  });
  await grantBotConsent(sam, deviceId, agentId, { allowFullAccess: false });
  // The unapproved launch below must still be refused solely for absent host consent.
  await grantSessionActions(admin, { agentId }, [G.VIEW, G.PROMPT]);
  const dm = await sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: agentId }] });
  expect(dm.status).toBe(200);
  const ask = async () => {
    const id = dm.body!.id as string;
    await finishFixtureTurns(stack, su, id);
    return freshBotTurn(su, sam, id, "Review this task");
  };
  const launch = async (eventId: string) => {
    const res = await fetch(`${stack.baseUrl}/agent-channel/v1/work-sessions/start`, {
      method: "POST",
      headers: { authorization: `Bearer ${channelToken}`, "content-type": "application/json" },
      body: JSON.stringify({ eventId, agentId, projectId, prompt: "Review this task" }),
    });
    expect(res.status).toBe(200);
    return AgentChannelWorkSessionStartResponse.parse(await res.json());
  };
  const effects = async () =>
    (
      await su.query(`select
    (select count(*) from app.work_sessions) sessions,
    (select count(*) from app.work_session_admissions) admissions,
    (select count(*) from app.bot_work_sessions) links,
    (select count(*) from app.work_zone_proposals) proposals,
    (select count(*) from app.approval_requests) approvals,
    (select count(*) from app.message_cards) cards,
    (select count(*) from app.work_prompts) prompts,
    (select count(*) from app.device_commands) commands`)
    ).rows[0];
  const eventId = await ask();
  const before = await effects();
  expect(await launch(eventId)).toEqual({
    kind: "refused",
    code: "not_allowed",
    sentence: BOT_WORK_SESSION_SENTENCES.not_allowed,
  });
  expect(await effects()).toEqual(before);
  await grantWorkHost(stack, sam, { deviceId, projectId, runtime: "claude-code", maxMode: "default" });
  const result = await launch(await ask());
  expect(result.kind).toBe("started");
  if (result.kind !== "started") throw new Error("Granted start refused");
  const id = result.workSessionId;
  await ackStart(id);
  expect(await sessionRow(id)).toMatchObject({
    created_by: sponsorId,
    started_by_agent_id: agentId,
    permission_mode: "default",
  });
  expect(await promptRows(id)).toEqual([
    { author_user_id: sponsorId, author_agent_id: agentId, proposed_by_agent_id: null, tainted: false },
  ]);
  expect(
    (await su.query("select id from app.work_sessions where started_by_agent_id=$1", [agentId])).rows,
  ).toEqual([{ id }]);
});

describe("tracer: a bot-capped session through the one createWorkSession (D-02, D-06, PD-07)", () => {
  it("the sponsor's start with the agent option records the bot as the starter and the first prompt's author", async () => {
    const operationId = randomUUID();
    const res = await botStart(input({ operationId }));
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    const id = res.session.id;
    await ackStart(id);
    // `default` is at or below the profile's acceptEdits cap, so the implicit default stays.
    expect(await sessionRow(id)).toMatchObject({
      created_by: samId,
      started_by_agent_id: botId,
      tainted_at: null,
      permission_mode: "default",
    });
    expect(await promptRows(id)).toEqual([
      { author_user_id: samId, author_agent_id: botId, proposed_by_agent_id: null, tainted: false },
    ]);
    const [created] = await auditOf("work_session.created", id);
    expect(created).toMatchObject({ user_id: samId, actor_id: samId });
    expect(created!.metadata).toMatchObject({ startedByAgentId: botId, permissionMode: "default" });
    const [queued] = await auditOf("work_prompt.queued", id);
    expect(queued!.metadata).toMatchObject({ authorUserId: samId, authorAgentId: botId, length: 17 });
    // Audit never carries the prompt.
    expect(JSON.stringify(queued!.metadata)).not.toContain("login");
    const saved = await su.query(
      `select o.user_id,o.actor_kind,o.actor_id,o.operation_id,p.client_kind,p.origin_source,p.origin_device_id
      from app.work_prompt_operations o join app.work_prompts p
      on p.id=o.prompt_id and p.organization_id=o.organization_id and p.work_session_id=o.work_session_id
      where o.organization_id=$1 and o.work_session_id=$2`,
      [orgId, id],
    );
    expect(saved.rows).toEqual([
      {
        user_id: samId,
        actor_kind: "agent",
        actor_id: botId,
        operation_id: operationId,
        client_kind: "agent",
        origin_source: "agent",
        origin_device_id: null,
      },
    ]);
    expect(await botStart(input({ operationId }))).toMatchObject({ ok: true, session: { id } });
    expect(await auditOf("work_prompt.queued", id)).toHaveLength(1);
  });

  it("an explicit Full access above the profile is refused bot_profile and writes nothing", async () => {
    await refused(input({ permissionMode: "fullAccess" }), layer(), "permissionMode", "bot_profile");
  });

  it("a mode within the member's rights but above the profile's max is refused bot_profile", async () => {
    await refused(input({ permissionMode: "auto" }), layer(), "permissionMode", "bot_profile");
  });

  it("a person's POST /work-sessions answers exactly as before (PD-23)", async () => {
    const res = await sam.request("POST", "/api/v1/work-sessions", { projectId, prompt: "Typed by Sam" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const id = res.body!.id as string;
    expect(res.body).toMatchObject({ createdBy: samId, permissionMode: "default", model: null });
    await ackStart(id);
    expect(await sessionRow(id)).toMatchObject({ started_by_agent_id: null, tainted_at: null });
    expect(await promptRows(id)).toEqual([
      { author_user_id: samId, author_agent_id: null, proposed_by_agent_id: null, tainted: false },
    ]);
    const [created] = await auditOf("work_session.created", id);
    expect(created!.metadata).toEqual({
      projectId,
      runtime: "claude-code",
      permissionMode: "default",
      worktree: false,
      visibility: "project",
      // 07.18-09: no pool support on this daemon, so the device's own login.
      poolAccountId: null,
    });
    const [queued] = await auditOf("work_prompt.queued", id);
    expect(Object.keys(queued!.metadata).sort()).toEqual([
      "authorUserId",
      "clientKind",
      "createdAt",
      "executionDeviceId",
      "executionMode",
      "length",
      "operationId",
      "originDeviceId",
      "originSource",
      "promptId",
      "requestedMode",
      "status",
      "workSessionId",
    ]);
    // Full access is still the person's to pick (the bot's cap never reaches a human path).
    const full = await sam.request("POST", "/api/v1/work-sessions", {
      projectId,
      permissionMode: "fullAccess",
    });
    expect(full.status, JSON.stringify(full.body)).toBe(200);
    expect(full.body).toMatchObject({ permissionMode: "fullAccess", fullAccess: true });
    await ackStart(full.body!.id as string);
  });
});

// ---------------------------------------------------------------- Task 3: the bypass chain, options and taint

describe("Full access for a bot needs the consent and (no outside content or an isolated server) (D-04, D-08, PD-08)", () => {
  const full = (over: Partial<AgentControlsLayer>) =>
    layer({ maxMode: "fullAccess", allowFullAccess: true, ...over });

  it("policy, opt-in and Sam's grain on, but no per-bot consent: bot_profile", async () => {
    await refused(
      input({ permissionMode: "fullAccess" }),
      full({ allowFullAccess: false }),
      "permissionMode",
      "bot_profile",
    );
  });

  it("after outside content on a host that is not an isolated server: bot_profile", async () => {
    await refused(
      input({ permissionMode: "fullAccess" }),
      full({ tainted: true, isolated: false }),
      "permissionMode",
      "bot_profile",
    );
  });

  it("after outside content on an isolated server: Full access, and the session is tainted from the start", async () => {
    const res = await botStart(
      input({ permissionMode: "fullAccess" }),
      full({ tainted: true, isolated: true }),
    );
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    await ackStart(res.session.id);
    expect(res.session).toMatchObject({ permissionMode: "fullAccess", fullAccess: true });
    const row = await sessionRow(res.session.id);
    expect(row.permission_mode).toBe("fullAccess");
    expect(row.tainted_at).not.toBeNull();
  });

  it("an implicit default above the profile's max is lowered to the highest mode under it", async () => {
    const res = await botStart(input(), layer({ maxMode: "plan" }));
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    await ackStart(res.session.id);
    expect(res.session.permissionMode).toBe("plan");
    const [created] = await auditOf("work_session.created", res.session.id);
    expect(created!.metadata).toMatchObject({ permissionMode: "plan", startedByAgentId: botId });
  });
});

describe("a bot's model and options at start are in its profile and in the device's catalog (PD-09)", () => {
  it("a model in both runs; one outside the profile is bot_profile; a listed one the device did not report is not_in_catalog", async () => {
    const res = await botStart(input({ model: "sonnet" }));
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    await ackStart(res.session.id);
    expect(res.session.model).toBe("sonnet");
    expect((await sessionRow(res.session.id)).model).toBe("sonnet");

    await refused(input({ model: "haiku" }), layer(), "model", "bot_profile");
    await refused(input({ model: "ghost" }), layer({ models: ["opus", "ghost"] }), "model", "not_in_catalog");
  });

  it("no model: the session keeps what the caller handed in (the layer never picks one)", async () => {
    const res = await botStart(input());
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    await ackStart(res.session.id);
    expect(res.session.model).toBeNull();
  });

  it("an effort outside the profile's set is bot_profile", async () => {
    await refused(input({ model: "opus", effort: "xhigh" }), layer(), "effort", "bot_profile");
    const ok = await botStart(input({ model: "opus", effort: "high" }));
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    if (ok.ok) await ackStart(ok.session.id);
  });

  it("fast mode off in the profile is bot_profile", async () => {
    await refused(
      input({ model: "opus", fastMode: true }),
      layer({ fastMode: "off" }),
      "fastMode",
      "bot_profile",
    );
  });

  it("a person's start keeps today's free model choice (PD-23)", async () => {
    for (const model of ["haiku", "a-model-the-device-never-reported"]) {
      const res = await startAs(samId, input({ model }));
      expect(res.ok, `${model}: ${JSON.stringify(res)}`).toBe(true);
      if (!res.ok) continue;
      await ackStart(res.session.id);
      expect(res.session.model).toBe(model);
      expect(await sessionRow(res.session.id)).toMatchObject({ started_by_agent_id: null, tainted_at: null });
    }
  });
});

describe("outside content at start (D-08, D-18)", () => {
  it("a tainted layer sets tainted_at and the first prompt's taint; both audits say so", async () => {
    const res = await botStart(input(), layer({ tainted: true }));
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    const id = res.session.id;
    await ackStart(id);
    expect((await sessionRow(id)).tainted_at).not.toBeNull();
    expect(await promptRows(id)).toEqual([
      { author_user_id: samId, author_agent_id: botId, proposed_by_agent_id: null, tainted: true },
    ]);
    const [created] = await auditOf("work_session.created", id);
    expect(created!.metadata).toMatchObject({ startedByAgentId: botId, tainted: true });
    const [queued] = await auditOf("work_prompt.queued", id);
    expect(queued!.metadata).toMatchObject({ authorAgentId: botId, tainted: true });
  });

  it("an untainted layer leaves tainted_at null and no taint key in the audits", async () => {
    const res = await botStart(input(), layer({ tainted: false }));
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    const id = res.session.id;
    await ackStart(id);
    expect((await sessionRow(id)).tainted_at).toBeNull();
    expect((await promptRows(id))[0]).toMatchObject({ tainted: false });
    const [created] = await auditOf("work_session.created", id);
    expect(created!.metadata).not.toHaveProperty("tainted");
    const [queued] = await auditOf("work_prompt.queued", id);
    expect(queued!.metadata).not.toHaveProperty("tainted");
  });

  it("a person's Start of a tainted proposal marks only the first prompt (firstPromptTainted)", async () => {
    const res = await startAs(samId, input(), { proposedByAgentId: botId, firstPromptTainted: true });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    if (!res.ok) return;
    const id = res.session.id;
    await ackStart(id);
    expect(await sessionRow(id)).toMatchObject({ started_by_agent_id: null, tainted_at: null });
    expect(await promptRows(id)).toEqual([
      { author_user_id: samId, author_agent_id: null, proposed_by_agent_id: botId, tainted: true },
    ]);
    const [created] = await auditOf("work_session.created", id);
    expect(created!.metadata).toMatchObject({ proposedByAgentId: botId });
    expect(created!.metadata).not.toHaveProperty("tainted");
    expect(created!.metadata).not.toHaveProperty("startedByAgentId");
    const [queued] = await auditOf("work_prompt.queued", id);
    expect(queued!.metadata).toMatchObject({ tainted: true });
    expect(queued!.metadata).not.toHaveProperty("authorAgentId");
  });
});

describe("tenant isolation (organization B)", () => {
  it("a bot start on another organization's project is project_not_found and writes nothing", async () => {
    const orgB = randomUUID();
    const userB = randomUUID();
    const devB = randomUUID();
    const projB = randomUUID();
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other', $2)", [
      orgB,
      `o-${orgB}`,
    ]);
    await su.query("insert into auth.user (id, name, email) values ($1, 'B', $2)", [
      userB,
      `${userB}@b.test`,
    ]);
    await su.query(
      `insert into app.devices (id, organization_id, owner_user_id, name, platform, token_hash, shared, status, runtime_info)
       values ($1, $2, $3, 'B mac', 'darwin', $4, true, 'online', $5)`,
      [
        devB,
        orgB,
        userB,
        createHash("sha256").update(randomUUID()).digest("hex"),
        JSON.stringify([{ id: "claude-code", installed: true, version: "2.1.287", loggedIn: true }]),
      ],
    );
    await su.query(
      "insert into app.projects (id, organization_id, device_id, local_id, name) values ($1, $2, $3, 'lb', 'secret')",
      [projB, orgB, devB],
    );
    const before = await settledTraces();
    const res = await botStart(input({ projectId: projB, deviceId: devB }));
    expect(res).toMatchObject({ ok: false, code: "project_not_found" });
    expect(await traces()).toEqual(before);
  });
});
