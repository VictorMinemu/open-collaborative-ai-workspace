import { randomUUID } from "node:crypto";
import {
  AgentChannelWorkSessionPromptResponse,
  AgentChannelWorkSessionStartResponse,
  ApprovalDetail,
  WORK_SESSION_GRAINS as G,
  WorkspaceMcpGrant,
} from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  auditRows,
  authorize,
  type ConnectorsStack,
  callback,
  connectionRow,
  fakeStats,
  type Json,
  join,
  ok,
  registerConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { eventually } from "../../testing-device";
import {
  type BridgeHost,
  type BridgePrompt,
  bridgeHost,
  bridgeToolName,
  callBridgeTool,
  catalogToolName,
  completeBridgePrompt,
  connectBridgeAccount,
  grantOf,
} from "../../testing-work-connectors";
import { grantSessionActions } from "../../testing-work-session-core";
import { fixtureMcp } from "../../testing-workspace-mcp";
import {
  createBotProfile,
  createTeamProject,
  freshBotTurn,
  grantBotConsent,
  invite,
  workPromptIntent,
} from "../../testing-workzone";

/**
 * Phase 07.42-12 (ADR-0117 §2; D-05, R-03): a session a bot started. Its prompts are its sponsor's, with the sponsor's
 * accounts, and only those that also cover the person who asked the bot for THAT prompt. Nothing is written below the
 * API: people ask Atlas in a channel, and Atlas starts and prompts the session through the Agent Channel.
 *
 * Cast: Víctor, an administrator, sponsors Atlas. Dana is in the team Support, Eli is not. Carla owns the device.
 * `CRM` has an account of Víctor's own, one shared with Support, one of Carla's and one fixed to Atlas.
 */
const CELL_TOKEN = "ocw-test-cell-token-work-connectors-0123456789";
const PRIVATE = "Private canary";
const SHARED = "Support desk";

let s: ConnectorsStack;
let host: BridgeHost;
let victor: TestClient;
let dana: TestClient;
let danaId: string;
let carla: TestClient;
let carlaId: string;
let eli: TestClient;
let eliId: string;
let atlasId: string;
let channelId: string;
let supportId: string;
let crm: Json;
/** Only Víctor's own account is here. */
let vault: Json;
/** Only Atlas's fixed account is here. */
let desk: Json;
const subjects: Record<"sponsor" | "support" | "carla" | "bot", string> = {
  sponsor: "",
  support: "",
  carla: "",
  bot: "",
};

const subjectOf = (row: Json | undefined) => {
  const subject = String(row?.account_label).split("@")[0] as string;
  expect(subject).toMatch(/^sub_/);
  return subject;
};
const rowOf = async (query: string, args: unknown[]) => (await s.su.query(query, args)).rows[0] as Json;
const signIn = async (path: string, body?: Json) => {
  const start = await ok(victor.request("POST", path, body));
  expect((await callback(s, await authorize(s, start.authorizeUrl), victor)).status).toBe(302);
};
const cell = async (path: string, body: Json): Promise<Json> => {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = (await res.json()) as Json;
  expect(res.status, JSON.stringify(answer)).toBe(200);
  return answer;
};

beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN } });
  victor = s.victor;
  [dana, danaId] = await join(s, "dana@example.test", "Dana Soler");
  [eli, eliId] = await join(s, "eli@example.test", "Eli Mora");
  ({ client: carla, userId: carlaId } = await invite(
    s.stack,
    victor,
    "carla@example.test",
    "Carla Vidal",
    "developer",
  ));
  ({ unitId: supportId } = await createTeamProject(s.stack, victor, {
    name: "Support",
    members: [{ userId: s.victorId, role: "lead" }, { userId: danaId }],
  }));

  crm = await registerConnector(s, { name: "CRM" });
  vault = await registerConnector(s, { name: "Vault" });
  desk = await registerConnector(s, { name: "Desk" });
  const bot = await ok(
    victor.request("POST", "/api/v1/agents", {
      name: "Atlas",
      username: "atlas",
      instructions: "You are Atlas.",
      modelProvider: "mock",
      modelId: "mock-1",
    }),
  );
  atlasId = bot.id;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [atlasId]);

  await signIn(`/api/v1/connectors/${crm.id}/accounts`, { label: PRIVATE });
  await signIn(`/api/v1/connectors/${crm.id}/accounts`, {
    label: SHARED,
    audience: { kind: "units", unitIds: [supportId] },
  });
  await signIn(`/api/v1/connectors/${vault.id}/accounts`, { label: PRIVATE });
  await signIn(`/api/v1/agents/${atlasId}/connectors/${crm.id}/connect`);
  await signIn(`/api/v1/agents/${atlasId}/connectors/${desk.id}/connect`);
  await connectBridgeAccount(s, carla, crm.id);
  const labelled = "select * from app.connector_accounts where server_id = $1 and label = $2";
  subjects.sponsor = subjectOf(await rowOf(labelled, [crm.id, PRIVATE]));
  subjects.support = subjectOf(await rowOf(labelled, [crm.id, SHARED]));
  subjects.carla = subjectOf(await connectionRow(s, carlaId, crm.id));
  subjects.bot = subjectOf(
    await rowOf("select * from app.connector_accounts where server_id = $1 and custody = 'bot'", [crm.id]),
  );
  expect(new Set(Object.values(subjects)).size).toBe(4);
  await eventually(
    async () =>
      (
        await s.su.query("select 1 from app.mcp_servers where id = any($1) and status = 'ready'", [
          [crm.id, vault.id, desk.id],
        ])
      ).rows.length === 3,
  );
  await ok(
    victor.request("PATCH", `/api/v1/agents/${atlasId}/capabilities`, {
      tools: [
        ...[crm, vault, desk].map((server) => ({ server, name: "whoami" })),
        { server: crm, name: "create_record" },
      ].map(({ server, name }) => ({
        sourceKind: "mcp",
        sourceId: server.id,
        tool: catalogToolName(server, name),
      })),
    }),
  );

  channelId = (await ok(victor.request("POST", "/api/v1/channels", { name: "ops", visibility: "public" })))
    .id;
  for (const member of [
    { kind: "agent", id: atlasId },
    { kind: "user", id: danaId },
    { kind: "user", id: eliId },
  ])
    await ok(victor.request("POST", `/api/v1/channels/${channelId}/members`, member));

  host = await bridgeHost(s, carla, [s.victorId, danaId, eliId], { workspaceMcp: fixtureMcp });
  await s.su.query(
    `update app.devices set runtime_info = (select jsonb_agg(r || '{"steer":1}') from jsonb_array_elements(runtime_info) r)
      where id = $1`,
    [host.deviceId],
  );
  await createBotProfile(victor, atlasId, {
    deviceId: host.deviceId,
    runtime: "claude-code",
    projectIds: [host.projectId],
    defaultModel: "opus",
    allowedModels: ["opus"],
    defaultEffort: null,
    allowedEfforts: [],
    defaultContextWindow: null,
    allowedContextWindows: [],
    fastMode: "off",
    defaultMode: "default",
    maxMode: "default",
    worktree: true,
    maxConcurrent: 10,
    promptsPerHour: 120,
    wakesPerSessionDay: 20,
    actOnOutsideContent: false,
  });
  await grantBotConsent(carla, host.deviceId, atlasId, { allowFullAccess: false });
  await grantSessionActions(victor, { agentId: atlasId }, [G.VIEW, G.PROMPT, G.QUEUE]);
  await grantSessionActions(victor, s.victorId, [G.QUEUE, G.STEER]);
}, 180_000);
afterAll(async () => {
  await host?.device.close();
  await s?.stop();
});

const ask = (who: TestClient) =>
  freshBotTurn(s.su, who, channelId, `@atlas look at the CRM ${randomUUID().slice(0, 6)}`);
const calls = async () => (await fakeStats(s)).mcpCalls;
const namesOf = (prompt: BridgePrompt) =>
  prompt.payload.connectors ? grantOf(prompt).grant.tools.map((t) => t.name) : [];

/** The next prompt of the session, as the device got it and began to run it. */
async function running(sessionId: string): Promise<BridgePrompt> {
  const command = await host.device.command("prompt", sessionId);
  host.device.ack(command.id);
  const promptId = command.payload.promptId as string;
  host.device.event(sessionId, { type: "prompt.started", promptId });
  await eventually(
    async () =>
      (await rowOf("select status from app.work_prompts where id = $1", [promptId])).status === "running",
  );
  return { sessionId, promptId, payload: command.payload };
}

