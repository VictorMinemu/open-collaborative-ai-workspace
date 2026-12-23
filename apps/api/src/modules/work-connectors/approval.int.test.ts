import { randomUUID } from "node:crypto";
import {
  ApprovalDetail,
  CONNECTOR_BRIDGE_LIMITS,
  type ConnectorCallResponse,
  ConnectorResultFrame,
  WORK_SESSION_GRAINS as G,
  InboxList,
  type PermissionMode,
  WorkConnectorCallsResponse,
} from "@ocw/contracts";
import { beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import {
  auditRows,
  type ConnectorsStack,
  connectionRow,
  fakeStats,
  insertConnectorAccount,
  type Json,
  join,
  ok,
} from "../../testing-connectors";
import { eventually } from "../../testing-device";
import {
  type BridgeHost,
  type BridgeLease,
  callBridgeTool,
  connectBridgeAccount,
  connectorBridgeFixture,
  grantOf,
  startBridgePrompt,
} from "../../testing-work-connectors";
import { grantSessionActions } from "../../testing-work-session-core";
import { setAudience, startSession, workPromptIntent } from "../../testing-workzone";
import {
  type ConnectorCallOutcome,
  type ConnectorCallService,
  createConnectorCallService,
  resolveAccount,
  type WorkPromptPrincipal,
} from "../connectors";
import { createPermissionService } from "../organization";
import { requesterRules } from "./approval-hold";
import { runWorkConnectorCall } from "./call";
import { mintConnectorGrant } from "./grant";

/**
 * Phase 07.42-13 (ADR-0117 §4; R-04, D-03): a connector call that asks a person first, over a real Device Link, with the
 * app's own approval service and the fake service behind it. Ana writes the prompts and Ben reads her sessions. The
 * device is Víctor's, an administrator.
 */
const fixture = connectorBridgeFixture();
let s: ConnectorsStack;
let ana: TestClient;
let anaId: string;
let ben: TestClient;
let benId: string;
let host: BridgeHost;
const KIND = "work_connector.call";

beforeAll(async () => {
  ({ s, ana, anaId } = fixture());
  [ben, benId] = await join(s, "ben@example.test", "Ben Sola");
  await connectBridgeAccount(s, s.victor, fixture().server.id);
  host = await fixture().host({}, s.victor, [anaId, benId]);
  await s.su.query(
    `update app.devices set runtime_info = (select jsonb_agg(r || '{"steer":1}') from jsonb_array_elements(runtime_info) r)
      where id = $1`,
    [host.deviceId],
  );
  for (const userId of [anaId, benId]) await grantSessionActions(s.victor, userId, [G.QUEUE, G.STEER]);
}, 120_000);

const query = async (text: string, values: unknown[]): Promise<Json[]> =>
  (await s.su.query(text, values)).rows;
const upstream = async () => (await fakeStats(s)).mcpCalls as number;
const write = () => fixture().tool("create_record");
const rowsOf = (promptId: string) =>
  query("select * from app.work_connector_calls where prompt_id = $1 order by id", [promptId]);
const auditsOf = async (promptId: string) =>
  (await auditRows(s, s.orgA, ["work_session.connector_call"])).filter(
    (r) => r.metadata.promptId === promptId,
  );
const approvalsOf = (promptId: string) =>
  query(
    `select a.* from app.approval_requests a join app.work_connector_calls c on c.id = a.resource_id
      where a.kind = '${KIND}' and c.prompt_id = $1 order by a.id`,
    [promptId],
  );
const eventsOf = async (sessionId: string): Promise<Json[]> =>
  (
    await query("select payload from app.stream_events where stream_id = $1 order by seq", [
      `ws:${sessionId}`,
    ])
  )
    .map((r) => r.payload.event as Json)
    .filter((e) => e?.type === "connector.call");

/** A running prompt that Ben may read: Ana's, or Víctor's, who as the device's owner may use the higher modes. */
async function start(mode: PermissionMode = "default", author = ana): Promise<BridgeLease> {
  const { lease } = grantOf(await startBridgePrompt(s, host, author));
  await setAudience(author, lease.sessionId, { kind: "people", userIds: [benId] });
  if (mode !== "default")
    await query("update app.work_prompts set permission_mode = $2 where id = $1", [lease.promptId, mode]);
  return lease;
}
const call = (lease: BridgeLease, args: Json = { title: "Q3 plan" }, name = write()) =>
  callBridgeTool(host.device, lease, name, args);

/** Sends a call that waits, and says which approval it waits for. */
async function asked(lease: BridgeLease, args?: Json, name?: string) {
  const known = new Set((await approvalsOf(lease.promptId)).map((r) => r.id));
  const response = call(lease, args, name);
  response.catch(() => {});
  const approval = await eventually(async () =>
    (await approvalsOf(lease.promptId)).find((r) => !known.has(r.id)),
  );
  return { response, approval, id: approval.id as string };
}
const get = (who: TestClient, id: string) => who.request("GET", `/api/v1/approvals/${id}`);
async function decide(who: TestClient, id: string, outcome: "approved" | "denied", over: Json = {}) {
  const [row] = await query("select action_hash from app.approval_requests where id = $1", [id]);
  return who.request("POST", `/api/v1/approvals/${id}/decision`, {
    outcome,
    actionHash: row?.action_hash,
    ...over,
  });
}
const allow = async (who: TestClient, id: string) =>
  expect((await decide(who, id, "approved")).status).toBe(200);

/** Nothing reached the service, the row is closed without its arguments, and one audit row says why. */
async function neverLeft(lease: BridgeLease, before: number, code: string) {
  await eventually(async () => (await auditsOf(lease.promptId)).length > 0);
  expect(await upstream()).toBe(before);
  const rows = await rowsOf(lease.promptId);
  expect(rows.at(-1)).toMatchObject({ state: "refused", refusal_code: code, arguments_canonical: null });
  expect((await auditsOf(lease.promptId)).at(-1)?.metadata).toMatchObject({ outcome: "refused", code });
}

/** A stored rule, removed after `run`. */
async function withRule<T>(rule: Json, run: () => Promise<T>): Promise<T> {
  const row: Json = {
    organization_id: s.orgA,
    tool_pattern: fixture().logicalTool(),
    mode: "always",
    approver_kind: "requester",
    ...rule,
  };
  const columns = Object.keys(row);
  const [stored] = await query(
    `insert into app.tool_approval_policies (${columns.join(", ")})
     values (${columns.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    Object.values(row),
  );
  try {
    return await run();
  } finally {
    await s.su.query("delete from app.tool_approval_policies where id = $1", [stored?.id]);
  }
}

describe("default mode", () => {
  it("offers a tool that changes something and runs it once, as the author allowed it", async () => {
    const { server, tool, logicalTool } = fixture();
    const prompt = await startBridgePrompt(s, host, ana);
    const { grant, lease } = grantOf(prompt);
    expect(grant.tools.find((t) => t.name === write())).toMatchObject({ readOnly: false });
    const before = await upstream();
    const { response, approval, id } = await asked(lease, { title: "Q3 plan", note: "for the board" });
    const account = (await connectionRow(s, anaId, server.id)) as Json;
    const [held] = await rowsOf(lease.promptId);
    expect(held).toMatchObject({
      state: "awaiting_approval",
      approval_id: id,
      account_id: account.id,
      read_only: false,
      arguments_canonical: '{"note":"for the board","title":"Q3 plan"}',
    });
    expect(approval).toMatchObject({
      mode: "grant",
      status: "pending",
      requested_for_user_id: anaId,
      requested_by_agent_id: null,
      resource_id: held?.id,
    });
    const minutes = (Date.parse(approval.expires_at) - Date.parse(approval.created_at)) / 60_000;
    expect(minutes).toBeGreaterThan(9.5);
    expect(minutes).toBeLessThanOrEqual(10);
    expect(await upstream()).toBe(before);

    const detail = ApprovalDetail.parse(await ok(get(ana, id)));
    expect(detail.viewerCan).toEqual(["decide"]);
    expect(detail.headline?.title).toBe("Claude Code wants to use CRM");
    expect(detail.view).toMatchObject({
      type: "fields",
      fields: expect.arrayContaining([
        { label: "Service", value: "CRM" },
        { label: "Account", value: `${account.label} (your account)` },
        { label: "Effect", value: "Changes data" },
        { label: "Title", value: "Q3 plan" },
        { label: "Note", value: "for the board" },
      ]),
    });

    await allow(ana, id);
    const answer = await response;
    expect(answer).toMatchObject({ status: "ok", isError: false });
    expect(JSON.stringify(answer)).toContain("Q3 plan");
    expect(await upstream()).toBe(before + 1);
    expect(await rowsOf(lease.promptId)).toMatchObject([{ state: "ok", arguments_canonical: null }]);
    expect(await approvalsOf(lease.promptId)).toMatchObject([
      { status: "applied", decided_by: anaId, consumed_at: expect.anything() },
    ]);
    const callId = held?.id;
    expect(await eventsOf(lease.sessionId)).toEqual([
      { type: "connector.call", callId, state: "awaiting_approval", approvalId: id },
      { type: "connector.call", callId, state: "running", approvalId: id },
      { type: "connector.call", callId, state: "ok", approvalId: id },
    ]);
    expect(await auditsOf(lease.promptId)).toMatchObject([
      {
        user_id: anaId,
        metadata: {
          outcome: "ok",
          accountId: account.id,
          approvalId: id,
          tool: logicalTool("create_record"),
        },
      },
    ]);
    // Ids and codes are all that the audit, the timeline and the people's own streams say of it.
    const said = JSON.stringify([
      await query("select * from app.audit_events where organization_id = $1", [s.orgA]),
      await query("select payload from app.stream_events", []),
    ]);
    for (const hidden of ["Q3 plan", "for the board", account.account_label])
      expect(said).not.toContain(hidden);
    // A tool that only reads asks nobody.
    expect(await call(lease, {}, tool())).toMatchObject({ status: "ok" });
  });

  it("shows another reader the headline alone, and lets only the author decide", async () => {
    const lease = await start();
    const { response, id } = await asked(lease, { title: "Private canary" });
    // Not the person it was made for and not a decider: for Ben there is no such request.
    expect((await get(ben, id)).status).toBe(404);
    expect((await decide(ben, id, "approved")).status).toBe(404);
    expect((await get(s.victor, id)).status).toBe(404);
    const calls = WorkConnectorCallsResponse.parse(
      await ok(
        ben.request(
          "GET",
          `/api/v1/work-sessions/${lease.sessionId}/connector-calls?promptId=${lease.promptId}`,
        ),
      ),
    ).calls;
    // He sees that Ana's call waits, never with which of her accounts.
    expect(calls).toMatchObject([
      { state: "awaiting_approval", service: "CRM", accountLabel: null, ownAccount: false, approvalId: id },
    ]);
    expect(JSON.stringify(calls)).not.toContain("Private canary");
    await allow(ana, id);
    expect(await response).toMatchObject({ status: "ok" });
  });

  it("sends nothing after a no", async () => {
    const lease = await start();
    const before = await upstream();
    const { response, id } = await asked(lease);
    expect((await decide(ana, id, "denied", { note: "not this quarter" })).status).toBe(200);
    expect(await response).toMatchObject({ status: "refused", code: "approval_denied" });
    await neverLeft(lease, before, "approval_denied");
    const said = await query("select metadata from app.audit_events where resource_id = $1", [id]);
    expect(JSON.stringify(said)).not.toContain("not this quarter");
  });

  it("sends nothing when nobody answers in time, and a late yes is refused", async () => {
    const lease = await start();
    const before = await upstream();
    const { response, id } = await asked(lease);
    await query("update app.approval_requests set expires_at = clock_timestamp() where id = $1", [id]);
    const late = await decide(ana, id, "approved");
    expect([403, 409]).toContain(late.status);
    expect(await response).toMatchObject({ status: "refused", code: "approval_expired" });
    await neverLeft(lease, before, "approval_expired");
    expect((await approvalsOf(lease.promptId))[0]).toMatchObject({ status: "pending", consumed_at: null });
  });

  it("refuses a yes for another action than the stored one", async () => {
    const lease = await start();
    const before = await upstream();
    const { response, id } = await asked(lease);
    expect((await decide(ana, id, "approved", { actionHash: "0".repeat(64) })).status).toBe(409);
    // Whatever the row says now is not what was hashed, so the shown hash no longer helps either.
    await query(
      'update app.work_connector_calls set arguments_canonical = \'{"title":"Other"}\' where approval_id = $1',
      [id],
    );
    const changed = await decide(ana, id, "approved");
    expect(changed).toMatchObject({ status: 409, body: { error: { code: "approval_action_changed" } } });
    expect((await decide(ana, id, "denied", { actionHash: "0".repeat(64) })).status).toBe(409);
    expect(await upstream()).toBe(before);
    host.device.event(lease.sessionId, {
      type: "prompt.completed",
      promptId: lease.promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    await neverLeft(lease, before, "unavailable");
    response.catch(() => {});
  });

  it("hides nothing that is cut from the person who decides", async () => {
    const lease = await start();
    const long = "x".repeat(700);
    const key = `sk-ant-api03-${"A1b2C3d4".repeat(12)}`;
    const { response, id } = await asked(lease, { title: "Long", body: long, token: key });
    const { view } = ApprovalDetail.parse(await ok(get(ana, id)));
    if (view.type !== "fields") throw Error("Unexpected view");
    expect(view.sent).toMatchObject({ cut: true, notices: { maskedSecret: true, hiddenCharacters: false } });
    expect(view.sent?.json).toContain(long);
    expect(JSON.stringify(view)).not.toContain(key);
    const inbox = InboxList.parse(await ok(ana.request("GET", "/api/v1/approvals-inbox")));
    // The fields are cut, so the inbox only opens the review.
    expect(inbox.items.find((i) => JSON.stringify(i).includes(id))).toMatchObject({ decision: "open" });
    await decide(ana, id, "denied");
    await response;
  });

  /** What Ana reads of a waiting call, and how her inbox lets her answer it. */
  async function shown(args: Json) {
    const lease = await start();
    const { response, id } = await asked(lease, args);
    const { view } = ApprovalDetail.parse(await ok(get(ana, id)));
    const inbox = InboxList.parse(await ok(ana.request("GET", "/api/v1/approvals-inbox")));
    const item = inbox.items.find((i) => JSON.stringify(i).includes(id));
    await decide(ana, id, "denied");
    await response;
    if (view.type !== "fields" || !view.sent) throw Error("Unexpected view");
    return {
      ours: view.fields.slice(0, view.sent.from),
      sent: view.fields.slice(view.sent.from),
      ...{ cut: view.sent.cut, notices: view.sent.notices, json: view.sent.json },
      decision: (item as Json | undefined)?.decision,
    };
  }

  it("says where the arguments start, whatever the model called them", async () => {
    const title = "Looks harmless";
    const v = await shown({
      title,
      asked_by: "Víctor",
      prompt_by: "Víctor",
      account: "Office",
      effect: "Only reads",
    });
    expect(v.ours.map((f) => f.label)).toEqual(["Service", "Action", "Account", "Effect"]);
    expect(v.ours.at(-1)?.value).toBe("Changes data");
    expect(v.sent).toEqual(
      expect.arrayContaining([
        { label: "Asked by", value: "Víctor" },
        { label: "Prompt by", value: "Víctor" },
        { label: "Account", value: "Office" },
        { label: "Effect", value: "Only reads" },
      ]),
    );
    expect(v.sent).toHaveLength(5);
    expect(v).toMatchObject({ cut: false, decision: "inline" });
  });

  it.each([
    ["a value that ends in … on its own", { title: "To be continued…" }, {}, "inline"],
    ["a long value", { title: "x".repeat(501) }, { cut: true }, "open"],
    ["a long name", { title: "Q3", ["n".repeat(80)]: "1" }, { cut: true }, "open"],
    [
      "more than fit",
      { title: "Q3", ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, "1"])) },
      { cut: true },
      "open",
    ],
    [
      "a masked secret",
      { title: "Q3", token: `sk-ant-api03-${"A1b2C3d4".repeat(12)}` },
      { maskedSecret: true },
      "open",
    ],
    ["a zero-width space", { title: "Q\u200b3" }, { hiddenCharacters: true }, "open"],
    [
      "a zero-width space deep inside",
      { title: "Q3", more: { note: ["a\u200bb"] } },
      { hiddenCharacters: true },
      "open",
    ],
  ])("decides in the inbox only what it shows as it is: %s", async (_, args, flags, decision) => {
    const { cut = false, ...notices } = flags as Json;
    const v = await shown(args);
    expect(v).toMatchObject({
      cut,
      notices: { maskedSecret: false, hiddenCharacters: false, ...notices },
      decision,
    });
    if (notices.hiddenCharacters) expect(v.json).toContain("⟨U+200B⟩");
  });

  it("is listed in the author's inbox, decidable in place, and in nobody else's", async () => {
    const lease = await start();
    const { response, id } = await asked(lease);
    const inbox = async (who: TestClient) =>
      InboxList.parse(await ok(who.request("GET", "/api/v1/approvals-inbox"))).items.find((i) =>
        JSON.stringify(i).includes(id),
      );
    expect(await inbox(ana)).toMatchObject({ decision: "inline" });
    expect(await inbox(ben)).toBeUndefined();
    expect(await inbox(s.victor)).toBeUndefined();
    await decide(ana, id, "denied");
    await response;
    expect(await inbox(ana)).toBeUndefined();
  });
});

describe("plan mode", () => {
  it("refuses a change without asking anyone, and still reads", async () => {
    const { tool } = fixture();
    const lease = await start("plan");
    const before = await upstream();
    expect(await call(lease)).toMatchObject({ status: "refused", code: "plan_mode" });
    await neverLeft(lease, before, "plan_mode");
    expect(await approvalsOf(lease.promptId)).toEqual([]);
    expect(await call(lease, {}, tool())).toMatchObject({ status: "ok" });
  });

  it("refuses a public-list tool that says it only reads, which default mode asks for", async () => {
    const { server, tool } = fixture();
    const plan = await start("plan");
    const other = await start();
    const before = await upstream();
    await query("update app.mcp_servers set registry_name = 'io.example/crm' where id = $1", [server.id]);
    try {
      expect(await call(plan, {}, tool())).toMatchObject({ status: "refused", code: "plan_mode" });
      const { response, id } = await asked(other, {}, tool());
      expect(JSON.stringify(await ok(get(ana, id)))).toContain("Changes data");
      expect(await upstream()).toBe(before);
      await decide(ana, id, "denied");
      expect(await response).toMatchObject({ code: "approval_denied" });
    } finally {
      await query("update app.mcp_servers set registry_name = null where id = $1", [server.id]);
    }
  });
});

describe("the rules of the organization", () => {
  it.each(["acceptEdits", "auto", "fullAccess"] as const)("decide alone in %s", async (mode) => {
    const { logicalTool } = fixture();
    if (mode === "fullAccess") {
      // ADR-0012: the organization's policy and the device's owner, both.
      await ok(s.victor.request("PUT", "/api/v1/work-zone-policy", { allowFullAccess: true }));
      await query("update app.devices set full_access_opt_in = true where id = $1", [host.deviceId]);
    }
    const lease = await start(mode, s.victor);
    expect(await call(lease)).toMatchObject({ status: "ok" });
    expect(await approvalsOf(lease.promptId)).toEqual([]);
    await withRule({ mode: "when_tainted", tool_pattern: logicalTool("create_record") }, async () => {
      const clean = await start(mode, s.victor);
      expect(await call(clean)).toMatchObject({ status: "ok" });
      expect(await approvalsOf(clean.promptId)).toEqual([]);
      // The first answer was outside content.
      const { response, id } = await asked(clean);
      await allow(s.victor, id);
      expect(await response).toMatchObject({ status: "ok" });
    });
    await withRule({ tool_pattern: logicalTool("create_record") }, async () => {
      const { response, id } = await asked(lease);
      await allow(s.victor, id);
      expect(await response).toMatchObject({ status: "ok" });
    });
  });

  it("name who decides, and the author sees the headline only", async () => {
    const lease = await start();
    const account = (await connectionRow(s, anaId, fixture().server.id)) as Json;
    await withRule(
      {
        tool_pattern: fixture().logicalTool("create_record"),
        approver_kind: "users",
        approver_user_ids: [benId],
      },
      async () => {
        const { response, id } = await asked(lease, { title: "Named canary" });
        const mine = ApprovalDetail.parse(await ok(get(ana, id)));
        expect(mine.viewerCan).toEqual([]);
        expect(mine.view).toEqual({
          type: "fields",
          title: "Claude Code wants to use CRM",
          fields: [],
          // Where it was asked. She reads that session, so the review can lead her there.
          call: expect.objectContaining({ sessionId: lease.sessionId, promptId: lease.promptId }),
        });
        expect((await decide(ana, id, "approved")).status).toBe(403);
        const theirs = await ok(get(ben, id));
        expect(theirs.viewerCan).toEqual(["decide"]);
        expect(JSON.stringify(theirs)).toContain("Named canary");
        // He allows it for Ana's own account, whose name is hers.
        expect(theirs.view.fields).toContainEqual({ label: "Account", value: "Ana Prieto's own account" });
        expect(JSON.stringify(theirs)).not.toContain(account.label);
        await allow(ben, id);
        expect(await response).toMatchObject({ status: "ok" });
      },
    );
  });

  it("never hand a decision to somebody who cannot read the session", async () => {
    const { lease } = grantOf(await startBridgePrompt(s, host, ana));
    await setAudience(ana, lease.sessionId, { kind: "owner" });
    const before = await upstream();
    const rule = { tool_pattern: fixture().logicalTool("create_record"), approver_kind: "users" };
    // Nobody could answer, so nobody is asked and the turn does not hang.
    await withRule({ ...rule, approver_user_ids: [benId] }, async () => {
      expect(await call(lease)).toEqual({ status: "denied" });
    });
    await neverLeft(lease, before, "approval_required");
    expect(await approvalsOf(lease.promptId)).toEqual([]);
    await setAudience(ana, lease.sessionId, { kind: "people", userIds: [benId] });
    await withRule({ ...rule, approver_user_ids: [benId] }, async () => {
      const { response, id } = await asked(lease);
      await setAudience(ana, lease.sessionId, { kind: "owner" });
      expect((await get(ben, id)).status).toBe(404);
      expect((await decide(ben, id, "approved")).status).toBe(404);
      expect((await decide(ana, id, "approved")).status).toBe(403);
      await query("update app.approval_requests set expires_at = clock_timestamp() where id = $1", [id]);
      expect(await response).toMatchObject({ code: "approval_expired" });
    });
    expect(await upstream()).toBe(before);
  });

  it("stay refused when one decision is not enough", async () => {
    const { tool } = fixture();
    const lease = await start();
    const before = await upstream();
    const own = { scope_user_id: anaId };
    const theirs = { approver_kind: "users", approver_user_ids: [benId] };
    // Her own rule asks her, the organization's asks Ben: two consents.
    await withRule(own, () =>
      withRule(theirs, async () => {
        expect(await call(lease, {}, tool())).toEqual({ status: "denied" });
      }),
    );
    // Reviewers in seats, whom one decision does not fill.
    const quorum = {
      version: 1,
      groups: [
        { seats: 2, selectors: [benId, s.victorId, s.samId].map((userId) => ({ kind: "user", userId })) },
      ],
    };
    await withRule({ approver_kind: "admins", quorum: JSON.stringify(quorum) }, async () => {
      expect(await call(lease, {}, tool())).toEqual({ status: "denied" });
    });
    expect(await upstream()).toBe(before);
    expect(await approvalsOf(lease.promptId)).toEqual([]);
    // Either of the first two alone is one decision.
    await withRule(own, async () => {
      const { response, id } = await asked(lease, {}, tool());
      expect((await get(ben, id)).status).toBe(404);
      await allow(ana, id);
      expect(await response).toMatchObject({ status: "ok" });
    });
  });
});

describe("what changes between the yes and the call", () => {
  /** The call path of a live lease with the app's approvals, and `between` run after the yes and before its use. */
  async function interposed(
    lease: BridgeLease,
    between: () => Promise<unknown>,
    asIf: (principal: WorkPromptPrincipal) => WorkPromptPrincipal = (principal) => principal,
  ) {
    const { core, workSession, approvals } = s.stack.built;
    /** The account of every request that leaves. */
    const sent: string[] = [];
    const answered: ConnectorCallOutcome = {
      kind: "answer",
      answer: { content: "Synthetic", truncated: false, isError: false },
      scopeRefused: false,
      sent: true,
      durationMs: 1,
    };
    const calls = {
      ...createConnectorCallService(core),
      execute: async ({ key }: Parameters<ConnectorCallService["execute"]>[0]) => {
        sent.push(key.accountId);
        return answered;
      },
    };
    const deps = { calls, perms: createPermissionService(core), approvals };
    const device = { organizationId: s.orgA, deviceId: host.deviceId, ownerUserId: s.victorId };
    const { entries, principal } = await core.db.withTenant(
      { organizationId: s.orgA, userId: anaId },
      async (tx) => {
        const principal = await workSession.resolveConnectorPrincipal(tx, device, lease);
        if (!principal) throw Error("The prompt may not act");
        return { principal, ...(await mintConnectorGrant(tx, principal, deps, [])) };
      },
    );
    expect(await requesterRules(core, principal)).toEqual([]);
    let decided = false;
    let resolved = 0;
    const run = runWorkConnectorCall(
      core,
      {
        ...deps,
        sessions: {
          ...workSession,
          resolveConnectorPrincipal: async (tx, ...rest) => {
            resolved++;
            // Outside the claim's own transaction, right before it looks at the turn.
            if (decided && resolved === 3) await between();
            const now = await workSession.resolveConnectorPrincipal(tx, ...rest);
            return now && decided ? asIf(now) : now;
          },
        },
      },
      {
        device,
        lease: { ...lease, requestId: randomUUID() },
        name: write(),
        arguments: { title: "Q3" },
        entries,
        check: async () => {},
        holdPlace: () => () => {},
        signal: new AbortController().signal,
      },
    );
    const { id } = await eventually(async () => (await approvalsOf(lease.promptId)).at(-1));
    decided = true;
    await allow(ana, id);
    return { response: await run, sent, id: id as string };
  }

  it("runs the stored call when nothing did", async () => {
    const lease = await start();
    const account = (await connectionRow(s, anaId, fixture().server.id)) as Json;
    const { response, sent } = await interposed(lease, async () => {});
    expect(response).toMatchObject({ status: "ok" });
    expect(sent).toEqual([account.id]);
  });

  it.each([
    [
      "the author moved the turn to plan mode",
      () =>
        query(
          "update app.work_prompts set permission_mode = 'plan' where status = 'running' and author_user_id = $1",
          [anaId],
        ),
      () => query("select 1", []),
      { status: "refused", code: "plan_mode" },
    ],
    [
      "the service was switched off",
      () => query("update app.mcp_servers set org_enabled = false where id = $1", [fixture().server.id]),
      () => query("update app.mcp_servers set org_enabled = true where id = $1", [fixture().server.id]),
      { status: "denied" },
    ],
    [
      "the account must be reconnected",
      () =>
        query("update app.connector_accounts set status = 'needs_reconnect' where owner_user_id = $1", [
          anaId,
        ]),
      () => query("update app.connector_accounts set status = 'connected' where owner_user_id = $1", [anaId]),
      { status: "refused", code: "needs_reconnect" },
    ],
    [
      "the account is not the author's any more",
      () =>
        query("update app.connector_accounts set owner_user_id = $2 where owner_user_id = $1", [
          anaId,
          benId,
        ]),
      () =>
        query("update app.connector_accounts set owner_user_id = $1 where owner_user_id = $2", [
          anaId,
          benId,
        ]),
      { status: "refused", code: "account_not_found" },
    ],
    [
      "the tool counts as one that only reads",
      () =>
        query(
          "update app.mcp_server_tools set read_only = true, destructive = false where name = 'create_record'",
          [],
        ),
      () =>
        query(
          "update app.mcp_server_tools set read_only = false, destructive = true where name = 'create_record'",
          [],
        ),
      { status: "denied" },
    ],
  ] as const)("sends nothing when %s", async (_, change, undo, expected) => {
    const lease = await start();
    try {
      const { response, sent, id } = await interposed(lease, change);
      expect(response).toMatchObject(expected);
      expect(sent).toEqual([]);
      expect(await rowsOf(lease.promptId)).toMatchObject([{ state: "refused", arguments_canonical: null }]);
      expect(
        await query("select status, consumed_at from app.approval_requests where id = $1", [id]),
      ).toEqual([{ status: "approved", consumed_at: null }]);
    } finally {
      await undo();
    }
  });

  describe("when another account of the author's would be picked by now", () => {
    /** Ana allows the call with account A. While it waits B becomes her default, and `also` happens to A. */
    async function swapped(also: (a: string) => Promise<unknown>) {
      const { server } = fixture();
      const a = (await connectionRow(s, anaId, server.id)) as Json;
      let b: Json | undefined;
      const lease = await start();
      try {
        const result = await interposed(lease, async () => {
          await query("update app.connector_accounts set is_default = false where id = $1", [a.id]);
          b = await insertConnectorAccount(s.su, {
            organization_id: s.orgA,
            server_id: server.id,
            custody: "member",
            owner_user_id: anaId,
            label: "Second account",
            is_default: true,
          });
          await also(a.id);
        });
        // Without the binding this is the one: a new call asks for B.
        const { core } = s.stack.built;
        const pick = await core.db.withTenant({ organizationId: s.orgA, userId: anaId }, (tx) =>
          resolveAccount(tx, {
            server: { id: server.id, accountChoice: "default" },
            userId: anaId,
            custodies: new Set(["member", "org"]),
            readers: { kind: "caller" },
            surface: "work_zone",
          }),
        );
        expect(pick).toMatchObject({ account: { accountId: b?.id } });
        return { ...result, a: a.id as string, rows: await rowsOf(lease.promptId) };
      } finally {
        await s.su.query("delete from app.connector_accounts where id = $1", [b?.id]);
        await query("update app.connector_accounts set owner_user_id = $2, is_default = true where id = $1", [
          a.id,
          anaId,
        ]);
      }
    }

    it("goes out with the account that was allowed", async () => {
      const { response, sent, a, rows } = await swapped(async () => {});
      expect(response).toMatchObject({ status: "ok" });
      expect(sent).toEqual([a]);
      expect(rows).toMatchObject([{ state: "ok", account_id: a }]);
    });

    it("sends nothing when the allowed one is gone", async () => {
      const { response, sent, a, rows } = await swapped((id) =>
        query("update app.connector_accounts set owner_user_id = $2 where id = $1", [id, benId]),
      );
      expect(response).toMatchObject({ status: "refused", code: "account_not_found" });
      expect(sent).toEqual([]);
      expect(rows).toMatchObject([{ state: "refused", account_id: a }]);
    });
  });

  it.each([
    ["device", { deviceId: randomUUID() }],
    ["person who asked", { requesterUserId: randomUUID() }],
    ["bot", { sponsorAgentId: randomUUID() }],
  ])("sends nothing when the turn is another %s's", async (_, other) => {
    const lease = await start();
    const { response, sent } = await interposed(
      lease,
      async () => {},
      (now) => ({ ...now, ...other }),
    );
    expect(response).toEqual({ status: "unavailable" });
    expect(sent).toEqual([]);
  });

  it("does not accept the yes of somebody who may not decide any more", async () => {
    const lease = await start();
    const rule = {
      tool_pattern: fixture().logicalTool("create_record"),
      approver_kind: "users",
      approver_user_ids: [benId],
    };
    let stop = () => {};
    const until = new Promise<void>((resolve) => {
      stop = resolve;
    });
    let ruled: Promise<unknown> = Promise.resolve();
    try {
      // Ana allowed it while she alone decided. The new rule names Ben.
      const { response, sent } = await interposed(lease, async () => {
        ruled = withRule(rule, () => until);
        await eventually(
          async () =>
            (await query("select 1 from app.tool_approval_policies where approver_user_ids = $1", [[benId]]))
              .length > 0,
        );
      });
      expect(response).toEqual({ status: "denied" });
      expect(sent).toEqual([]);
    } finally {
      stop();
      await ruled;
    }
  });

  it("uses a yes once", async () => {
    const lease = await start();
    const { response, sent, id } = await interposed(lease, async () => {});
    expect(response).toMatchObject({ status: "ok" });
    const { core, approvals } = s.stack.built;
    const [row] = await query("select action_hash from app.approval_requests where id = $1", [id]);
    const again = await core.db.withTenant({ organizationId: s.orgA, userId: anaId }, (tx) =>
      approvals.consumeGrant(tx, { id, kind: KIND, actionHash: row?.action_hash }),
    );
    expect(again).toEqual({ ok: false, code: "already_used" });
    expect(sent).toHaveLength(1);
  });
});

describe("the end of the turn while a call waits", () => {
  const usage = { inputTokens: 1, outputTokens: 1 };
  async function closed(lease: BridgeLease, id: string, before: number) {
    await eventually(async () => (await approvalsOf(lease.promptId))[0]?.status === "failed");
    await neverLeft(lease, before, "unavailable");
    expect((await approvalsOf(lease.promptId))[0]).toMatchObject({ result_code: "call_ended" });
    const late = await decide(ana, id, "approved");
    expect([403, 409]).toContain(late.status);
    expect(await upstream()).toBe(before);
    expect((await eventsOf(lease.sessionId)).at(-1)).toMatchObject({ state: "refused", approvalId: id });
  }

  it("closes the request when the prompt ends", async () => {
    const lease = await start();
    const before = await upstream();
    const { id } = await asked(lease);
    host.device.event(lease.sessionId, { type: "prompt.completed", promptId: lease.promptId, usage });
    await closed(lease, id, before);
  });

  it("closes it when the author stops the turn", async () => {
    const lease = await start();
    const before = await upstream();
    const { id } = await asked(lease);
    await ok(ana.request("POST", `/api/v1/work-sessions/${lease.sessionId}/interrupt`, {}));
    const command = await host.device.command("interrupt", lease.sessionId);
    host.device.ack(command.id);
    host.device.event(lease.sessionId, { type: "prompt.interrupted", promptId: lease.promptId });
    await closed(lease, id, before);
  });

  it("closes it when the link is lost", async () => {
    const { s: stack } = fixture();
    const other = await fixture().host({}, stack.victor, [anaId]);
    const { lease } = grantOf(await startBridgePrompt(s, other, ana));
    const before = await upstream();
    const pending = callBridgeTool(other.device, lease, write(), { title: "Q3 plan" });
    pending.catch(() => {});
    const { id } = await eventually(async () => (await approvalsOf(lease.promptId))[0]);
    await other.device.close();
    await closed(lease, id, before);
  });

  it("survives the author's own steer, and not another person's", async () => {
    const steered = async (author: TestClient) => {
      const lease = await start();
      const { response, id } = await asked(lease);
      const queued = await ok(
        (await workPromptIntent(author, lease.sessionId, { body: "Look again" })).send(),
      );
      await ok((await workPromptIntent(author, lease.sessionId, { steer: queued.id })).send());
      const command = await host.device.command("prompt", lease.sessionId);
      host.device.ack(command.id);
      host.device.event(lease.sessionId, {
        type: "prompt.steered",
        promptId: queued.id,
        intoPromptId: lease.promptId,
      });
      await eventually(
        async () =>
          (await query("select status from app.work_prompts where id = $1", [queued.id]))[0]?.status ===
          "running",
      );
      return { lease, response, id };
    };
    const own = await steered(ana);
    expect((await approvalsOf(own.lease.promptId))[0]?.status).toBe("pending");
    await allow(ana, own.id);
    expect(await own.response).toMatchObject({ status: "ok" });

    const before = await upstream();
    const other = await steered(ben);
    await closed(other.lease, other.id, before);
  });

  it("goes on while the session waits for a native approval", async () => {
    const lease = await start();
    const { response, id } = await asked(lease);
    await query("update app.work_sessions set status = 'waiting_approval' where id = $1", [lease.sessionId]);
    await allow(ana, id);
    expect(await response).toMatchObject({ status: "ok" });
  });
});

describe("things that happen at once", () => {
  it("lets one of two deciders win, and runs the call once", async () => {
    const lease = await start();
    const rule = {
      tool_pattern: fixture().logicalTool("create_record"),
      approver_kind: "users",
      approver_user_ids: [benId, anaId],
    };
    await withRule(rule, async () => {
      const before = await upstream();
      const yes = await asked(lease);
      const both = await Promise.all([decide(ana, yes.id, "approved"), decide(ben, yes.id, "approved")]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await yes.response).toMatchObject({ status: "ok" });
      expect(await upstream()).toBe(before + 1);
      // A yes and a no: whichever came first stands, and the call follows it.
      const split = await asked(lease);
      const [allowed, refused] = await Promise.all([
        decide(ana, split.id, "approved"),
        decide(ben, split.id, "denied"),
      ]);
      expect([allowed.status, refused.status].sort()).toEqual([200, 409]);
      expect(await split.response).toMatchObject(
        allowed.status === 200 ? { status: "ok" } : { code: "approval_denied" },
      );
      expect(await upstream()).toBe(before + (allowed.status === 200 ? 2 : 1));
    });
  });

  it("agrees with itself when a yes races the end of the time", async () => {
    const lease = await start();
    for (const delay of [0, 40, 80]) {
      const before = await upstream();
      const { response, id } = await asked(lease);
      await query(
        "update app.approval_requests set expires_at = clock_timestamp() + make_interval(secs => 0.06) where id = $1",
        [id],
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      const { status } = await decide(ana, id, "approved");
      const answer = await response;
      const [row] = await approvalsOf(lease.promptId).then((all) => all.filter((r) => r.id === id));
      // It ran exactly when its grant was used, and otherwise the time was over.
      const ran = (await upstream()) - before;
      expect(ran).toBe(row?.consumed_at ? 1 : 0);
      expect(answer).toMatchObject(ran ? { status: "ok" } : { status: "refused", code: "approval_expired" });
      if (status !== 200) expect(ran).toBe(0);
    }
  });

  it("does not ask twice for a request id that comes again", async () => {
    const lease = await start();
    const { core, workSession, approvals } = s.stack.built;
    const deps = { calls: createConnectorCallService(core), perms: createPermissionService(core), approvals };
    const device = { organizationId: s.orgA, deviceId: host.deviceId, ownerUserId: s.victorId };
    const { entries } = await core.db.withTenant({ organizationId: s.orgA, userId: anaId }, async (tx) => {
      const principal = await workSession.resolveConnectorPrincipal(tx, device, lease);
      if (!principal) throw Error("The prompt may not act");
      return mintConnectorGrant(tx, principal, deps, []);
    });
    const requestId = randomUUID();
    const send = (title: string) =>
      runWorkConnectorCall(
        core,
        { ...deps, sessions: workSession },
        {
          device,
          lease: { ...lease, requestId },
          name: write(),
          arguments: { title },
          entries,
          check: async () => {},
          holdPlace: () => () => {},
          signal: new AbortController().signal,
        },
      );
    const before = await upstream();
    const first = send("Q3 plan");
    const { id } = await eventually(async () => (await approvalsOf(lease.promptId))[0]);
    // The other link answers what it knows, without waiting for the person.
    expect(await send("Another plan")).toEqual({ status: "unknown" });
    await allow(ana, id);
    expect(await first).toMatchObject({ status: "ok" });
    expect(await send("Q3 plan")).toEqual({ status: "unknown" });
    expect(await upstream()).toBe(before + 1);
    expect(await approvalsOf(lease.promptId)).toHaveLength(1);
    expect(await rowsOf(lease.promptId)).toHaveLength(1);
  });
});

describe("how many calls may wait", () => {
  const { waitingPerPrompt, waitingPerDevice, inflight } = CONNECTOR_BRIDGE_LIMITS;
  /** Sends a call without waiting for its answer. */
  const send = (lease: BridgeLease) => {
    const requestId = randomUUID();
    host.device.send({
      type: "connector.call",
      ...lease,
      requestId,
      name: write(),
      arguments: { title: requestId },
    });
    return requestId;
  };
  const answered = () =>
    host.frames.flatMap((f): [string, ConnectorCallResponse][] => {
      const frame = ConnectorResultFrame.safeParse(JSON.parse(f));
      return frame.success ? [[frame.data.requestId, frame.data.response]] : [];
    });
  const answerTo = (id: string) => answered().find(([of]) => of === id)?.[1];

  it("keeps the numbers of the contract apart", () => {
    // One call of a prompt stays free for a tool that asks nobody.
    expect(waitingPerPrompt).toBeLessThan(inflight);
    // Calls of 24 connections on the device's control socket.
    expect(waitingPerDevice).toBeLessThanOrEqual(12);
  });

  it("refuses one more of a prompt before anybody is asked, and gives the place back", async () => {
    const lease = await start();
    const before = await upstream();
    const sent = Array.from({ length: waitingPerPrompt + 1 }, () => send(lease));
    const refused = await eventually(async () => sent.find((id) => answerTo(id)));
    expect(answerTo(refused)).toMatchObject({
      status: "refused",
      code: "cap_reached",
      message: expect.stringContaining("already wait for a person"),
    });
    await eventually(async () => (await approvalsOf(lease.promptId)).length === waitingPerPrompt);
    expect(sent.filter((id) => answerTo(id))).toHaveLength(1);
    // A tool that asks nobody still answers.
    expect(await call(lease, {}, fixture().tool())).toMatchObject({ status: "ok" });
    const [first] = await approvalsOf(lease.promptId);
    await decide(ana, first?.id, "denied");
    await eventually(async () => sent.filter((id) => answerTo(id)).length === 2);
    const next = await asked(lease);
    expect(await upstream()).toBe(before + 1);
    for (const { id } of (await approvalsOf(lease.promptId)).filter((r) => r.status === "pending"))
      await decide(ana, id, "denied");
    expect(await next.response).toMatchObject({ code: "approval_denied" });
  });

  it("refuses one more of a device, whatever sessions the calls are of", async () => {
    const leases: BridgeLease[] = [];
    for (let i = 0; i < Math.ceil((waitingPerDevice + 1) / waitingPerPrompt); i++) leases.push(await start());
    const sent = leases.flatMap((lease) => Array.from({ length: waitingPerPrompt }, () => send(lease)));
    const over = sent.length - waitingPerDevice;
    expect(over).toBeGreaterThan(0);
    await eventually(async () => sent.filter((id) => answerTo(id)).length === over);
    for (const id of sent) if (answerTo(id)) expect(answerTo(id)).toMatchObject({ code: "cap_reached" });
    const waiting = async () =>
      (await Promise.all(leases.map((l) => approvalsOf(l.promptId))))
        .flat()
        .filter((r) => r.status === "pending");
    await eventually(async () => (await waiting()).length === waitingPerDevice);
    // The end of a turn gives its places back too.
    const [first] = leases as [BridgeLease, ...BridgeLease[]];
    host.device.event(first.sessionId, {
      type: "prompt.completed",
      promptId: first.promptId,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    await eventually(async () => (await waiting()).length < waitingPerDevice);
    const next = await asked(await start());
    for (const { id } of [...(await waiting()), { id: next.id }]) await decide(ana, id, "denied");
    expect(await next.response).toMatchObject({ code: "approval_denied" });
  }, 60_000);
});

describe("the review's way to the session", () => {
  it("is there for whoever reads it, before and after the answer, by ids of the server", async () => {
    const lease = await start();
    await withRule(
      {
        tool_pattern: fixture().logicalTool("create_record"),
        approver_kind: "users",
        approver_user_ids: [benId],
      },
      async () => {
        const { response, approval, id } = await asked(lease);
        const call = {
          sessionId: lease.sessionId,
          promptId: lease.promptId,
          callId: approval.resource_id,
          runtime: "claude-code",
          author: { id: anaId, name: "Ana Prieto" },
        };
        const seen = async (who: TestClient) => ApprovalDetail.parse(await ok(get(who, id))).view;
        for (const who of [ana, ben]) expect(await seen(who)).toMatchObject({ call });
        await allow(ben, id);
        await response;
        for (const who of [ana, ben]) expect(await seen(who)).toMatchObject({ fields: [], call });
      },
    );
  });

  it("is gone with the session: its author still finds the request, and nothing of what or where", async () => {
    await connectBridgeAccount(s, ben, fixture().server.id);
    const sessionId = await startSession(ana, host.device, host.projectId);
    await setAudience(ana, sessionId, { kind: "people", userIds: [benId] });
    const { lease } = grantOf(await startBridgePrompt(s, host, ben, sessionId));
    const { response, id } = await asked(lease);
    expect(await ok(get(ben, id))).toMatchObject({ view: { call: { sessionId } } });
    await setAudience(ana, sessionId, { kind: "owner" });
    const { view } = ApprovalDetail.parse(await ok(get(ben, id)));
    expect(view).toEqual({ type: "fields", title: "This call is no longer available", fields: [] });
    expect(JSON.stringify(await ok(get(ben, id)))).not.toContain(sessionId);
    await query("update app.approval_requests set expires_at = clock_timestamp() where id = $1", [id]);
    await response;
  });
});
