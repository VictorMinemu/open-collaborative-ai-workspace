import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import {
  approvalRow,
  callFor,
  clearRequests,
  decideAs,
  type Fixture,
  ok,
  requiredId,
  SAFE,
  seedTurn,
  setRule,
  startToolApprovalFixture,
  stopToolApprovalFixture,
  TOOL,
} from "../../testing-tool-approvals";

let f: Fixture;
const SEND = `${SAFE}__send_email`;
const STATS = "/api/v1/approval-statistics";
const OWNER = "/api/v1/me/approval-reliability";
beforeAll(async () => {
  f = await startToolApprovalFixture();
  await f.su.query("update app.agents set scope='personal',owner_user_id=$1 where id=$2", [
    f.samId,
    f.keeperId,
  ]);
  await f.su.query("update app.mcp_servers set personal_allowed=true where id=$1", [f.notesId]);
  for (const tool of [TOOL, SEND])
    await f.su.query(
      "insert into app.mcp_server_tools (organization_id,server_id,name,openclaw_name) values ($1,$2,$3,$4)",
      [f.orgA, f.notesId, tool.slice(SAFE.length + 2), tool],
    );
}, 150000);
afterAll(() => stopToolApprovalFixture(f));
beforeEach(async () => {
  await clearRequests(f);
  const id = await setRule(f, { mode: "always", pattern: `${SAFE}__*` });
  await f.su.query("update app.tool_approval_policies set reusable_scopes=ARRAY['hour'] where id=$1", [id]);
});

async function proposal(tool = TOOL, args: Record<string, unknown> = { text: randomUUID() }) {
  return requiredId(await callFor(f, await seedTurn(f), args, { tool }));
}
async function outcome(
  status: "ok" | "error" | "denied" | "unused",
  tool = TOOL,
  args: Record<string, unknown> = { text: randomUUID() },
) {
  const id = await proposal(tool, args);
  await ok(decideAs(f, f.sam, id, status === "denied" ? "denied" : "approved"));
  const row = await approvalRow(f, id);
  if (status === "ok" || status === "error") {
    const turn = await seedTurn(f);
    expect(await callFor(f, turn, args, { tool })).toEqual({ kind: "grant", approvalId: id });
    await f.su.query(
      `insert into app.agent_tool_calls
      (organization_id,event_id,agent_id,user_id,tool,source_kind,source_id,decision,status,approval_id,completed_at)
      values ($1,$2,$3,$4,$5,'mcp',$6,'allowed',$7,$8,now())`,
      [f.orgA, turn.eventId, f.keeperId, f.samId, tool, f.notesId, status, id],
    );
  }
  return { id, hash: row.action_hash as string, cardId: row.card_message_id as string };
}
const feedback = (id: string) => `/api/v1/approvals/${id}/feedback`;
const detail = (id: string) => ok(f.sam.request("GET", `/api/v1/approvals/${id}`));
const thumb = (id: string, emoji: string) =>
  ok(f.sam.request("PUT", `/api/v1/messages/${id}/reactions/${encodeURIComponent(emoji)}`));