/** `who` asks Atlas, and Atlas starts a session with its first prompt running. */
async function started(who: TestClient) {
  const eventId = await ask(who);
  const answer = AgentChannelWorkSessionStartResponse.parse(
    await cell("/work-sessions/start", {
      eventId,
      agentId: atlasId,
      projectId: host.projectId,
      prompt: "Who am I in the CRM?",
    }),
  );
  if (answer.kind !== "started") throw Error(`not started: ${JSON.stringify(answer)}`);
  const id = answer.workSessionId;
  const start = await host.device.command("session.start", id);
  host.device.ack(start.id);
  host.device.event(id, {
    type: "session.started",
    runtime: "claude-code",
    runtimeSessionId: `rt-${id}`,
    model: "opus",
    permissionMode: "default",
  });
  host.device.event(id, { type: "session.state", status: "idle" });
  return { eventId, start: start.payload as Json, prompt: await running(id) };
}

/** `who` asks Atlas, and Atlas sends the next prompt of a session it started before. */
async function continued(who: TestClient, workSessionId: string) {
  const eventId = await ask(who);
  const answer = AgentChannelWorkSessionPromptResponse.parse(
    await cell("/work-sessions/prompt", {
      eventId,
      agentId: atlasId,
      workSessionId,
      prompt: "And now?",
    }),
  );
  expect(answer.kind, JSON.stringify(answer)).toBe("queued");
  return { eventId, prompt: await running(workSessionId) };
}

/** Whom the workspace's own `ocw` tools act for in this prompt. */
async function workspaceUser(prompt: BridgePrompt): Promise<string | null> {
  const { core, workSession } = s.stack.built;
  const grant = WorkspaceMcpGrant.parse(prompt.payload.workspaceMcp);
  const ref = { deviceId: host.deviceId, organizationId: s.orgA, ownerUserId: carlaId };
  const lease = { sessionId: prompt.sessionId, promptId: prompt.promptId, generation: grant.generation };
  const principal = await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
    workSession.resolveMcpPrincipal(tx, ref, lease),
  );
  return principal?.userId ?? null;
}

/** Who the service says is calling. */
async function whoami(prompt: BridgePrompt, args: Json = {}) {
  const response = await callBridgeTool(host.device, grantOf(prompt).lease, bridgeToolName(crm), args);
  expect(response).toMatchObject({ status: "ok", isError: false });
  return (JSON.parse((response as { content: string }).content) as { subject: string }).subject;
}
/** `name` answers `expected`, and the service hears nothing. */
async function silent(prompt: BridgePrompt, name: string, expected: Json, args: Json = {}) {
  const before = await calls();
  expect(await callBridgeTool(host.device, grantOf(prompt).lease, name, args)).toMatchObject(expected);
  expect(await calls()).toBe(before);
}
const stop = (who: TestClient, eventId: string) =>
  ok(who.request("POST", `/api/v1/agent-turns/${eventId}/stop`));
const complete = (prompt: BridgePrompt) => completeBridgePrompt(s, host, grantOf(prompt).lease);

describe("a prompt the bot writes for Dana", () => {
  it("uses the sponsor's shared account, never his own, and the audit names the bot and Dana", async () => {
    const { start, prompt } = await started(dana);
    // The start shows what the prompt will have.
    for (const tools of [namesOf({ ...prompt, payload: start }), namesOf(prompt)]) {
      expect(tools).toContain(bridgeToolName(crm));
      expect(tools).not.toContain(bridgeToolName(vault));
    }
    // One account is left, so there is no choice, and no label of the others is told.
    expect(JSON.stringify([start.connectors, prompt.payload.connectors])).not.toMatch(
      /ocw_account|canary|desk"/i,
    );
    expect(await whoami(prompt)).toBe(subjects.support);
    await silent(
      prompt,
      bridgeToolName(crm),
      { status: "refused", code: "account_not_found" },
      { ocw_account: PRIVATE },
    );
    await silent(prompt, bridgeToolName(vault), { status: "invalid" });

    const account = await rowOf("select id from app.connector_accounts where server_id = $1 and label = $2", [
      crm.id,
      SHARED,
    ]);
    const [audit] = (await auditRows(s, s.orgA, ["work_session.connector_call"])).filter(
      (r) => r.metadata.promptId === prompt.promptId && r.metadata.outcome === "ok",
    );
    expect(audit).toMatchObject({
      user_id: s.victorId,
      metadata: { surface: "work_zone", accountId: account.id, requesterUserId: danaId },
    });
    const { agent_id } = await rowOf(
      "select agent_id from app.audit_events where action = 'work_session.connector_call' and metadata->>'promptId' = $1",
      [prompt.promptId],
    );
    expect(agent_id).toBe(atlasId);
  });

  it("loses the account when it stops covering her, in the middle of the turn too", async () => {
    const { prompt } = await started(dana);
    expect(await whoami(prompt)).toBe(subjects.support);
    await ok(victor.request("DELETE", `/api/v1/units/${supportId}/members/${danaId}`));
    try {
      await silent(prompt, bridgeToolName(crm), { status: "refused", code: "account_not_found" });
    } finally {
      await ok(
        victor.request("POST", `/api/v1/units/${supportId}/members`, { userId: danaId, role: "member" }),
      );
    }
    expect(await whoami(prompt)).toBe(subjects.support);
  });

  it("never uses the bot's own account, nor offers a service only the bot is connected to", async () => {
    for (const who of [dana, victor]) {
      const { prompt } = await started(who);
      expect(namesOf(prompt)).toContain(bridgeToolName(crm));
      expect(namesOf(prompt)).not.toContain(bridgeToolName(desk));
      await silent(prompt, bridgeToolName(desk), { status: "invalid" });
      expect([subjects.bot, subjects.carla]).not.toContain(await whoami(prompt));
    }
  });
});

