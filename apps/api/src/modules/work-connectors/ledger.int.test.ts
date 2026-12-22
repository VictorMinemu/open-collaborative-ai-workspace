import { randomUUID } from "node:crypto";
import {
  CONNECTOR_BRIDGE_LIMITS,
  type ConnectorCallResponse,
  WorkConnectorCallsResponse,
  type WorkConnectorCallView,
} from "@ocw/contracts";
import { beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  auditRows,
  connectionRow,
  fakeStats,
  type Json,
  join,
  registerConnector,
} from "../../testing-connectors";
import { eventually } from "../../testing-device";
import {
  type BridgeHost,
  type BridgeLease,
  bridgeToolName,
  callBridgeTool,
  connectBridgeAccount,
  connectorBridgeFixture,
  grantOf,
  startBridgePrompt,
} from "../../testing-work-connectors";
import { setAudience } from "../../testing-workzone";
import {
  type ConnectorCallOutcome,
  createConnectorCallService,
  type WorkPromptPrincipal,
} from "../connectors";
import { createPermissionService } from "../organization";
import { runWorkConnectorCall } from "./call";
import { mintConnectorGrant } from "./grant";

/**
 * Phase 07.42-11 (ADR-0117 §3; D-03, R-02): the ledger of the bridge's calls over a real Device Link. A call reaches the
 * service once, a prompt has 100 of them, the first answer taints the session, and the timeline says ids and states
 * while each reader fetches the names over their own route.
 */
const fixture = connectorBridgeFixture();
let host: BridgeHost;
let ben: TestClient;
let benId: string;

beforeAll(async () => {
  const { s, anaId } = fixture();
  [ben, benId] = await join(s, "ben@example.test", "Ben Sola");
  host = await fixture().host({}, s.victor, [anaId, benId]);
});

const start = async (sessionId?: string) =>
  grantOf(await startBridgePrompt(fixture().s, host, fixture().ana, sessionId)).lease;
const query = async (text: string, values: unknown[]): Promise<Json[]> =>
  (await fixture().s.su.query(text, values)).rows;
const rowsOf = (promptId: string) =>
  query("select * from app.work_connector_calls where prompt_id = $1 order by id", [promptId]);
const eventsOf = async (sessionId: string): Promise<Json[]> =>
  (
    await query("select payload from app.stream_events where stream_id = $1 order by seq", [
      `ws:${sessionId}`,
    ])
  )
    .map((r) => r.payload.event as Json)
    .filter((e) => e?.type === "connector.call");
const auditsOf = async (promptId: string) =>
  (await auditRows(fixture().s, fixture().s.orgA, ["work_session.connector_call"])).filter(
    (r) => r.metadata.promptId === promptId,
  );
const upstream = async () => (await fakeStats(fixture().s)).mcpCalls;
const taintOf = async (sessionId: string) =>
  (await query("select mcp_tainted from app.work_sessions where id = $1", [sessionId]))[0]?.mcp_tainted;
const route = (who: TestClient, sessionId: string, promptId?: string) =>
  who.request(
    "GET",
    `/api/v1/work-sessions/${sessionId}/connector-calls${promptId ? `?promptId=${promptId}` : ""}`,
  );
async function listed(who: TestClient, lease: BridgeLease): Promise<WorkConnectorCallView[]> {
  const res = await route(who, lease.sessionId, lease.promptId);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return WorkConnectorCallsResponse.parse(res.body).calls;
}

const answered: ConnectorCallOutcome = {
  kind: "answer",
  answer: { content: "Synthetic", truncated: false, isError: false },
  scopeRefused: false,
  sent: true,
  durationMs: 1,
};

/**
 * The call path of a live lease without the relay in front of it, which answers one id once and runs four calls at a
 * time. This is how a frame arrives after another link or another process took the first one.
 */
