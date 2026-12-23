import { randomUUID } from "node:crypto";
import { ConnectorBridgeGrant } from "@ocw/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditRows,
  bundleOf,
  connectionRow,
  fakeStats,
  type Json,
  ok,
  registerConnector,
} from "../../testing-connectors";
import { eventually, type FakeDevice } from "../../testing-device";
import {
  type BridgeHost,
  type BridgeLease,
  bridgeToolName,
  CLAUDE_BRIDGE,
  callBridgeTool,
  completeBridgePrompt,
  connectBridgeAccount,
  connectorBridgeFixture,
  grantOf,
  openBridgeLink,
  startBridgePrompt,
} from "../../testing-work-connectors";
import { fixtureMcp } from "../../testing-workspace-mcp";
import { CLAUDE_CATALOG } from "../../testing-workzone";

/**
 * Phase 07.42-06 (ADR-0117 §1 to §3; D-01 to D-03, R-05): the API half of the connector bridge, end to end. Ana's
 * account of a real (fake) OAuth service, Víctor's device, and the frames that cross its Device Link.
 */
const fixture = connectorBridgeFixture();
let host: BridgeHost;
beforeAll(async () => {
  const { s, server } = fixture();
  // The device's owner has an account of the same service. It must never answer for Ana.
  await connectBridgeAccount(s, s.victor, server.id);
  host = await fixture().host({ workspaceMcp: fixtureMcp });
});

const calls = async () => (await fakeStats(fixture().s)).mcpCalls;
const audits = async (promptId: string) => {
  const { s } = fixture();
  const rows = await auditRows(s, s.orgA, ["work_session.connector_call"]);
  return rows.filter((r) => r.metadata.promptId === promptId);
};
/** Refused by the API itself: nothing reached the service and nothing was written. */
async function unavailable(device: FakeDevice, lease: BridgeLease) {
  const before = await calls();
  expect(await callBridgeTool(device, lease, fixture().tool())).toEqual({ status: "unavailable" });
  expect(await calls()).toBe(before);
}
const revoked = (device: FakeDevice, lease: BridgeLease) =>
  device.next((f) => f.type === "connector.revoke" && f.generation === lease.generation);
const generationOf = async (sessionId: string): Promise<string | null> =>
  (
    await fixture().s.su.query("select connector_generation g from app.work_sessions where id = $1", [
      sessionId,
    ])
  ).rows[0].g;

describe("a prompt on a device that announced the bridge", () => {
  it("calls a read-only tool with its author's account, audited, with nothing private on the wire", async () => {
    const { s, ana, anaId, server, tool, logicalTool } = fixture();
    const prompt = await startBridgePrompt(s, host, ana);
    // The field itself first: without the hub's wiring this is what is missing.
    expect(prompt.payload).toHaveProperty("connectors");
    const { grant, lease } = grantOf(prompt);
    expect(grant.tools.find((t) => t.name === tool())).toMatchObject({ readOnly: true });
    // One that changes something is offered too, and asks Ana before each call (approval.int.test.ts).
    expect(grant.tools.find((t) => t.name === tool("create_record"))).toMatchObject({ readOnly: false });
    expect(await generationOf(lease.sessionId)).toBe(lease.generation);

    const before = await calls();
    const response = await callBridgeTool(host.device, lease, tool());
    expect(await calls()).toBe(before + 1);
    expect(response).toMatchObject({ status: "ok", isError: false, truncated: false });

    const account = (await connectionRow(s, anaId, server.id)) as Json;
    const owners = (await connectionRow(s, s.victorId, server.id)) as Json;
    const subjectOf = (row: Json) => String(row.account_label).split("@")[0] as string;
    expect(subjectOf(account)).toMatch(/^sub_/);
    expect(JSON.stringify(response)).toContain(subjectOf(account));
    expect(JSON.stringify(response)).not.toContain(subjectOf(owners));

    const rows = await audits(lease.promptId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: anaId,
      resource_id: lease.sessionId,
      metadata: { surface: "work_zone", accountId: account.id, tool: logicalTool(), outcome: "ok" },
    });

    const mine = await bundleOf(s, s.orgA, anaId, server.id);
    const theirs = await bundleOf(s, s.orgA, s.victorId, server.id);
    const wire = host.frames.join("\n");
    // The recorder saw both frames that matter.
    expect(wire).toContain(lease.generation);
    expect(wire).toContain('"type":"connector.result"');
    for (const secret of [
      server.id,
      server.url,
      new URL(s.fakeBase).host,
      ...[account, owners].flatMap((row) => [row.id, row.secret_id, row.account_label]),
      ...[mine, theirs].flatMap((bundle) => [bundle?.accessToken, bundle?.refreshToken]),
    ]) {
      expect(secret).toBeTruthy();
      expect(wire).not.toContain(secret);
    }
  });

  it("shows the tools at the start of the session, without a way to call them", async () => {
    const { ana, tool } = fixture();
    const session = await ok(
      ana.request("POST", "/api/v1/work-sessions", { projectId: host.projectId, prompt: "Who am I?" }),
    );
    const start = await host.device.command("session.start", session.id);
    const grant = ConnectorBridgeGrant.parse(start.payload.connectors);
    expect(grant.tools.map((t) => t.name)).toContain(tool());
    expect(await generationOf(session.id)).toBeNull();
    await unavailable(host.device, {
      sessionId: session.id,
      promptId: randomUUID(),
      generation: grant.generation,
    });
  });

  it("keeps its generation apart from the ocw workspace's", async () => {
    const { s, ana, tool } = fixture();
    const prompt = await startBridgePrompt(s, host, ana);
    const { lease } = grantOf(prompt);
    const workspace = prompt.payload.workspaceMcp as Json;
    expect(workspace.generation).not.toBe(lease.generation);
    // Only the connector bridge is withdrawn.
    host.device.send({
      type: "capabilities",
      catalogs: [CLAUDE_CATALOG],
      fullAccessOptIn: false,
      workspaceMcp: fixtureMcp,
    });
    await revoked(host.device, lease);
    await unavailable(host.device, lease);
    const { rows } = await s.su.query("select mcp_generation g from app.work_sessions where id = $1", [
      lease.sessionId,
    ]);
    expect(rows[0].g).toBe(workspace.generation);
    await completeBridgePrompt(s, host, lease);
    const without = await startBridgePrompt(s, host, ana, lease.sessionId);
    expect(without.payload).not.toHaveProperty("connectors");
    expect(without.payload).toHaveProperty("workspaceMcp");
    await completeBridgePrompt(s, host, { ...lease, promptId: without.promptId });
    // Announced again, the next prompt has its tools back.
    host.device.send({
      type: "capabilities",
      catalogs: [CLAUDE_CATALOG],
      fullAccessOptIn: false,
      workspaceMcp: fixtureMcp,
      connectorBridge: CLAUDE_BRIDGE,
    });
    const back = grantOf(await startBridgePrompt(s, host, ana, lease.sessionId));
    expect(await callBridgeTool(host.device, back.lease, tool())).toMatchObject({ status: "ok" });
  });
});