describe("an approval in a prompt the bot writes for Dana", () => {
  const approvalOf = (promptId: string) =>
    rowOf(
      `select a.* from app.approval_requests a join app.work_connector_calls c on c.id = a.resource_id
        where a.kind = 'work_connector.call' and c.prompt_id = $1`,
      [promptId],
    );
  const outcome = async (promptId: string) =>
    rowOf(
      "select state, refusal_code, arguments_canonical from app.work_connector_calls where prompt_id = $1",
      [promptId],
    );
  const decide = (who: TestClient, approval: Json, answer: "approved" | "denied") =>
    who.request("POST", `/api/v1/approvals/${approval.id}/decision`, {
      outcome: answer,
      actionHash: approval.action_hash,
    });
  /** The bot may have only so many open sessions, and the tests after these need them. */
  async function end(prompt: BridgePrompt) {
    await complete(prompt);
    await s.su.query("update app.work_sessions set status = 'completed' where id = $1", [prompt.sessionId]);
  }
  /** The bot's turn writes to the CRM, which waits for a person. */
  async function waiting() {
    const { prompt } = await started(dana);
    expect(namesOf(prompt)).toContain(bridgeToolName(crm, "create_record"));
    const response = callBridgeTool(
      host.device,
      grantOf(prompt).lease,
      bridgeToolName(crm, "create_record"),
      {
        title: "For Dana",
      },
    );
    response.catch(() => {});
    const approval = await eventually(() => approvalOf(prompt.promptId));
    return { prompt, response, approval };
  }

  it("is the sponsor's to give, whose account it is, and never hers or the device owner's", async () => {
    const before = await calls();
    const { prompt, response, approval } = await waiting();
    expect(approval).toMatchObject({ requested_for_user_id: s.victorId, status: "pending" });
    for (const other of [dana, eli, carla]) {
      expect((await other.request("GET", `/api/v1/approvals/${approval.id}`)).status).toBe(404);
      expect((await decide(other, approval, "approved")).status).toBe(404);
    }
    expect(await calls()).toBe(before);
    const detail = ApprovalDetail.parse(await ok(victor.request("GET", `/api/v1/approvals/${approval.id}`)));
    expect(detail.viewerCan).toEqual(["decide"]);
    // He sees that it is Dana's request, and that the account is the one shared with her team.
    expect(JSON.stringify(detail)).toContain("Dana Soler");
    expect(JSON.stringify(detail)).toContain(SHARED);
    expect(JSON.stringify(detail)).not.toContain(PRIVATE);

    expect((await decide(victor, approval, "approved")).status).toBe(200);
    expect(await response).toMatchObject({ status: "ok", isError: false });
    expect(await calls()).toBe(before + 1);
    expect(await outcome(prompt.promptId)).toMatchObject({ state: "ok", arguments_canonical: null });
    await end(prompt);
  });

  it("does not outlive her access to the account", async () => {
    const before = await calls();
    const { prompt, response, approval } = await waiting();
    await ok(victor.request("DELETE", `/api/v1/units/${supportId}/members/${danaId}`));
    try {
      expect((await decide(victor, approval, "approved")).status).toBe(200);
      expect(await response).toMatchObject({ status: "refused", code: "account_not_found" });
    } finally {
      await ok(
        victor.request("POST", `/api/v1/units/${supportId}/members`, { userId: danaId, role: "member" }),
      );
    }
    expect(await calls()).toBe(before);
    expect(await outcome(prompt.promptId)).toMatchObject({
      state: "refused",
      refusal_code: "account_not_found",
      arguments_canonical: null,
    });
    await end(prompt);
  });

  it("cannot be asked of her: her own rule for the tool refuses the call", async () => {
    const { prompt } = await started(dana);
    const { id } = await rowOf(
      `insert into app.tool_approval_policies (organization_id, tool_pattern, mode, approver_kind, scope_user_id)
       values ($1, $2, 'always', 'requester', $3) returning id`,
      [s.orgA, catalogToolName(crm), danaId],
    );
    try {
      await silent(prompt, bridgeToolName(crm), { status: "denied" });
      expect(await approvalOf(prompt.promptId)).toBeUndefined();
      const next = (await started(dana)).prompt;
      expect(namesOf(next)).not.toContain(bridgeToolName(crm));
      await end(next);
    } finally {
      await s.su.query("delete from app.tool_approval_policies where id = $1", [id]);
    }
    expect(await whoami(prompt)).toBe(subjects.support);
    await end(prompt);
  });
});

