import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ApiConnectorsStack,
  fakeItemsDefinition,
  seedApiConnector,
  startApiConnectorsStack,
} from "../../testing-api-connectors";
import { auditRows, join, registerConnector } from "../../testing-connectors";
import {
  type BridgeHost,
  bridgeHost,
  bridgeToolName,
  callBridgeTool,
  connectBridgeAccount,
  grantOf,
  startBridgePrompt,
} from "../../testing-work-connectors";

let s: ApiConnectorsStack;
let host: BridgeHost;
let api: Awaited<ReturnType<typeof seedApiConnector>>;
let crm: string;
let bruno: Awaited<ReturnType<typeof join>>[0];
beforeAll(async () => {
  s = await startApiConnectorsStack();
  const [other, id] = await join(s, "bruno@example.test", "Bruno Costa");
  bruno = other;
  const mcp = await registerConnector(s, { name: "CRM" });
  for (const who of [s.victor, other]) await connectBridgeAccount(s, who, mcp.id);
  crm = bridgeToolName(mcp);
  api = await seedApiConnector(s, { owner: s.victorId, definition: fakeItemsDefinition(s.fakeRestBase) });
  host = await bridgeHost(s, s.victor, [id]);
}, 120000);
afterAll(async () => {
  await host?.device.close();
  await s?.stop();
});
const name = (tool: string) => bridgeToolName(api.server, tool);
const posts = () => s.fakeRest.stats().requests.filter((r) => r.method === "POST");
it("offers API and MCP tools by author and runs account-bound reads without sending connection details", async () => {
  const { grant, lease } = grantOf(await startBridgePrompt(s, host, s.victor));
  const offered = grant.tools.map((t) => t.name);
  const names = ["list_items", "get_item", "create_item"].map(name);
  expect(offered).toEqual(expect.arrayContaining([crm, ...names]));
  const other = grantOf(await startBridgePrompt(s, host, bruno)).grant.tools.map((t) => t.name);
  expect(other).toContain(crm);
  for (const n of names) expect(other).not.toContain(n);
  const result = await callBridgeTool(host.device, lease, name("list_items"));
  expect(result).toMatchObject({ status: "ok", content: expect.stringContaining("items") });
  expect(s.fakeRest.stats().requests).toMatchObject([{ method: "GET", authKind: "api_key_header" }]);
  const audits = await auditRows(s, s.orgA, ["work_session.connector_call"]);
  expect(audits.map((row) => row.metadata)).toContainEqual(
    expect.objectContaining({
      surface: "work_zone",
      transport: "http-api",
      accountId: api.accountId,
      apiVersionId: api.version.id,
    }),
  );
  expect(posts()).toHaveLength(0);
  const frames = host.frames.join("\n");
  for (const privateText of [
    ":" + s.fakePort,
    "fake-rest",
    "/v1/items",
    api.key,
    "List items",
    "Create item",
  ])
    expect(frames.includes(privateText)).toBe(false);
}, 30000);

import type { PermissionMode } from "@ocw/contracts";
import { ok } from "../../testing-connectors";
import { eventually } from "../../testing-device";
import { pinAccountVersion } from "../connectors";

async function prompt(mode: PermissionMode) {
  if (mode === "fullAccess") {
    await ok(s.victor.request("PUT", "/api/v1/work-zone-policy", { allowFullAccess: true }));
    await s.su.query("update app.devices set full_access_opt_in=true where id=$1", [host.deviceId]);
  }
  const { lease } = grantOf(await startBridgePrompt(s, host, s.victor));
  await s.su.query("update app.work_prompts set permission_mode=$2 where id=$1", [lease.promptId, mode]);
  return lease;
}
const approvals = async (id: string) =>
  (
    await s.su.query(
      "select a.* from app.approval_requests a join app.work_connector_calls c on c.id=a.resource_id where a.kind='work_connector.call' and c.prompt_id=$1",
      [id],
    )
  ).rows;
async function ask(mode: PermissionMode) {
  const lease = await prompt(mode);
  const response = callBridgeTool(host.device, lease, name("create_item"), { name: "In Work Zone" });
  response.catch(() => {});
  const approval = await eventually(async () => (await approvals(lease.promptId))[0]);
  expect(approval.requested_for_user_id).toBe(s.victorId);
  const events = await s.su.query(
    "select payload->'event' as event from app.stream_events where stream_id=$1",
    ["ws:" + lease.sessionId],
  );
  expect(events.rows.map((r) => r.event)).toContainEqual(
    expect.objectContaining({ type: "connector.call", state: "awaiting_approval", approvalId: approval.id }),
  );
  const approve = () =>
    ok(
      s.victor.request("POST", "/api/v1/approvals/" + approval.id + "/decision", {
        outcome: "approved",
        actionHash: approval.action_hash,
      }),
    );
  return { approve, response };
}
it.each(["default", "acceptEdits", "auto", "fullAccess"] as const)(
  "holds writes for an author in %s mode",
  async (mode) => {
    const before = posts().length;
    const { response, approve } = await ask(mode);
    expect(posts()).toHaveLength(before);
    await approve();
    expect(await response).toMatchObject({ status: "ok" });
    expect(posts()).toHaveLength(before + 1);
  },
  30000,
);
it("plan mode refuses writes, permits reads, and rejects bad path values before approval", async () => {
  const before = posts().length;
  const lease = await prompt("plan");
  const call = (tool: string, args: Record<string, string>) =>
    callBridgeTool(host.device, lease, name(tool), args);
  expect(await call("create_item", { name: "new" })).toMatchObject({ status: "refused", code: "plan_mode" });
  expect(await call("get_item", { id: ".." })).toMatchObject({ status: "invalid" });
  expect(await call("list_items", {})).toMatchObject({ status: "ok" });
  expect(await approvals(lease.promptId)).toEqual([]);
  expect(posts()).toHaveLength(before);
}, 30000);
it("rejects tools newer than the pin and refuses a stale approval if the pin changes", async () => {
  const before = posts().length;
  const definition = fakeItemsDefinition(s.fakeRestBase);
  const write = definition.tools.find((t) => t.name === "create_item");
  if (!write) throw Error("missing fixture");
  const updated = await api.publish({
    ...definition,
    tools: [...definition.tools, { ...write, name: "new_tool" }],
  });
  const lease = await prompt("default");
  expect(await callBridgeTool(host.device, lease, name("new_tool"), { name: "no" })).toMatchObject({
    status: "denied",
  });
  expect(await approvals(lease.promptId)).toEqual([]);
  const { response, approve } = await ask("default");
  const core = s.stack.built.core;
  await core.db.withTenant({ organizationId: s.orgA, userId: s.victorId }, (tx) =>
    pinAccountVersion(tx, { accountId: api.accountId, versionId: updated.id }, core),
  );
  await approve();
  expect(await response).toMatchObject({ status: "denied" });
  expect(posts()).toHaveLength(before);
}, 30000);
