import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CELL_TOKEN,
  type Fixture,
  ok,
  SAFE,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
  TOOL,
} from "../../testing-tool-approvals";
import { scheduledChoices } from "../tool-approval";
import { tickOnce } from "./runner";

let f: Fixture;
const REMOVE = `${SAFE}__delete_note`;
const trigger = { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "UTC" } };
const target = { kind: "dm" };
const body = () => ({
  name: "Daily notes",
  agentId: f.keeperId,
  instructions: "Record the morning notes.",
  trigger,
  target,
  preapprovedTools: [TOOL],
});
const options = () => `/api/v1/automations/tool-choices?agentId=${f.keeperId}`;
beforeAll(async () => {
  f = await startToolApprovalFixture();
  for (const tool of [TOOL, REMOVE]) {
    await f.su.query(
      "insert into app.mcp_server_tools (organization_id,server_id,name,openclaw_name) values ($1,$2,$3,$4)",
      [f.orgA, f.notesId, tool.slice(SAFE.length + 2), tool],
    );
  }
  await ok(
    f.victor.request("PATCH", `/api/v1/agents/${f.keeperId}/capabilities`, {
      tools: [TOOL, REMOVE].map((tool) => ({ sourceKind: "mcp", sourceId: f.notesId, tool })),
    }),
  );
  const id = await setRule(f, { mode: "always" });
  await f.su.query("update app.tool_approval_policies set reusable_scopes=ARRAY['task'] where id=$1", [id]);
}, 150000);
afterAll(() => stopToolApprovalFixture(f));

async function fire(id: string, manual: boolean) {
  if (manual) await ok(f.sam.request("POST", `/api/v1/automations/${id}/run`), 202);
  else {
    await f.su.query("update app.automations set next_run_at=now()-interval '30 seconds' where id=$1", [id]);
    await tickOnce(f.stack.built.core);
  }
  await f.stack.built.core.jobs.drain("automation.fire");
  const { rows } = await f.su.query(
    "select * from app.automation_runs where automation_id=$1 order by created_at desc limit 1",
    [id],
  );
  expect(rows[0]).toMatchObject({ trigger: manual ? "manual" : "schedule", status: "delivered" });
  return String(rows[0].agent_event_id);
}
async function claim(eventId: string, args: Record<string, unknown>) {
  const res = await fetch(`${f.stack.baseUrl}/agent-channel/v1/tool-calls`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({
      eventId,
      agentId: f.keeperId,
      tool: TOOL,
      toolCallId: randomUUID(),
      arguments: args,
    }),
  });
  return { status: res.status, body: await res.json() };
}

describe("a named human choice on a schedule", () => {
  it("lists only offered safe tools, refuses other tenants, wildcard names, deletion, inbound actions and bot proposals", async () => {
    expect((await ok(f.sam.request("GET", options()))).tools).toEqual([{ tool: TOOL, connector: "Notes" }]);
    expect((await f.eve.request("GET", options())).status).toBe(404);
    for (const malformed of [
      { preapprovedTools: [REMOVE] },
      { preapprovedTools: [`${SAFE}__*`] },
      { preapprovedTools: [`${SAFE}__read_note`] },
      { trigger: { kind: "webhook" }, inbound: { action: "post" } },
      { fromApprovalId: randomUUID() },
    ]) {
      const res = await f.sam.request("POST", "/api/v1/automations", { ...body(), ...malformed });
      expect(res.status).toBe(400);
    }
    expect((await f.su.query("select count(*)::int as n from app.automation_tool_consents")).rows[0].n).toBe(
      0,
    );
  });
  it("reads one connector and the live policies once for an entire tool list", async () => {
    const names = ["read_notes", "list_notes", "add_task", "get_task", "write_draft", "edit_record"];
    await f.su.query(
      "insert into app.mcp_server_tools (organization_id,server_id,name,openclaw_name) select $1,$2,n,$3||n from unnest($4::text[]) n",
      [f.orgA, f.notesId, `${SAFE}__`, names],
    );
    const all = [TOOL, ...names.map((name) => `${SAFE}__${name}`)];
    const ctx = { organizationId: f.orgA, userId: f.samId };
    await f.stack.built.core.db.withTenant(ctx, async (tx) => {
      // Count query builders without replacing any PostgreSQL execution.
      const reads = vi.spyOn(tx, "select");
      try {
        const subject = { userId: f.samId, agentId: f.keeperId };
        const one = await scheduledChoices(tx, subject, [TOOL]);
        const count = reads.mock.calls.length;
        reads.mockClear();
        const batch = await scheduledChoices(tx, subject, all);
        expect(batch).toHaveLength(all.length);
        expect(batch.find((candidate) => candidate.tool === TOOL)).toEqual(one[0]);
        expect(reads.mock.calls.length).toBe(count);
      } finally {
        reads.mockRestore();
      }
    });
  });
  it("runs both real triggers and audits a single selected tool, preserving outside-content restrictions", async () => {
    const { automation } = await ok(f.sam.request("POST", "/api/v1/automations", body()), 201);
    expect(automation.preapprovedTools).toEqual([TOOL]);
    expect(
      (await ok(f.victor.request("GET", `/api/v1/automations/${automation.id}`))).preapprovedTools,
    ).toBeUndefined();
    for (const manual of [true, false]) {
      const eventId = await fire(automation.id, manual);
      const result = await claim(eventId, { text: manual ? "manual" : "clock" });
      expect(result.body).toMatchObject({ allowed: true });
      await f.su.query("update app.agent_turns set tainted=true where event_id=$1", [eventId]);
      expect((await claim(eventId, { text: "outside" })).body).toMatchObject({ allowed: false });
    }
    const { rows } = await f.su.query(
      "select count(*)::int as n from app.audit_events where metadata->>'consentAutomationId'=$1",
      [automation.id],
    );
    expect(rows[0].n).toBe(2);
    const updated = await ok(
      f.sam.request("PATCH", `/api/v1/automations/${automation.id}`, {
        expectedVersion: automation.version,
        instructions: "A different task.",
      }),
    );
    expect(updated.preapprovedTools ?? []).toEqual([]);
    expect((await claim(await fire(automation.id, true), { text: "different" })).body).toMatchObject({
      allowed: false,
    });
  }, 90000);
  it("rejects stale account and policy bindings after selection", async () => {
    const { automation } = await ok(f.sam.request("POST", "/api/v1/automations", body()), 201);
    const event = await fire(automation.id, true);
    await f.su.query("update app.mcp_servers set url='https://changed.example.test/mcp' where id=$1", [
      f.notesId,
    ]);
    expect((await claim(event, { text: "changed" })).body).toMatchObject({ allowed: false });
    await f.su.query(
      "update app.tool_approval_policies set version=version+1,reusable_scopes='{}' where organization_id=$1",
      [f.orgA],
    );
    expect((await ok(f.sam.request("GET", options()))).tools).toEqual([]);
    expect((await f.sam.request("POST", "/api/v1/automations", body())).status).toBe(400);
  });
});