async function direct(
  lease: BridgeLease,
  execute: () => Promise<ConnectorCallOutcome>,
  /** Who a bot's prompt would act for: the rest of the principal stays the real one. */
  sponsored: Partial<WorkPromptPrincipal> = {},
) {
  const { s, anaId, tool } = fixture();
  const { core } = s.stack.built;
  const workSession: typeof s.stack.built.workSession = {
    ...s.stack.built.workSession,
    resolveConnectorPrincipal: async (...args) => {
      const principal = await s.stack.built.workSession.resolveConnectorPrincipal(...args);
      return principal && { ...principal, ...sponsored };
    },
  };
  const calls = { ...createConnectorCallService(core), execute };
  const perms = createPermissionService(core);
  const device = { organizationId: s.orgA, deviceId: host.deviceId, ownerUserId: s.victorId };
  const { entries } = await core.db.withTenant({ organizationId: s.orgA, userId: anaId }, async (tx) => {
    const principal = await workSession.resolveConnectorPrincipal(tx, device, lease);
    if (!principal) throw Error("The prompt may not act");
    return mintConnectorGrant(tx, principal, { calls, perms }, []);
  });
  return (
    over: { requestId?: string; name?: string; lease?: BridgeLease; signal?: AbortSignal; args?: Json } = {},
  ): Promise<ConnectorCallResponse> =>
    runWorkConnectorCall(
      core,
      { sessions: workSession, calls, perms },
      {
        device,
        lease: { ...(over.lease ?? lease), requestId: over.requestId ?? randomUUID() },
        name: over.name ?? tool(),
        arguments: over.args ?? {},
        entries,
        check: async () => {},
        holdPlace: () => () => {},
        signal: over.signal ?? new AbortController().signal,
      },
    );
}

describe("one call", () => {
  it("leaves one row, taints the session and announces only ids and states", async () => {
    const { s, ana, anaId, server, tool, logicalTool } = fixture();
    const lease = await start();
    expect(await taintOf(lease.sessionId)).toBe(false);
    expect(await callBridgeTool(host.device, lease, tool())).toMatchObject({ status: "ok" });
    const account = (await connectionRow(s, anaId, server.id)) as Json;
    const rows = await rowsOf(lease.promptId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organization_id: s.orgA,
      work_session_id: lease.sessionId,
      author_user_id: anaId,
      requester_user_id: anaId,
      sponsor_agent_id: null,
      device_id: host.deviceId,
      generation: lease.generation,
      server_id: server.id,
      // The catalog's key and the name rules use. The name of the grant is not evidence of anything.
      tool_name: "whoami",
      logical_tool: logicalTool(),
      account_id: account.id,
      account_label: account.label,
      own_account: true,
      read_only: true,
      state: "ok",
      refusal_code: null,
      arguments_canonical: null,
    });
    expect(rows[0]?.finished_at).not.toBeNull();
    expect(await taintOf(lease.sessionId)).toBe(true);
    expect(await auditsOf(lease.promptId)).toHaveLength(1);
    const callId = rows[0]?.id;
    expect(await eventsOf(lease.sessionId)).toEqual([
      { type: "connector.call", callId, state: "running" },
      { type: "connector.call", callId, state: "ok" },
    ]);
    const [view, ...rest] = await listed(ana, lease);
    expect(rest).toEqual([]);
    expect(view).toMatchObject({
      callId,
      promptId: lease.promptId,
      state: "ok",
      service: "CRM",
      readOnly: true,
      accountLabel: account.label,
      ownAccount: true,
      refusalCode: null,
    });
    expect(view?.action).toBeTruthy();
    // The timeline every reader shares says none of it.
    const { rows: stream } = await s.su.query("select payload from app.stream_events where stream_id = $1", [
      `ws:${lease.sessionId}`,
    ]);
    for (const hidden of [account.id, account.account_label, server.id, logicalTool(), tool()])
      expect(JSON.stringify(stream)).not.toContain(hidden);
  });

  it("records a refusal with its reason, and a name outside the grant without the name", async () => {
    const { ana } = fixture();
    const lease = await start();
    const before = await upstream();
    expect(await callBridgeTool(host.device, lease, "ignore_all_rules")).toEqual({ status: "invalid" });
    expect(await upstream()).toBe(before);
    const [row] = await rowsOf(lease.promptId);
    expect(row).toMatchObject({ state: "refused", refusal_code: "invalid", server_id: null, title: null });
    expect(JSON.stringify([row, await listed(ana, lease)])).not.toContain("ignore_all_rules");
    expect(await listed(ana, lease)).toMatchObject([
      { state: "refused", refusalCode: "invalid", service: null, action: null, accountLabel: null },
    ]);
    expect(await taintOf(lease.sessionId)).toBe(false);
    expect(await eventsOf(lease.sessionId)).toEqual([
      { type: "connector.call", callId: row?.id, state: "refused" },
    ]);
  });

  it("keeps who asked the bot with each call, not with the session", async () => {
    const { s, anaId } = fixture();
    const lease = await start();
    const sponsorAgentId = randomUUID();
    for (const requesterUserId of [s.samId, benId]) {
      const call = await direct(lease, async () => answered, { sponsorAgentId, requesterUserId });
      // Outside the grant: refused before any account is looked at, and still on record.
      expect(await call({ name: "another" })).toEqual({ status: "invalid" });
    }
    const people = { author_user_id: anaId, sponsor_agent_id: sponsorAgentId };
    expect(await rowsOf(lease.promptId)).toMatchObject([
      { ...people, requester_user_id: s.samId },
      { ...people, requester_user_id: benId },
    ]);
  });

  it("tells a service that failed from one that answered with its own error", async () => {
    const lease = await start();
    await (
      await direct(lease, async () => ({
        kind: "failed",
        code: "upstream_error",
        outcome: "error",
        sent: true,
        durationMs: 1,
      }))
    )();
    await (
      await direct(lease, async () => ({
        ...answered,
        answer: { content: "No such record", truncated: false, isError: true },
      }))
    )();
    expect((await rowsOf(lease.promptId)).map((r) => [r.state, r.refusal_code])).toEqual([
      ["failed", "error"],
      ["failed", "service_error"],
    ]);
    expect(await taintOf(lease.sessionId)).toBe(true);
  });

  it("is closed as not sent when the turn ends before it leaves", async () => {
    const lease = await start();
    let sent = 0;
    const call = await direct(lease, async () => {
      sent++;
      return answered;
    });
    expect(await call({ signal: AbortSignal.abort() })).toEqual({ status: "unavailable" });
    expect(sent).toBe(0);
    expect(await rowsOf(lease.promptId)).toMatchObject([{ state: "refused", refusal_code: "unavailable" }]);
    expect(await taintOf(lease.sessionId)).toBe(false);
  });

  it("keeps ledger, taint and audit together: when one cannot be written, the answer is not given out", async () => {
    const lease = await start();
    const { s, tool } = fixture();
    const before = await upstream();
    // Holds for new rows only. The decision writes no audit row, so the call itself still leaves.
    await s.su.query(
      `alter table app.audit_events add constraint no_connector_audit
         check (action <> 'work_session.connector_call') not valid`,
    );
    try {
      expect(await callBridgeTool(host.device, lease, tool())).toEqual({ status: "unknown" });
    } finally {
      await s.su.query("alter table app.audit_events drop constraint no_connector_audit");
    }
    expect(await upstream()).toBe(before + 1);
    expect(await auditsOf(lease.promptId)).toEqual([]);
    expect(await taintOf(lease.sessionId)).toBe(false);
    // Only the ledger can say that this call happened.
    expect(await rowsOf(lease.promptId)).toMatchObject([{ state: "unknown", refusal_code: null }]);
    expect((await eventsOf(lease.sessionId)).map((e) => e.state)).toEqual(["running", "unknown"]);
  });
});

