import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  approvalRow,
  callFor,
  clearRequests,
  clearRules,
  type Fixture,
  ok,
  requiredId,
  SAFE,
  type SeededTurn,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
  TOOL,
} from "../../testing-tool-approvals";
import { bindSubagentApprovalTurn } from "../approval";

const SEND = `${SAFE}__send_email`;
let f: Fixture;
beforeAll(async () => {
  f = await startToolApprovalFixture();
  for (const name of ["write_note", "send_email", "delete_note", "share_file", "publish_post"]) {
    await f.su.query(
      "insert into app.mcp_server_tools (organization_id, server_id, name, openclaw_name) values ($1,$2,$3,$4)",
      [f.orgA, f.notesId, name, `${SAFE}__${name}`],
    );
  }
}, 120000);
afterAll(() => stopToolApprovalFixture(f));
beforeEach(async () => {
  await clearRequests(f);
  await f.su.query(
    "update app.bot_tasks set status='done',outcome='done',finished_at=now() where organization_id=$1 and finished_at is null",
    [f.orgA],
  );
  await clearRules(f);
  await f.su.query("update app.agents set scope='team',owner_user_id=null where id=$1", [f.keeperId]);
  await f.su.query("update app.mcp_servers set org_enabled=true, personal_allowed=true where id=$1", [
    f.notesId,
  ]);
});
async function offer(tool = TOOL) {
  const id = await setRule(f, { mode: "always", pattern: tool });
  await f.su.query(
    "update app.tool_approval_policies set reusable_scopes=ARRAY['task','hour','always'] where id=$1",
    [id],
  );
  return id;
}
async function decision(id: string, scope: string) {
  return f.sam.request("POST", `/api/v1/approvals/${id}/decision`, {
    outcome: "approved",
    scope,
    actionHash: (await approvalRow(f, id)).action_hash,
  });
}
async function taskFor(t: SeededTurn) {
  const { rows } = await f.su.query(
    `insert into app.bot_tasks(organization_id,agent_id,conversation_id,requester_user_id,started_event_id,current_event_id,goal,max_turns,deadline_at)
  values ($1,$2,$3,$4,$5,$5,'Test duration',10,now()+interval '1 hour') returning id`,
    [f.orgA, t.agentId, t.conversationId, t.userId, t.eventId],
  );
  const id = String(rows[0].id);
  await f.su.query("update app.agent_turns set task_id=$1 where event_id=$2", [id, t.eventId]);
  return id;
}
async function scopes(id: string) {
  return (await ok(f.sam.request("GET", `/api/v1/approvals/${id}`))).reusableScopes ?? [];
}
const args = { text: "Record it" };