describe("a call that gets nothing", () => {
  it("is of another generation, or of a prompt that ended", async () => {
    const { s, ana, tool } = fixture();
    const first = grantOf(await startBridgePrompt(s, host, ana)).lease;
    await unavailable(host.device, { ...first, generation: randomUUID() });
    expect(await callBridgeTool(host.device, first, tool())).toMatchObject({ status: "ok" });
    await completeBridgePrompt(s, host, first);
    await revoked(host.device, first);
    await unavailable(host.device, first);
    expect(await generationOf(first.sessionId)).toBeNull();
    // The next prompt of the same session has its own lease. The old one stays dead.
    const second = grantOf(await startBridgePrompt(s, host, ana, first.sessionId)).lease;
    expect(second.generation).not.toBe(first.generation);
    await unavailable(host.device, first);
    await unavailable(host.device, { ...second, generation: first.generation });
    expect(await callBridgeTool(host.device, second, tool())).toMatchObject({ status: "ok" });
  });

  it("names a running prompt of another organization", async () => {
    const { s, ana } = fixture();
    const mine = grantOf(await startBridgePrompt(s, host, ana)).lease;
    const server = await registerConnector(s, { name: "Their CRM" }, s.eve);
    await connectBridgeAccount(s, s.eve, server.id);
    const theirHost = await fixture().host({}, s.eve, []);
    const theirs = grantOf(await startBridgePrompt(s, theirHost, s.eve)).lease;
    for (const lease of [theirs, { ...mine, sessionId: theirs.sessionId }])
      await unavailable(host.device, lease);
    // It was live all along, on its own device.
    expect(await callBridgeTool(theirHost.device, theirs, bridgeToolName(server))).toMatchObject({
      status: "ok",
    });
  });

  it("comes over a link that replaced the one of the grant", async () => {
    const { s, ana } = fixture();
    const own = await fixture().host();
    const { lease } = grantOf(await startBridgePrompt(s, own, ana));
    const next = await openBridgeLink(s, own.token, {}, [lease.sessionId]);
    try {
      await unavailable(next.device, lease);
      await eventually(async () => (await generationOf(lease.sessionId)) === null);
    } finally {
      await next.device.close();
    }
  });

  it.each(["interrupt", "archive"])("follows the person's %s", async (action) => {
    const { s, ana } = fixture();
    const prompt = await startBridgePrompt(s, host, ana);
    const { lease } = grantOf(prompt);
    const target = prompt.payload.controlTarget as Json;
    await ok(
      ana.request(
        "POST",
        `/api/v1/work-sessions/${lease.sessionId}/${action}`,
        action === "interrupt"
          ? { expectedActivePromptId: target.promptId, expectedAttemptId: target.attemptId }
          : {},
      ),
    );
    await revoked(host.device, lease);
    await unavailable(host.device, lease);
  });
});

describe("a daemon from before the bridge", () => {
  let old: BridgeHost;
  beforeAll(async () => {
    old = await fixture().host({ bridge: null, workspaceMcp: fixtureMcp });
  });
  afterAll(() => old.device.close());

  it("gets the prompt without the field and no frame of the bridge", async () => {
    const { s, ana } = fixture();
    const prompt = await startBridgePrompt(s, old, ana);
    expect(prompt.payload).toHaveProperty("workspaceMcp");
    expect(prompt.payload).not.toHaveProperty("connectors");
    await completeBridgePrompt(s, old, { ...prompt, generation: randomUUID() });
    await old.device.next((f) => f.type === "workspace.mcp.revoke");
    expect(old.frames.join("\n")).not.toMatch(/"connectors"|"connector\./);
  });
});