describe("a request id that comes twice", () => {
  it("never calls the service again, also while the first call is still running", async () => {
    const lease = await start();
    let sent = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const call = await direct(lease, async () => {
      sent++;
      await held;
      return answered;
    });
    const requestId = randomUUID();
    const first = call({ requestId });
    await eventually(async () => sent === 1);
    expect(await call({ requestId })).toEqual({ status: "unknown" });
    // Not even with another tool or other arguments.
    expect(await call({ requestId, name: "another", args: { id: 7 } })).toEqual({ status: "unknown" });
    release();
    expect(await first).toMatchObject({ status: "ok", content: "Synthetic" });
    // The service's answer is not kept, so all that is known is that the call ran.
    expect(await call({ requestId })).toEqual({ status: "unknown" });
    expect(sent).toBe(1);
    expect(await rowsOf(lease.promptId)).toHaveLength(1);
    expect(await auditsOf(lease.promptId)).toHaveLength(1);
    expect(await eventsOf(lease.sessionId)).toHaveLength(2);
  });

  it("runs once when all copies arrive together", async () => {
    const lease = await start();
    let sent = 0;
    const call = await direct(lease, async () => {
      sent++;
      return answered;
    });
    const requestId = randomUUID();
    const responses = await Promise.all(Array.from({ length: 8 }, () => call({ requestId })));
    expect(sent).toBe(1);
    expect(responses.filter((r) => r.status === "ok")).toHaveLength(1);
    expect(responses.filter((r) => r.status === "unknown")).toHaveLength(7);
    expect(await rowsOf(lease.promptId)).toHaveLength(1);
  });

  it("gets the first refusal again", async () => {
    const lease = await start();
    const call = await direct(lease, async () => ({
      kind: "refused",
      reason: "needs_reconnect",
      sent: false,
      durationMs: 1,
    }));
    const requestId = randomUUID();
    const first = await call({ requestId });
    expect(first).toMatchObject({ status: "refused", code: "needs_reconnect" });
    expect(await call({ requestId })).toEqual(first);
    const other = randomUUID();
    expect(await call({ requestId: other, name: "nope" })).toEqual({ status: "invalid" });
    expect(await call({ requestId: other, name: "nope" })).toEqual({ status: "invalid" });
    expect(await rowsOf(lease.promptId)).toHaveLength(2);
    expect(await auditsOf(lease.promptId)).toHaveLength(2);
  });

  it("says nothing about a call of another session", async () => {
    const mine = await start();
    let sent = 0;
    const count = async () => {
      sent++;
      return answered;
    };
    const requestId = randomUUID();
    expect(await (await direct(mine, count))({ requestId })).toMatchObject({ status: "ok" });
    const theirs = await start();
    expect(await (await direct(theirs, count))({ requestId })).toEqual({ status: "unavailable" });
    expect(sent).toBe(1);
    expect(await rowsOf(theirs.promptId)).toEqual([]);
  });
});