describe("explicit duration", () => {
  it("uses only the selected account epoch for a named connection, even with a different default", async () => {
    await offer();
    const first = await seedTurn(f);
    const secondary = randomUUID();
    const primary = randomUUID();
    await f.su.query("update app.mcp_servers set auth_mode='per_member_oauth' where id=$1", [f.notesId]);
    try {
      for (const id of [primary, secondary]) {
        const secret = randomUUID();
        await f.su.query(
          "insert into app.secrets (id,organization_id,name,kind,ciphertext,iv,tag) values ($1,$2,'test','connector_credential','c','i','t')",
          [secret, f.orgA],
        );
        await f.su.query(
          "insert into app.connector_connections (id,organization_id,user_id,server_id,secret_id,status,label,label_key,is_default) values ($1,$2,$3,$4,$5,'connected',$6,$6,$7)",
          [
            id,
            f.orgA,
            first.userId,
            f.notesId,
            secret,
            id === primary ? "primary" : "secondary",
            id === primary,
          ],
        );
      }
      const selection = { connectionId: secondary, defaultAccount: false };
      const approval = requiredId(await callFor(f, first, args, selection));
      expect(await scopes(approval)).toEqual(["hour", "always"]);
      expect((await decision(approval, "hour")).status).toBe(200);
      expect(await callFor(f, await seedTurn(f), args, selection)).toEqual({
        kind: "grant",
        approvalId: approval,
      });
      expect(
        await callFor(f, await seedTurn(f), args, { connectionId: primary, defaultAccount: true }),
      ).toMatchObject({ kind: "required" });
      const reconnect = (id: string) =>
        f.su.query(
          "update app.connector_connections set connected_at=connected_at+interval '1 hour' where id=$1",
          [id],
        );
      await reconnect(primary);
      expect(await callFor(f, await seedTurn(f), args, selection)).toMatchObject({
        kind: "consent",
        approvalId: approval,
      });
      await reconnect(secondary);
      expect(await callFor(f, await seedTurn(f), args, selection)).toMatchObject({ kind: "required" });
    } finally {
      await f.su.query("update app.mcp_servers set auth_mode='org_secret' where id=$1", [f.notesId]);
    }
  });

  it.each([false, true])(
    "asks again on a fresh turn immediately after revocation (used=%s)",
    async (used) => {
      await offer();
      const approval = requiredId(await callFor(f, await seedTurn(f), args));
      expect((await decision(approval, "hour")).status).toBe(200);
      if (used) expect((await callFor(f, await seedTurn(f), args)).kind).toBe("grant");
      const { items } = await ok(f.sam.request("GET", "/api/v1/me/approval-consents"));
      expect((await f.sam.request("DELETE", `/api/v1/me/approval-consents/${items[0].id}`)).status).toBe(204);
      const next = requiredId(await callFor(f, await seedTurn(f), args));
      expect(next).not.toBe(approval);
    },
  );
  it("rejects a high-confidence secret without storing an action or posting a card", async () => {
    await offer();
    const turn = await seedTurn(f);
    const result = await callFor(f, turn, { text: `API_KEY=${randomUUID()}` });
    expect(result).toEqual({ kind: "refused", reason: "arguments_invalid" });
    const { rows } = await f.su.query(
      "select (select count(*)::int from app.tool_call_approvals where event_id=$1) as actions, (select count(*)::int from app.approval_requests where event_id=$1) as requests",
      [turn.eventId],
    );
    expect(rows[0]).toEqual({ actions: 0, requests: 0 });
  });
  it("keeps the same live scope checks for a decision on the exact chat card", async () => {
    await offer();
    const id = requiredId(await callFor(f, await seedTurn(f), args));
    const row = await approvalRow(f, id);
    const act = (scope: string) =>
      f.sam.request("POST", `/api/v1/cards/${row.card_message_id}/decision`, {
        outcome: "approved",
        actionHash: row.action_hash,
        scope,
      });
    expect((await act("task")).status).toBe(409);
    expect((await act("hour")).status).toBe(200);
    expect((await ok(f.sam.request("GET", "/api/v1/me/approval-consents"))).items).toMatchObject([
      { approvalId: id, scope: "hour" },
    ]);
  });
  it("limits every use to the actor, exact action and rule version, then allows owner revocation", async () => {
    const id = await offer();
    const first = await seedTurn(f);
    const approval = requiredId(await callFor(f, first, args));
    expect(await scopes(approval)).toEqual(["hour", "always"]);
    expect((await decision(approval, "task")).status).toBe(409);
    expect((await decision(approval, "hour")).status).toBe(200);
    expect(await callFor(f, await seedTurn(f), args)).toEqual({ kind: "grant", approvalId: approval });
    expect(await callFor(f, await seedTurn(f), args)).toMatchObject({
      kind: "consent",
      approvalId: approval,
      scope: "hour",
    });
    expect(await callFor(f, await seedTurn(f), { text: "Altered" })).toMatchObject({ kind: "required" });
    expect((await callFor(f, await seedTurn(f, { tainted: true }), args)).kind).not.toBe("consent");
    expect((await callFor(f, first, args, { organizationId: f.orgB })).kind).toBe("refused");
    const { items } = await ok(f.sam.request("GET", "/api/v1/me/approval-consents"));
    expect(items).toMatchObject([{ approvalId: approval, tool: TOOL, scope: "hour" }]);
    expect((await ok(f.victor.request("GET", "/api/v1/me/approval-consents"))).items).toEqual([]);
    const url = `/api/v1/me/approval-consents/${items[0].id}`;
    for (const client of [f.eve, f.victor]) expect((await client.request("DELETE", url)).status).toBe(404);
    await f.su.query("update app.tool_approval_policies set version=version+1 where id=$1", [id]);
    expect((await callFor(f, await seedTurn(f), args)).kind).not.toBe("consent");
    expect((await f.sam.request("DELETE", url)).status).toBe(204);
    expect((await ok(f.sam.request("GET", "/api/v1/me/approval-consents"))).items).toEqual([]);
  });
  it("never treats missing consent, a second tighter rule, sensitive data or an outside turn as opt-in", async () => {
    const id = await setRule(f, { mode: "always" });
    const approval = requiredId(await callFor(f, await seedTurn(f), args));
    expect((await decision(approval, "always")).status).toBe(409);
    await f.su.query("update app.tool_approval_policies set reusable_scopes=ARRAY['hour'] where id=$1", [id]);
    expect(await scopes(approval)).toEqual([]);
    for (const [input, tainted] of [
      [{ token: "hidden" }, false],
      [{ text: "outside" }, true],
    ] as const) {
      const req = requiredId(await callFor(f, await seedTurn(f, { tainted }), input));
      expect(await scopes(req)).toEqual([]);
      expect((await decision(req, "hour")).status).toBe(409);
    }
    await f.su.query(
      "insert into app.tool_approval_policies (organization_id,scope_unit_id,tool_pattern,mode,approver_kind,approver_user_ids,created_by,updated_by) values($1,$2,$3,'always','requester','{}',$4,$4)",
      [f.orgA, f.sales, TOOL, f.victorId],
    );
    const other = requiredId(await callFor(f, await seedTurn(f), { text: "Tighter" }));
    expect(await scopes(other)).toEqual([]);
  });
  it("requires one explicit decision for a new recipient and refuses stale grants when the source changes", async () => {
    await offer(SEND);
    const to = { to: "new@example.test", text: "hello" };
    const approval = requiredId(await callFor(f, await seedTurn(f), to, { tool: SEND }));
    expect(await scopes(approval)).toEqual([]);
    expect((await decision(approval, "hour")).status).toBe(409);
    expect((await decision(approval, "once")).status).toBe(200);
    await f.su.query("update app.mcp_servers set url='https://replacement.example.test/mcp' where id=$1", [
      f.notesId,
    ]);
    expect((await callFor(f, await seedTurn(f), to, { tool: SEND })).kind).not.toBe("grant");
  });
  it("allows only the same live task and never an unrelated or tainted task", async () => {
    await offer();
    const turn = await seedTurn(f);
    const task = await taskFor(turn);
    const approval = requiredId(await callFor(f, turn, args));
    expect(await scopes(approval)).toEqual(["task", "hour", "always"]);
    expect((await decision(approval, "task")).status).toBe(200);
    expect((await callFor(f, await seedTurn(f), args)).kind).not.toBe("grant");
    expect(await callFor(f, turn, args)).toMatchObject({ kind: "grant" });
    expect(await callFor(f, turn, args)).toMatchObject({ kind: "consent", scope: "task" });
    await f.su.query("update app.bot_tasks set tainted=true where id=$1", [task]);
    expect((await callFor(f, turn, args)).kind).not.toBe("consent");
  });
  it("persists policy durations through the authorized versioned routes", async () => {
    const p = await ok(
      f.victor.request("POST", "/api/v1/tool-approval-policies", {
        scopeUnitId: null,
        toolPattern: TOOL,
        mode: "always",
        approverKind: "requester",
        reusableScopes: ["hour"],
      }),
      201,
    );
    expect(p.reusableScopes).toEqual(["hour"]);
    const next = await ok(
      f.victor.request("PATCH", `/api/v1/tool-approval-policies/${p.id}`, {
        expectedVersion: p.version,
        reusableScopes: ["always", "task"],
      }),
    );
    expect(next.reusableScopes).toEqual(["always", "task"]);
  });
});

