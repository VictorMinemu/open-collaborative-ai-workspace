import { randomUUID } from "node:crypto";
import {
  BUILTIN_TOOLS,
  MINI_APP_TOOL_FLAGS,
  MINI_APP_TOOL_NAMES,
  ToolApprovalPolicyPage,
  TURN_PLATFORM_RESERVE,
  TURN_TOOLS_MAX,
} from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { SandboxStack } from "../../testing-sandbox";
import { miniAppAgentStack } from "../agent-channel/mini-app-fixtures";
import { PLATFORM_RESERVE_TOOLS } from "./turn-policy";

let s: SandboxStack;
beforeAll(async () => {
  s = await miniAppAgentStack();
});
afterAll(async () => s?.stop());

it("reserves all three app tools for an eligible turn without adding app or member data", async () => {
  const { turn } = await s.turnOf(s.sam, s.samDm);
  expect(PLATFORM_RESERVE_TOOLS.size).toBe(TURN_PLATFORM_RESERVE);
  expect(turn.tools.length).toBeLessThanOrEqual(TURN_TOOLS_MAX);
  for (const name of MINI_APP_TOOL_NAMES) {
    expect(PLATFORM_RESERVE_TOOLS.has(name)).toBe(true);
    expect(turn.tools.filter((tool: string) => tool === name)).toHaveLength(1);
    expect(turn.toolFlags[name]).toMatchObject(MINI_APP_TOOL_FLAGS[name]);
  }
  expect(turn).not.toHaveProperty("miniApps");
  expect(turn.tools).toContain(BUILTIN_TOOLS.skillDraft);
});

it("lists only changes as configurable mini app rules in the signed-in policy catalog", async () => {
  const reply = await s.victor.request("GET", "/api/v1/tool-approval-policies?scope=org");
  const page = ToolApprovalPolicyPage.parse(reply.body);
  expect(page.catalog.find((g) => g.source.kind === "mini_app")?.tools).toEqual([
    { name: BUILTIN_TOOLS.appChange, sideEffecting: true },
  ]);
  expect(
    page.catalog.flatMap((g) => g.tools.map((t) => t.name)).filter((t) => t.startsWith("ocw_app_")),
  ).toEqual([BUILTIN_TOOLS.appChange]);
});

it("marks just a governed change for the existing approval path, without broadening the tool gate", async () => {
  await s.su.query(
    `insert into app.tool_approval_policies(organization_id,id,tool_pattern,mode,approver_kind)
    values($1,$2,'ocw_app_change','always','admins')`,
    [s.orgA, randomUUID()],
  );
  const { turn } = await s.turnOf(s.sam, s.samDm);
  expect(turn.toolFlags[BUILTIN_TOOLS.appChange]).toMatchObject({ sideEffecting: true, approval: "always" });
  expect(turn.toolFlags[BUILTIN_TOOLS.appDraft]).not.toHaveProperty("approval");
  expect(turn.toolFlags[BUILTIN_TOOLS.appQuery]).toMatchObject({
    untrustedOutput: true,
    sideEffecting: false,
  });
});

it("keeps the three eligible tools under real catalog pressure and exposes current approval policy in settings", async () => {
  const server = randomUUID(),
    safe = "bulk" + server.slice(0, 6);
  const names = Array.from({ length: 140 }, (_, index) => safe + "__read" + String(index).padStart(3, "0"));
  await s.su.query(
    `insert into app.mcp_servers(id,organization_id,name,safe_name,transport,url,status,auth_mode,personal_allowed)
    values ($1,$2,'Synthetic bulk',$3,'streamable-http',$4,'ready','org_secret',true)`,
    [server, s.orgA, safe, "https://" + safe + ".example.test/mcp"],
  );
  await s.su.query(
    `insert into app.mcp_server_tools(organization_id,server_id,name,openclaw_name,read_only)
    select $1,$2,split_part(name,'__',2),name,true from unnest($3::text[]) name`,
    [s.orgA, server, names],
  );
  const path = "/api/v1/agents/" + s.scoutId + "/capabilities";
  const response = await s.victor.request("PATCH", path, {
    tools: names.map((tool) => ({ tool, sourceId: server, sourceKind: "mcp" })),
  });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    miniApps: { available: true, tools: [...MINI_APP_TOOL_NAMES], approval: "always" },
  });
  const { turn } = await s.turnOf(s.sam, s.samDm);
  for (const name of MINI_APP_TOOL_NAMES) expect(turn.tools).toContain(name);
  expect(turn.tools.length).toBeLessThanOrEqual(TURN_TOOLS_MAX);
  const offered = turn.tools.filter((t: string) => names.includes(t));
  expect(offered.length).toBeGreaterThan(0);
  expect(offered.length).toBeLessThanOrEqual(TURN_TOOLS_MAX - TURN_PLATFORM_RESERVE);
});

it("withholds a denied tool from a newly delivered turn", async () => {
  const path = "/api/v1/permission-rules";
  const rule = await s.victor.request("POST", path, {
    subjectKind: "user",
    subjectId: s.samId,
    permission: "mini_app.draft",
    effect: "deny",
  });
  expect(rule.status).toBe(200);
  const { turn } = await s.turnOf(s.sam, s.samDm);
  expect(turn.tools).not.toContain(BUILTIN_TOOLS.appDraft);
  expect(turn.tools).toContain(BUILTIN_TOOLS.appQuery);
  expect(turn.tools).toContain(BUILTIN_TOOLS.appChange);
});