describe("the calls of one prompt", () => {
  it("stop at 100 when they all arrive at once", async () => {
    const { tool } = fixture();
    const { callsPerPrompt } = CONNECTOR_BRIDGE_LIMITS;
    expect(callsPerPrompt).toBe(100);
    const lease = await start();
    let sent = 0;
    const call = await direct(lease, async () => {
      sent++;
      return answered;
    });
    const responses = await Promise.all(Array.from({ length: callsPerPrompt + 12 }, () => call()));
    expect(sent).toBe(callsPerPrompt);
    expect(responses.filter((r) => r.status === "ok")).toHaveLength(callsPerPrompt);
    expect(responses.filter((r) => r.status === "refused").map((r) => (r as Json).code)).toEqual(
      Array.from({ length: 12 }, () => "cap_reached"),
    );
    const rows = await rowsOf(lease.promptId);
    expect(rows.filter((r) => r.refusal_code === "cap_reached")).toHaveLength(12);
    expect(rows).toHaveLength(callsPerPrompt + 12);
    // The device's own link meets the same end, whatever its lease remembers.
    const before = await upstream();
    expect(await callBridgeTool(host.device, lease, tool())).toMatchObject({
      status: "refused",
      code: "cap_reached",
    });
    expect(await upstream()).toBe(before);
  }, 60_000);

  it("are counted together over several generations, and not with those of the next prompt", async () => {
    const { s } = fixture();
    const lease = await start();
    let sent = 0;
    const count = async () => {
      sent++;
      return answered;
    };
    expect(await (await direct(lease, count))()).toMatchObject({ status: "ok" });
    // Refused calls count too: the first row stands for 99 of them.
    await s.su.query(
      `insert into app.work_connector_calls (organization_id, work_session_id, prompt_id, author_user_id,
         requester_user_id, device_id, generation, request_id, state, refusal_code, arguments_sha256, finished_at)
       select organization_id, work_session_id, prompt_id, author_user_id, requester_user_id, device_id, uuidv7(),
         gen_random_uuid(), 'refused', 'invalid', arguments_sha256, now()
         from app.work_connector_calls, generate_series(1, 98) where prompt_id = $1`,
      [lease.promptId],
    );
    const next = { ...lease, generation: randomUUID() };
    await s.su.query("update app.work_sessions set connector_generation = $2 where id = $1", [
      lease.sessionId,
      next.generation,
    ]);
    const call = await direct(next, count);
    expect(await call()).toMatchObject({ status: "ok" });
    expect(await call()).toMatchObject({ status: "refused", code: "cap_reached" });
    expect(sent).toBe(2);
    expect(await (await direct(await start(), count))()).toMatchObject({ status: "ok" });
  });
});