describe("private defaults and parent lineage", () => {
  it("does not give admins the personal decision or its arguments under a clean when-tainted rule", async () => {
    await f.su.query("update app.agents set scope='personal', owner_user_id=$1 where id=$2", [
      f.samId,
      f.keeperId,
    ]);
    await setRule(f, { mode: "when_tainted", pattern: SEND, approverKind: "admins" });
    const id = requiredId(await callFor(f, await seedTurn(f), { to: "private" }, { tool: SEND }));
    expect((await f.victor.request("GET", `/api/v1/approvals/${id}`)).status).toBe(404);
    expect((await decision(id, "once")).status).toBe(200);
  });
  it("asks on all four personal actions, keeps unflagged reads unchanged and honors the admin decider", async () => {
    await f.su.query("update app.agents set scope='personal', owner_user_id=$1 where id=$2", [
      f.samId,
      f.keeperId,
    ]);
    const t = await seedTurn(f);
    for (const name of ["send_email", "delete_note", "share_file", "publish_post"]) {
      expect(await callFor(f, t, { to: "someone" }, { tool: `${SAFE}__${name}` })).toMatchObject({
        kind: "required",
      });
    }
    expect(await callFor(f, t, null)).toEqual({ kind: "none" });
    await setRule(f, { mode: "always", pattern: SEND, approverKind: "admins" });
    const req = requiredId(await callFor(f, t, { to: "different" }, { tool: SEND }));
    expect((await decision(req, "once")).status).toBe(403);
  });
  it("keeps the named connector settings owner-only, versioned and subordinate to every applicable rule", async () => {
    await f.su.query("update app.agents set scope='personal', owner_user_id=$1 where id=$2", [
      f.samId,
      f.keeperId,
    ]);
    const url = `/api/v1/agents/${f.keeperId}/connectors/${f.notesId}`;
    const sheet = await ok(f.sam.request("GET", `${url}/setup`));
    expect(sheet.preferences).toContainEqual(
      expect.objectContaining({ tool: SEND, asksByDefault: true, mayAllow: true, version: 0 }),
    );
    const repeats = await ok(
      f.sam.request("PUT", `${url}/approval`, { tool: SEND, preference: "allow", version: 0 }),
    );
    expect(repeats.preferences).toContainEqual(expect.objectContaining({ tool: SEND, preference: "allow" }));
    expect(repeats.rules.always).not.toContain(SEND);
    const firstSend = requiredId(
      await callFor(f, await seedTurn(f), { to: "new@example.test", text: "Hi" }, { tool: SEND }),
    );
    expect(await scopes(firstSend)).toEqual([]);
    const change = { tool: TOOL, preference: "ask", version: 0 };
    expect((await f.victor.request("PUT", `${url}/approval`, change)).status).toBe(404);
    expect((await f.eve.request("PUT", `${url}/approval`, change)).status).toBe(404);
    const saved = await ok(f.sam.request("PUT", `${url}/approval`, change));
    expect(saved.preferences).toContainEqual(expect.objectContaining({ ...change, version: 1 }));
    expect((await f.sam.request("PUT", `${url}/approval`, change)).status).toBe(409);
    const id = requiredId(await callFor(f, await seedTurn(f), args));
    expect(await scopes(id)).toEqual([]);
    expect(
      (
        await f.sam.request("PUT", `${url}/approval`, {
          tool: `${SAFE}__delete_note`,
          preference: "allow",
          version: 0,
        })
      ).status,
    ).toBe(403);
    await setRule(f, { mode: "always", pattern: SEND });
    expect(
      (await f.sam.request("PUT", `${url}/approval`, { tool: SEND, preference: "allow", version: 1 })).status,
    ).toBe(403);
  });
  it("binds the parent's actual message to the child and rejects absent, foreign and nested parents", async () => {
    await offer();
    const parent = await seedTurn(f);
    const task = await taskFor(parent);
    const child = await seedTurn(f);
    const subagent = { id: randomUUID(), name: "Draft reviewer" };
    const bind = (eventId: string, parentEventId: string, userId = f.samId) =>
      f.stack.built.core.db.withTenant({ organizationId: f.orgA, userId }, (tx) =>
        bindSubagentApprovalTurn(tx, { eventId, parentEventId, subagent }),
      );
    await expect(bind(child.eventId, parent.eventId)).rejects.toThrow();
    await f.su.query("update app.agent_turns set task_id=$1 where event_id=$2", [task, child.eventId]);
    await expect(bind(child.eventId, parent.eventId, f.victorId)).rejects.toThrow();
    await bind(child.eventId, parent.eventId);
    await expect(bind(parent.eventId, child.eventId)).rejects.toThrow();
    const req = requiredId(await callFor(f, child, args));
    const detail = await ok(f.sam.request("GET", `/api/v1/approvals/${req}`));
    expect(detail.subagent).toEqual(subagent);
    const { rows } = await f.su.query(
      "select m.conversation_id,c.title from app.messages m join app.message_cards c on c.message_id=m.id join app.approval_requests r on r.card_message_id=m.id where r.id=$1",
      [req],
    );
    expect(rows[0].conversation_id).toBe(parent.conversationId);
    expect(rows[0].title).toBe("Draft reviewer · Run write_note on Notes");
    expect(requiredId(await callFor(f, parent, args))).not.toBe(req);
  });
});
