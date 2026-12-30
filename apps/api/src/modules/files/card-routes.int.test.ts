import { randomUUID } from "node:crypto";
import { CardFile, CardListAnswer, type CardRoot, CardTextAnswer } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ConnectorsStack,
  ok,
  PRE_REGISTERED_CC,
  registerOrgConnector,
  startConnectorsStack,
} from "../../testing-connectors";
import { seedSkill } from "../../testing-skills";
import { type SharedAccountAudience, storeSharedAccount } from "../connectors";

let s: ConnectorsStack;
let agentId: string, automationId: string, serviceId: string, skillId: string, serviceTool: string;
const secret = "FAKE-SECRET-0730";
const list = (root: CardRoot, id = agentId) => `/api/v1/agents/${id}/files/cards?root=${root}`;
const path = (root: CardRoot, id: string, text = false, agent = agentId) =>
  "/api/v1/files/card" +
  (text ? "/text" : "") +
  "?ref=" +
  encodeURIComponent(JSON.stringify({ root, id, agentId: agent }));
const entries = async (root: CardRoot) =>
  CardListAnswer.parse(await ok(s.sam.request("GET", list(root)))).entries;
const card = async (root: CardRoot, id: string) =>
  CardFile.parse(await ok(s.sam.request("GET", path(root, id))));
const source = async (root: CardRoot, id: string) =>
  CardTextAnswer.parse(await ok(s.sam.request("GET", path(root, id, true)))).text;