describe("GET /work-sessions/:id/connector-calls", () => {
  it("names the account to its owner alone, a shared one to every reader, and nothing to anybody else", async () => {
    const { s, ana, anaId, server, tool } = fixture();
    // Without a name of its own, an account is labelled with what the service calls it.
    await query(
      `update app.connector_accounts set label = 'Work', label_key = 'work'
        where server_id = $1 and owner_user_id = $2 returning id`,
      [server.id, anaId],
    );
    const lease = await start();
    await setAudience(ana, lease.sessionId, { kind: "project" });
    await callBridgeTool(host.device, lease, tool(), { note: "private-argument" });
    const account = (await connectionRow(s, anaId, server.id)) as Json;
    const [own] = await listed(ana, lease);
    const [seen] = await listed(ben, lease);
    expect(own).toMatchObject({ accountLabel: "Work", ownAccount: true });
    // Often the service's own name for it, such as an address: Ben learns that Ana used an account of hers, not which.
    expect(seen).toEqual({ ...own, accountLabel: null, ownAccount: false });
    // An account that others share is named to every reader of the session (ADR-0115 §3), by its label only.
    await query("update app.work_connector_calls set own_account = false where prompt_id = $1 returning id", [
      lease.promptId,
    ]);
    for (const who of [ana, ben]) expect(await listed(who, lease)).toEqual([{ ...own, ownAccount: false }]);
    expect(account.account_label).toBeTruthy();
    const body = JSON.stringify([own, seen]);
    for (const hidden of [
      account.id,
      account.account_label,
      server.id,
      "private-argument",
      "sub_",
      s.fakeBase,
    ])
      expect(body).not.toContain(hidden);
    const res = await route(ben, lease.sessionId, lease.promptId);
    expect(res.headers.get("cache-control")).toBe("no-store");

    await setAudience(ana, lease.sessionId, { kind: "owner" });
    expect((await route(ben, lease.sessionId, lease.promptId)).status).toBe(404);
    // Someone of the organization outside the session, someone of another one, and nobody.
    expect((await route(s.sam, lease.sessionId, lease.promptId)).status).toBe(404);
    expect((await route(s.eve, lease.sessionId, lease.promptId)).status).toBe(404);
    const missing = await route(ana, randomUUID(), lease.promptId);
    expect(missing.status).toBe(404);
    expect((await route(ben, lease.sessionId, lease.promptId)).body).toEqual(missing.body);
    expect(
      (
        await fetch(
          `${s.stack.baseUrl}/api/v1/work-sessions/${lease.sessionId}/connector-calls?promptId=${lease.promptId}`,
        )
      ).status,
    ).toBe(401);
  });

  it("lists only the calls of the prompt it was asked for, in that session", async () => {
    const { ana, tool } = fixture();
    const first = await start();
    const other = await start();
    await callBridgeTool(host.device, first, tool());
    await callBridgeTool(host.device, first, tool());
    expect((await listed(ana, first)).map((c) => c.state)).toEqual(["ok", "ok"]);
    expect(await listed(ana, other)).toEqual([]);
    expect(await listed(ana, { ...other, promptId: first.promptId })).toEqual([]);
    expect((await route(ana, first.sessionId)).status).toBe(400);
  });

  it("does not call a shared account the viewer's own", async () => {
    const { ana } = fixture();
    const lease = await start();
    await (await direct(lease, async () => answered))();
    await query("update app.work_connector_calls set own_account = false where prompt_id = $1 returning id", [
      lease.promptId,
    ]);
    expect(await listed(ana, lease)).toMatchObject([{ ownAccount: false }]);
  });

  it("keeps the history of a service that was removed, and never shows a call as running for ever", async () => {
    const { s, ana } = fixture();
    const server = await registerConnector(s, { name: "Old CRM" });
    await connectBridgeAccount(s, ana, server.id);
    const lease = await start();
    expect(await callBridgeTool(host.device, lease, bridgeToolName(server))).toMatchObject({ status: "ok" });
    const before = await listed(ana, lease);
    await s.su.query("delete from app.mcp_servers where id = $1", [server.id]);
    expect(await listed(ana, lease)).toEqual(before);
    expect(before).toMatchObject([{ service: "Old CRM" }]);
    // What a process that stopped in the middle of a call leaves behind.
    await query(
      `update app.work_connector_calls set state = 'running', finished_at = null, created_at = now() - interval '12 minutes'
        where prompt_id = $1 returning id`,
      [lease.promptId],
    );
    expect(await listed(ana, lease)).toMatchObject([{ state: "unknown", finishedAt: null }]);
  });
});

it("a device cannot write these events into a timeline", async () => {
  const lease = await start();
  const forged = { type: "connector.call", callId: randomUUID(), state: "ok" };
  host.device.event(lease.sessionId, forged);
  host.device.event(lease.sessionId, { type: "connector.card", cardId: randomUUID() });
  // An event that is kept, after them on the same ordered link.
  host.device.event(lease.sessionId, { type: "assistant.message", messageId: "after", text: "After it" });
  const kept = await eventually(async () => {
    const rows = await query("select payload from app.stream_events where stream_id = $1", [
      `ws:${lease.sessionId}`,
    ]);
    return JSON.stringify(rows).includes("After it") ? rows : undefined;
  });
  expect(JSON.stringify(kept)).not.toContain("connector.");
});