it("reports only the owner's successful unedited decisions and binds reports to the approved action", async () => {
  const positive = await outcome("ok");
  await thumb(positive.cardId, "👍");
  const negative = await outcome("ok");
  await thumb(negative.cardId, "👎");
  const edited = await outcome("ok");
  const undone = await outcome("ok");
  await outcome("denied");
  await outcome("unused");
  await outcome("error");
  for (const client of [f.victor, f.eve]) {
    expect(
      (await client.request("POST", feedback(edited.id), { actionHash: edited.hash, kind: "edited" })).status,
    ).toBe(404);
    expect((await ok(client.request("GET", OWNER))).items).toEqual([]);
  }
  expect(
    (await f.sam.request("POST", feedback(edited.id), { actionHash: undone.hash, kind: "edited" })).status,
  ).toBe(409);
  for (const [entry, kind] of [
    [edited, "edited"],
    [undone, "undone"],
  ] as const) {
    const res = await ok(f.sam.request("POST", feedback(entry.id), { actionHash: entry.hash, kind }));
    expect(res).toEqual({ ok: true });
    expect((await detail(entry.id)).feedback).toBe(kind);
    expect((await f.sam.request("POST", feedback(entry.id), { actionHash: entry.hash, kind })).status).toBe(
      409,
    );
  }
  const report = await ok(f.sam.request("GET", OWNER));
  expect(report.items).toMatchObject([
    {
      action: "write",
      cases: 7,
      good: 1,
      recommend: false,
      approved: 6,
      rejected: 1,
      failed: 1,
      edited: 1,
      undone: 1,
      positive: 1,
      negative: 1,
    },
  ]);
  expect(JSON.stringify(report)).not.toContain(f.samId);
  expect((await ok(f.sam.request("GET", `${OWNER}?agentId=${randomUUID()}`))).items).toEqual([]);
}, 90000);
it("starts shadow at the first case, predicts a safe call, returns to asking after two failures and cannot activate", async () => {
  expect((await detail(await proposal())).shadow).toEqual({ wouldApprove: true, reason: "eligible" });
  await outcome("error");
  await outcome("error");
  const later = await proposal();
  const summary = await detail(later);
  expect(summary.status).toBe("pending");
  expect(summary.shadow).toEqual({ wouldApprove: false, reason: "incidents" });
  expect((await ok(f.sam.request("GET", OWNER))).items).toContainEqual(
    expect.objectContaining({ action: "write", advisoryReason: "incidents", recommend: false }),
  );
  expect((await ok(f.sam.request("GET", OWNER))).daysLeft).toBe(14);
  await f.su.query("update app.approval_requests set created_at=created_at-interval '15 days' where id=$1", [
    later,
  ]);
  expect((await ok(f.sam.request("GET", OWNER))).daysLeft).toBe(0);
  expect((await f.victor.request("POST", `${STATS}/activate`, {})).status).toBe(404);
  expect((await approvalRow(f, later)).status).toBe("pending");
});
it("a new recipient stays excluded, an external thumbs-down makes the next prediction ask again", async () => {
  const args = { to: "person@example.test", text: "Can we meet?" };
  const first = await outcome("ok", SEND, args);
  expect((await detail(first.id)).shadow.reason).toBe("excluded");
  await f.su.query(
    "update app.approval_requests set decided_at=now()-interval '30 minutes',created_at=now()-interval '31 minutes' where id=$1",
    [first.id],
  );
  const second = await outcome("ok", SEND, args);
  expect((await detail(second.id)).shadow.wouldApprove).toBe(true);
  await thumb(second.cardId, "👎");
  await f.su.query(
    "update app.approval_requests set decided_at=now()-interval '29 minutes', created_at=now()-interval '30 minutes' where id=$1",
    [second.id],
  );
  const held = await proposal(SEND, args);
  expect((await detail(held)).shadow).toEqual({ wouldApprove: false, reason: "external_feedback" });
  await ok(
    f.sam.request("DELETE", `/api/v1/messages/${second.cardId}/reactions/${encodeURIComponent("👎")}`),
  );
  await f.su.query(
    "update app.approval_requests set created_at=now()-interval '1 day',expires_at=now()-interval '1 minute' where id=$1",
    [held],
  );
  const owner = await ok(f.sam.request("GET", OWNER));
  expect(owner.items).toContainEqual(
    expect.objectContaining({ action: "send", advisoryReason: "external_feedback", recommend: false }),
  );
  expect((await ok(f.marta.request("GET", OWNER))).items).toEqual([]);
  expect(JSON.stringify(await ok(f.victor.request("GET", STATS)))).not.toContain("advisoryReason");
  expect((await detail(await proposal(SEND, args))).shadow).toEqual({
    wouldApprove: false,
    reason: "external_feedback",
  });
});
it("admin aggregates include visible Work Zone failures without disclosing names, ids, prompt text or private agent labels", async () => {
  await outcome("ok");
  await outcome("denied");
  const [device, project, conv, session, prompt] = Array.from({ length: 5 }, () => randomUUID());
  await f.su.query(
    "insert into app.devices(id,organization_id,owner_user_id,name,platform,token_hash) values($1,$2,$3,'Private workstation','darwin',$4)",
    [device, f.orgA, f.victorId, randomUUID()],
  );
  await f.su.query(
    "insert into app.projects (id,organization_id,device_id,local_id,name) values($1,$2,$3,'one','Hidden repo')",
    [project, f.orgA, device],
  );
  await f.su.query(
    "insert into app.conversations (id,organization_id,kind,name) values ($1,$2,'work_session','Private session')",
    [conv, f.orgA],
  );
  await f.su.query(
    "insert into app.work_sessions(id,organization_id,conversation_id,project_id,device_id,title,created_by,runtime) values ($1,$2,$3,$4,$5,'Private session',$6,'codex')",
    [session, f.orgA, conv, project, device, f.victorId],
  );
  await f.su.query(
    "insert into app.work_prompts(id,organization_id,work_session_id,author_user_id,body,position,status) values ($1,$2,$3,$4,'Private prompt',1,'failed')",
    [prompt, f.orgA, session, f.victorId],
  );
  await f.su.query(
    `insert into app.work_approvals(organization_id,work_session_id,prompt_id,request,status,decision,decided_by,decided_at)
    values($1,$2,$3,'{"tool":"Private tool","summary":"Hidden","paths":["name.txt"]}','approved','once',$4,now())`,
    [f.orgA, session, prompt, f.victorId],
  );
  for (const client of [f.sam, f.marta]) expect((await client.request("GET", STATS)).status).toBe(403);
  expect((await ok(f.eve.request("GET", STATS))).items).toEqual([]);
  const stats = await ok(f.victor.request("GET", STATS));
  expect(stats.items).toContainEqual(
    expect.objectContaining({ group: "work_zone", label: "Codex", approved: 1, failed: 1 }),
  );
  for (const group of ["tool", "action", "bot"])
    expect(stats.items).toContainEqual(expect.objectContaining({ group, approved: 1, rejected: 1 }));
  for (const value of [f.samId, session, "Keeper", "Sam Lee", "Private", "Hidden", "name.txt"])
    expect(JSON.stringify(stats)).not.toContain(value);
});