describe("a prompt the bot writes for somebody else", () => {
  it("has all of the sponsor's accounts when he asks himself", async () => {
    const { prompt } = await started(victor);
    expect(namesOf(prompt)).toEqual(expect.arrayContaining([bridgeToolName(crm), bridgeToolName(vault)]));
    expect(await whoami(prompt, { ocw_account: PRIVATE })).toBe(subjects.sponsor);
    expect(await whoami(prompt, { ocw_account: SHARED })).toBe(subjects.support);
  });

  it("covers the person who asked for it, not the one the session was started for", async () => {
    const first = (await started(dana)).prompt;
    expect(await whoami(first)).toBe(subjects.support);
    await complete(first);
    // No account of the sponsor's covers Eli.
    const elis = (await continued(eli, first.sessionId)).prompt;
    expect(namesOf(elis)).toEqual([]);
    await completeBridgePrompt(s, host, { ...elis, generation: randomUUID() });
    const danas = (await continued(dana, first.sessionId)).prompt;
    expect(await whoami(danas)).toBe(subjects.support);
    await complete(danas);
    // The sponsor asks in Dana's session: his own accounts are his again.
    const his = (await continued(victor, first.sessionId)).prompt;
    expect(namesOf(his)).toContain(bridgeToolName(vault));
  });
});

describe("the workspace's own tools in a prompt the bot writes", () => {
  it("act for the person who asked for that prompt, not the one the session was started for", async () => {
    const first = (await started(dana)).prompt;
    expect(await workspaceUser(first)).toBe(danaId);
    await complete(first);
    const { eventId, prompt } = await continued(eli, first.sessionId);
    expect(await workspaceUser(prompt)).toBe(eliId);
    await stop(eli, eventId);
    expect(await workspaceUser(prompt)).toBeNull();
  });
});

describe("the bot turn behind a prompt", () => {
  it("ends the prompt's connectors when it is stopped", async () => {
    const { eventId, prompt } = await started(dana);
    expect(await whoami(prompt)).toBe(subjects.support);
    await stop(dana, eventId);
    await silent(prompt, bridgeToolName(crm), { status: "unavailable" });
  });

  it("is the turn that asked for this prompt, not only the one that started the session", async () => {
    const first = (await started(dana)).prompt;
    await complete(first);
    const { eventId, prompt } = await continued(dana, first.sessionId);
    expect(await whoami(prompt)).toBe(subjects.support);
    await stop(dana, eventId);
    await silent(prompt, bridgeToolName(crm), { status: "unavailable" });
  });

  it("loses its connectors when a person steers it, the sponsor included", async () => {
    const { prompt } = await started(dana);
    const { lease } = grantOf(prompt);
    const queued = await ok(
      (await workPromptIntent(victor, prompt.sessionId, { body: "Look again" })).send(),
    );
    await ok((await workPromptIntent(victor, prompt.sessionId, { steer: queued.id })).send());
    const command = await host.device.command("prompt", prompt.sessionId);
    expect(command.payload).toMatchObject({ promptId: queued.id, delivery: "steer" });
    expect(command.payload).not.toHaveProperty("connectors");
    const frames = host.frames.map((f) => JSON.parse(f) as Json);
    const revoke = frames.findIndex(
      (f) => f.type === "connector.revoke" && f.generation === lease.generation,
    );
    expect(revoke).toBeGreaterThan(-1);
    expect(revoke).toBeLessThan(frames.findIndex((f) => f.id === command.id));
    await silent(prompt, bridgeToolName(crm), { status: "unavailable" });
  });
});
