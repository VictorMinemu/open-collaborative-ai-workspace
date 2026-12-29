import { randomUUID } from "node:crypto";
import type { backgroundFailures } from "@ocw/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ConnectorsStack,
  connectOAuth,
  connectOrgOAuth,
  ok,
  PRE_REGISTERED_CC,
  registerConnector,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { markNeedsReconnect, recoveryConnections, storeSharedAccount } from "../connectors";
import { createPermissionService } from "../organization";

let s: ConnectorsStack;
/** The first case's bot and member server, reused by the recovery case. */
let atlasId = "";
let crm = { id: "", safeName: "" };
const token = `test-background-${randomUUID()}`;
beforeAll(async () => {
  s = await startConnectorsStack({ env: { OCW_CELL_TOKEN: token } });
}, 240000);
afterAll(async () => {
  await s?.stop();
});
it("records the exact failed account before early and late refusals even if the bot still replies", async () => {
  const agentId = (
    await ok(
      s.victor.request("POST", "/api/v1/agents", {
        name: "Atlas",
        username: "atlas",
        instructions: "Test",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id as string;
  const server = await registerConnector(s, { name: "Private CRM" });
  const serverId = server.id as string;
  atlasId = agentId;
  crm = { id: serverId, safeName: server.safeName };
  const connect = async () => expect((await connectOAuth(s, s.victor, serverId)).status).toBe(302);
  await connect();
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, {
      tools: [{ sourceKind: "mcp", sourceId: serverId, tool: `${server.safeName}__whoami` }],
    }),
  );
  const created = await ok(
    s.victor.request("POST", "/api/v1/automations", {
      name: "Check CRM",
      agentId,
      instructions: "Verify",
      trigger: { kind: "schedule", schedule: { cron: "0 9 * * 2", timeZone: "UTC" } },
      target: { kind: "dm" },
    }),
    201,
  );
  const id = created.automation.id as string;
  const { core } = s.stack.built;
  const cell = async (path: string, body: unknown) =>
    await fetch(`${s.stack.baseUrl}/agent-channel/v1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  for (const mode of ["early", "late", "success"]) {
    if (mode !== "early") {
      s.fake.setScenario({});
      await connect();
    }
    const runId = (await ok(s.victor.request("POST", `/api/v1/automations/${id}/run`), 202)).runId as string;
    await core.jobs.drain("automation.fire", { max: 1 });
    const [event] = (
      await s.su.query(
        "select payload from app.stream_events where stream_id=$1 and type='agent.automation_run.v1' and payload->'automationRun'->>'runId'=$2",
        [`cell:${s.orgA}`, runId],
      )
    ).rows;
    const ev = event.payload;
    if (mode === "early")
      await markNeedsReconnect(core, {
        organizationId: s.orgA,
        userId: s.victorId,
        serverId,
        code: "invalid_grant",
      });
    if (mode === "late") s.fake.setScenario({ revoke_all: true });
    const call = () =>
      cell("/connectors/call", {
        eventId: ev.eventId,
        agentId,
        connector: server.safeName,
        tool: "whoami",
        arguments: {},
      });
    expect((await call()).status).toBe(mode === "success" ? 200 : 409);
    if (mode === "early") expect((await call()).status).toBe(409);
    expect(
      (
        await cell("/messages", {
          agentId,
          conversationId: ev.conversation.id,
          threadRootMessageId: null,
          inReplyToMessageId: ev.message.id,
          eventId: ev.eventId,
          text: "Here is a reply.",
          idempotencyKey: `evt:${ev.eventId}:answer`,
        })
      ).ok,
    ).toBe(true);
    const [run] = (
      await s.su.query(
        "select r.status,r.reason,a.consecutive_failures from app.automation_runs r join app.automations a on a.id=r.automation_id where r.id=$1",
        [runId],
      )
    ).rows;
    if (mode === "success") {
      expect(run).toMatchObject({ status: "answered", consecutive_failures: 0 });
      continue;
    }
    expect(run).toMatchObject({
      status: "failed",
      reason: "connection_lost",
      consecutive_failures: mode === "early" ? 1 : 2,
    });
    const failed = (
      await s.su.query(
        "select f.user_id,f.server_id from app.background_failures f join app.connector_accounts c on c.id=f.connection_id and c.custody='member' and c.owner_user_id=f.user_id where f.run_id=$1",
        [runId],
      )
    ).rows;
    expect(failed).toEqual([{ user_id: s.victorId, server_id: serverId }]);
  }
});

type Failure = typeof backgroundFailures.$inferSelect;

it("recovery repairs a member, organization or bot failure only with that exact account (07.40 D-04, D-05)", async () => {
  expect(atlasId).not.toBe("");
  const { core } = s.stack.built;
  const perms = createPermissionService(core);
  const accountIds = async (serverId: string, custody: string) =>
    (
      await s.su.query(
        "select id from app.connector_accounts where server_id=$1 and custody=$2 order by connected_at, id",
        [serverId, custody],
      )
    ).rows.map((r) => String(r.id));
  // An organization server with the company account (the organization's sign-in) and a Soporte-only account.
  const org = await registerOrgConnector(s, { name: "Shared CRM" });
  expect((await connectOrgOAuth(s, s.victor, org.id)).status).toBe(302);
  const [company] = await accountIds(org.id, "org");
  const soporte = (
    await ok(
      s.victor.request("POST", "/api/v1/units", { kind: "department", name: "Soporte", parentId: null }),
    )
  ).id;
  const team = (
    await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeSharedAccount(tx, core, {
        serverId: org.id,
        label: "soporte@",
        audience: { kind: "units", unitIds: [soporte] },
        method: "client_credentials",
        bundle: {
          kind: "client_credentials",
          clientId: PRE_REGISTERED_CC,
          clientSecret: "FAKE-SHARED-SECRET",
          tokenEndpoint: `${s.fakeBase}/mcp-oauth/token`,
          issuer: `${s.fakeBase}/mcp-oauth`,
          resource: `${s.fakeBase}/mcp-oauth/mcp`,
          revocationEndpoint: null,
          authMethod: "client_secret_post",
          scopes: [],
        },
        createdBy: s.victorId,
      }),
    )
  ).id;
  await ok(
    s.victor.request("PATCH", `/api/v1/agents/${atlasId}/capabilities`, {
      tools: [
        { sourceKind: "mcp", sourceId: crm.id, tool: `${crm.safeName}__whoami` },
        { sourceKind: "mcp", sourceId: org.id, tool: `${org.safeName}__whoami` },
      ],
    }),
  );
  const [member] = await accountIds(crm.id, "member");
  expect(company && member && team).toBeTruthy();
  const failure = (kind: "member" | "organization" | "bot", serverId: string, connectionId: string) =>
    ({
      id: randomUUID(),
      organizationId: s.orgA,
      userId: s.victorId,
      agentId: atlasId,
      cause: kind === "member" ? "connection_lost" : "managed_connection_lost",
      connectionKind: kind,
      serverId,
      connectionId,
    }) as unknown as Failure;
  const repairable = async (fs: Failure[]) => {
    const found = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      recoveryConnections(tx, perms, fs, true),
    );
    return fs.map((f) => found.get(f.id)?.kind ?? null);
  };
  expect(
    await repairable([
      failure("member", crm.id, String(member)),
      failure("organization", org.id, String(company)),
      failure("organization", org.id, team),
      // Another account than the failed one, or the wrong kind, never repairs it.
      failure("member", crm.id, randomUUID()),
      failure("organization", org.id, randomUUID()),
      failure("member", org.id, team),
      failure("organization", crm.id, String(member)),
      failure("bot", crm.id, String(member)),
      failure("bot", org.id, team),
    ]),
  ).toEqual(["member", "manager", "manager", null, null, null, null, null, null]);
  // The bot's own account on the member server: only it repairs a bot failure, and it supersedes the member link.
  const {
    rows: [bot],
  } = await s.su.query(
    `insert into app.connector_accounts (organization_id, server_id, custody, method, audience_kind, agent_id, label,
       label_key, aad_form, status)
     values ($1, $2, 'bot', 'oauth', 'bot', $3, 'Bot account', 'bot account', 5, 'connected') returning id`,
    [s.orgA, crm.id, atlasId],
  );
  try {
    expect(
      await repairable([
        failure("bot", crm.id, String(bot.id)),
        failure("bot", crm.id, String(member)),
        failure("member", crm.id, String(member)),
        failure("organization", crm.id, String(bot.id)),
      ]),
    ).toEqual(["manager", null, null, null]);
  } finally {
    await s.su.query("delete from app.connector_accounts where id=$1", [bot.id]);
  }
});

// 07.40 review MD-05: a shared organization-held account on a per-member server (AAD form 4, plans 13 and 15) that failed
// in the background is offered for repair to whoever may manage that account, and to nobody else.
it("recovery offers a failed shared account of a per-member server to the people who may manage it", async () => {
  expect(atlasId).not.toBe("");
  const { core } = s.stack.built;
  const perms = createPermissionService(core);
  const shared = (
    await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeSharedAccount(tx, core, {
        serverId: crm.id,
        label: "info@",
        audience: { kind: "company" },
        method: "oauth",
        bundle: {
          kind: "oauth",
          accessToken: "FAKE-SHARED-TOKEN",
          expiresAt: null,
          scopes: [],
          issuer: `${s.fakeBase}/mcp-oauth`,
          clientId: "ocw-test",
          resource: `${s.fakeBase}/mcp-oauth/mcp`,
          tokenEndpoint: `${s.fakeBase}/mcp-oauth/token`,
          revocationEndpoint: null,
          authMethod: "none",
          accountLabel: null,
        },
        createdBy: s.victorId,
      }),
    )
  ).id;
  try {
    const repairableBy = async (userId: string) => {
      const f = {
        id: randomUUID(),
        organizationId: s.orgA,
        userId,
        agentId: atlasId,
        cause: "managed_connection_lost",
        connectionKind: "organization",
        serverId: crm.id,
        connectionId: shared,
      } as unknown as Failure;
      const found = await core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
        recoveryConnections(tx, perms, [f], true),
      );
      return found.get(f.id)?.kind ?? null;
    };
    // Víctor (mcp.manage) may manage a company account; Sam, a member, may not.
    expect(await repairableBy(s.victorId)).toBe("manager");
    expect(await repairableBy(s.samId)).toBeNull();
  } finally {
    await s.su.query("delete from app.connector_accounts where id=$1", [shared]);
  }
});

// A personal assistant uses its owner's account by default, without a stored grant (connected-tools.ts).
it("recovery offers to reconnect the owner's account that their assistant uses by default", async () => {
  const { core } = s.stack.built;
  const perms = createPermissionService(core);
  const agentId = (await ok(s.sam.request("POST", "/api/v1/agents/personal", {}))).agent.id as string;
  const server = await registerConnector(s, { name: "Sales CRM" });
  await s.su.query("update app.mcp_servers set personal_allowed=true where id=$1", [server.id]);
  expect((await connectOAuth(s, s.sam, server.id)).status).toBe(302);
  await markNeedsReconnect(core, {
    organizationId: s.orgA,
    userId: s.samId,
    serverId: server.id,
    code: "invalid_grant",
  });
  const {
    rows: [account],
  } = await s.su.query("select id from app.connector_accounts where server_id=$1 and owner_user_id=$2", [
    server.id,
    s.samId,
  ]);
  const f = {
    id: randomUUID(),
    organizationId: s.orgA,
    userId: s.samId,
    agentId,
    cause: "connection_lost",
    connectionKind: "member",
    serverId: server.id,
    connectionId: account.id,
  } as unknown as Failure;
  const recovered = async (userId: string, change: Partial<Failure> = {}) => {
    const found = await core.db.withTenant({ organizationId: s.orgA, userId }, (tx) =>
      recoveryConnections(tx, perms, [{ ...f, userId, ...change }], true),
    );
    return found.get(f.id);
  };
  expect(await recovered(s.samId)).toMatchObject({ kind: "member", serverId: server.id, connected: false });
  // The default is the owner's with their own assistant: not a team bot's, and not another member's.
  expect(await recovered(s.samId, { agentId: atlasId })).toBeUndefined();
  expect(await recovered(s.alexId)).toBeUndefined();
  expect(await recovered(s.victorId)).toBeUndefined();
  // The tool layer still decides above it: a rule that denies the tool removes the offer.
  const { rows } = await s.su.query(
    `insert into app.permission_rules (organization_id, subject_kind, subject_id, permission, effect)
     values ($1, 'user', $2, 'bot.tool.use', 'deny') returning id`,
    [s.orgA, s.samId],
  );
  try {
    expect(await recovered(s.samId)).toBeUndefined();
  } finally {
    await s.su.query("delete from app.permission_rules where id=$1", [rows[0].id]);
  }
});
