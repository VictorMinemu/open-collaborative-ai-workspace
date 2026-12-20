import { randomUUID } from "node:crypto";
import { CardFile, CardListAnswer, type CardRoot, CardTextAnswer } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type ConnectorsStack, ok, startConnectorsStack } from "../../testing-connectors";
import { seedSkill } from "../../testing-skills";

let s: ConnectorsStack;
let agentId: string, automationId: string, serviceId: string, skillId: string;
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