beforeAll(async () => {
  s = await startConnectorsStack();
  agentId = (await ok(s.sam.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  const automation = await ok(
    s.sam.request("POST", "/api/v1/automations", {
      name: "Weekly invoices",
      agentId,
      instructions: "In private: " + secret,
      trigger: { kind: "schedule", schedule: { cron: "0 9 * * 1", timeZone: "Europe/Madrid" } },
      target: { kind: "dm" },
      maxRunsPerDay: 1,
    }),
    201,
  );
  automationId = automation.automation.id;
  const sk = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.samId,
    scope: "personal",
    name: "sales",
    title: "Sales",
    body: "Work with sales. <script>doNothing()</script> https://example.test/private?token=" + secret,
    install: { subject: "user", subjectId: s.samId, mandatory: false },
  });
  skillId = sk.skillId;
  const service = await ok(
    s.victor.request("POST", "/api/v1/mcp-servers", {
      name: "Ledger",
      transport: "streamable-http",
      url: s.fakeBase + "/keyed/mcp",
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
    }),
  );
  serviceId = service.id;
  const { rows } = await s.su.query(
    "update app.mcp_servers set status='ready',personal_allowed=true,org_enabled=true where id=$1 returning safe_name",
    [serviceId],
  );
  const tool = rows[0].safe_name + "__report";
  serviceTool = tool;
  await s.su.query(
    "insert into app.mcp_server_tools(organization_id,server_id,name,openclaw_name,read_only) values ($1,$2,'report',$3,true)",
    [s.orgA, serviceId, tool],
  );
  await ok(
    s.sam.request("PATCH", "/api/v1/agents/" + agentId + "/capabilities", {
      tools: [{ sourceKind: "mcp", sourceId: serviceId, tool }],
    }),
  );
  for (const [who, label] of [
    [s.sam, "Work"],
    [s.victor, "Not Sam"],
  ] as const)
    await ok(who.request("POST", "/api/v1/connectors/" + serviceId + "/accounts", { label, secret }));
}, 240000);
afterAll(async () => s?.stop());
it("lists the personal schedule and renders three upcoming instants without copying instructions", async () => {
  expect(await entries("automation")).toMatchObject([
    { id: automationId, title: "Weekly invoices", kind: "automation" },
  ]);
  const data = await card("automation", automationId);
  expect(data.kind).toBe("automation");
  if (data.kind === "automation") {
    expect(data.next).toHaveLength(3);
    expect(data.lastRun).toBeNull();
  }
  expect(await source("automation", automationId)).toContain("Weekly invoices");
});
it("the connector only exposes that viewer's account labels, grants and counts", async () => {
  expect(await entries("connector")).toMatchObject([{ id: serviceId, title: "Ledger" }]);
  expect(await card("connector", serviceId)).toMatchObject({
    kind: "connector",
    accounts: [{ label: "Work", isDefault: true }],
    tools: 1,
  });
  const markdown = await source("connector", serviceId);
  expect(markdown).toContain("Work");
  expect(markdown).not.toContain("Not Sam");
});
it("an organization server's card names the shared account that would answer for this viewer (07.40 D-03, D-04)", async () => {
  const server = await registerOrgConnector(s, { name: "Mailbox" });
  const { rows } = await s.su.query(
    "update app.mcp_servers set status='ready',personal_allowed=true,org_enabled=true where id=$1 returning safe_name",
    [server.id],
  );
  const tool = rows[0].safe_name + "__inbox";
  await s.su.query(
    "insert into app.mcp_server_tools(organization_id,server_id,name,openclaw_name,read_only) values ($1,$2,'inbox',$3,true)",
    [s.orgA, server.id, tool],
  );
  const soporte = (
    await ok(
      s.victor.request("POST", "/api/v1/units", { kind: "department", name: "Soporte", parentId: null }),
    )
  ).id;
  await ok(s.victor.request("POST", `/api/v1/units/${soporte}/members`, { userId: s.samId }));
  const { core } = s.stack.built;
  const share = (label: string, audience: SharedAccountAudience) =>
    core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
      storeSharedAccount(tx, core, {
        serverId: server.id,
        label,
        audience,
        method: "client_credentials",
        bundle: {
          kind: "client_credentials",
          clientId: PRE_REGISTERED_CC,
          clientSecret: secret,
          tokenEndpoint: `${s.fakeBase}/mcp-oauth/token`,
          issuer: `${s.fakeBase}/mcp-oauth`,
          resource: `${s.fakeBase}/mcp-oauth/mcp`,
          revocationEndpoint: null,
          authMethod: "client_secret_post",
          scopes: [],
        },
        createdBy: s.victorId,
      }),
    );
  await share("info@", { kind: "company" });
  await share("soporte@", { kind: "units", unitIds: [soporte] });
  await ok(
    s.sam.request("PATCH", "/api/v1/agents/" + agentId + "/capabilities", {
      tools: [
        { sourceKind: "mcp", sourceId: serviceId, tool: serviceTool },
        { sourceKind: "mcp", sourceId: server.id, tool },
      ],
    }),
  );
  const alexAgent = (await ok(s.alex.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  await ok(
    s.alex.request("PATCH", "/api/v1/agents/" + alexAgent + "/capabilities", {
      tools: [{ sourceKind: "mcp", sourceId: server.id, tool }],
    }),
  );
  // Sam is in Soporte: the team account is the most specific one, and the company label is not his answer.
  expect(await entries("connector")).toContainEqual(
    expect.objectContaining({ id: server.id, trailing: { kind: "status", value: "Connected" } }),
  );
  expect(await card("connector", server.id)).toMatchObject({
    status: "Connected",
    accounts: [{ label: "soporte@", isDefault: false }],
    organizationAccount: true,
  });
  // Alex is not: the company account answers, never Soporte's, and Sam's own Ledger account never shows.
  const alexCard = CardFile.parse(
    await ok(
      s.alex.request(
        "GET",
        "/api/v1/files/card?ref=" +
          encodeURIComponent(JSON.stringify({ root: "connector", id: server.id, agentId: alexAgent })),
      ),
    ),
  );
  expect(alexCard).toMatchObject({
    status: "Connected",
    accounts: [{ label: "info@", isDefault: false }],
    organizationAccount: true,
  });
  expect(JSON.stringify(alexCard)).not.toMatch(/soporte@|Work|FAKE-SECRET-0730/);
  const alexList = CardListAnswer.parse(
    await ok(s.alex.request("GET", list("connector", alexAgent))),
  ).entries;
  expect(alexList.map((e) => e.id)).toEqual([server.id]);
  // Sam's own per-member account keeps today's card (own labels, never the shared ones).
  expect(await card("connector", serviceId)).toMatchObject({
    status: "Connected",
    accounts: [{ label: "Work", isDefault: true }],
    organizationAccount: false,
  });
});
it("names the effective skill and renders sanitized Markdown without exposing credentials, URLs or HTML", async () => {
  expect(await entries("skill-card")).toContainEqual(
    expect.objectContaining({ id: skillId, title: "Sales" }),
  );
  expect(await card("skill-card", skillId)).toMatchObject({ kind: "skill", files: ["SKILL.md"] });
  expect(await source("skill-card", skillId)).toContain("Work with sales.");
  for (const [root, id] of [
    ["automation", automationId],
    ["connector", serviceId],
    ["skill-card", skillId],
  ] as const) {
    expect(JSON.stringify(await card(root, id))).not.toContain(secret);
    expect(await source(root, id)).not.toMatch(/FAKE-SECRET-0730|<script>|https?:\/\//);
  }
});
it("uses a uniform miss across agents, members, administrators, tenants and invented ids", async () => {
  for (const [root, id] of [
    ["automation", automationId],
    ["connector", serviceId],
    ["skill-card", skillId],
  ] as const) {
    for (const who of [s.alex, s.victor, s.eve]) {
      for (const url of [list(root), path(root, id), path(root, id, true)]) {
        const result = await who.request("GET", url);
        expect(result.status).toBe(404);
        expect(result.body).toMatchObject({ error: { code: "file_not_found" } });
      }
    }
    for (const url of [path(root, randomUUID()), path(root, id, true, randomUUID())])
      expect((await s.sam.request("GET", url)).status).toBe(404);
  }
});

// 07.40 review MD-05: on a per-member service, a viewer without an own account sees the shared organization-held
// account their calls use (here the company's key), never "Not connected" and never another member's own account.
it("a per-member connector card shows the shared account a viewer without an own account uses", async () => {
  const { core } = s.stack.built;
  const teamKey = await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
    storeSharedAccount(tx, core, {
      serverId: serviceId,
      label: "team-key",
      audience: { kind: "company" },
      method: "secret",
      bundle: { kind: "secret", value: secret },
      createdBy: s.victorId,
    }),
  );
  try {
    const alexAgent = (await ok(s.alex.request("POST", "/api/v1/agents/personal", {}))).agent.id;
    await ok(
      s.alex.request("PATCH", "/api/v1/agents/" + alexAgent + "/capabilities", {
        tools: [{ sourceKind: "mcp", sourceId: serviceId, tool: serviceTool }],
      }),
    );
    const alexCard = CardFile.parse(
      await ok(
        s.alex.request(
          "GET",
          "/api/v1/files/card?ref=" +
            encodeURIComponent(JSON.stringify({ root: "connector", id: serviceId, agentId: alexAgent })),
        ),
      ),
    );
    expect(alexCard).toMatchObject({
      status: "Connected",
      accounts: [{ label: "team-key", isDefault: false }],
      organizationAccount: true,
    });
    expect(JSON.stringify(alexCard)).not.toMatch(/Not Sam|Work/);
    // Sam's own account still answers his card, with the shared one he may name beside it (ADR-0191).
    expect(await card("connector", serviceId)).toMatchObject({
      status: "2 accounts",
      accounts: [
        { label: "Work", isDefault: true },
        { label: "team-key (shared)", isDefault: false },
      ],
      organizationAccount: false,
    });
  } finally {
    await s.su.query("delete from app.connector_accounts where id=$1", [teamKey.id]);
  }
});

// A personal assistant uses its owner's connected account by default, without a stored grant (connected-tools.ts).
it("lists the service an owner connected without choosing its tools, until they turn those tools off", async () => {
  const server = await ok(
    s.victor.request("POST", "/api/v1/mcp-servers", {
      name: "Archive",
      transport: "streamable-http",
      url: s.fakeBase + "/keyed/mcp",
      authMode: "per_member_secret",
      memberHeaderName: "X-Api-Key",
    }),
  );
  const { rows } = await s.su.query(
    "update app.mcp_servers set status='ready',personal_allowed=true,org_enabled=true where id=$1 returning safe_name",
    [server.id],
  );
  await s.su.query(
    "insert into app.mcp_server_tools(organization_id,server_id,name,openclaw_name,read_only) values ($1,$2,'report',$3,true)",
    [s.orgA, server.id, rows[0].safe_name + "__report"],
  );
  expect((await entries("connector")).map((e) => e.id)).not.toContain(server.id);
  await ok(s.sam.request("POST", `/api/v1/connectors/${server.id}/accounts`, { label: "Mine", secret }));
  expect(await entries("connector")).toContainEqual(
    expect.objectContaining({ id: server.id, trailing: { kind: "status", value: "Connected" } }),
  );
  expect(await card("connector", server.id)).toMatchObject({
    accounts: [{ label: "Mine", isDefault: true }],
    tools: 1,
  });
  for (const who of [s.alex, s.victor])
    expect((await who.request("GET", path("connector", server.id))).status).toBe(404);
  // Another member's own assistant never gains it from Sam's account.
  const alexAgent = (await ok(s.alex.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  const alexList = CardListAnswer.parse(await ok(s.alex.request("GET", list("connector", alexAgent))));
  expect(alexList.entries.map((e) => e.id)).not.toContain(server.id);
  expect((await s.alex.request("GET", path("connector", server.id, false, alexAgent))).status).toBe(404);
  await ok(s.sam.request("PATCH", `/api/v1/agents/${agentId}/capabilities`, { tools: [] }));
  expect((await entries("connector")).map((e) => e.id)).not.toContain(server.id);
});
