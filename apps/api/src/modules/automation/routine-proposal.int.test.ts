import { CreateAutomationRequest, RoutineList } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
it("binds a private recurring proposal to the exact reviewed template and never grants tools", async () => {
  const { s, personal, dm } = f.get();
  await s.su.query("update app.agents set status='ready' where id=$1", [personal]);
  const base = `/api/v1/background/${personal}/routines`;
  const list = async () => RoutineList.parse(await ok(s.sam.request("GET", base) as Promise<Res>));
  const ev = await s.turnOf(s.sam, dm, personal);
  const fields = {
    name: "Readiness check",
    instructions: "Suggest a routine.",
    schedule: { cron: "0 10 * * 5", timeZone: "UTC" },
    target: { kind: "dm" },
  };
  const propose = (changes: Record<string, unknown> = {}) =>
    s.cell("/automations/propose", {
      eventId: ev.eventId,
      agentId: personal,
      ...fields,
      routineTemplate: "ideas",
      ...changes,
    });
  expect((await propose({ preapprovedTools: ["read"] })).status).toBe(400);
  expect((await propose({ target: { kind: "here" } })).status).toBe(400);
  const approval = (await ok(propose())).approvalId as string;
  expect((await ok(propose())).approvalId).toEqual(approval);
  expect((await list()).items[2]).toEqual({
    templateId: "ideas",
    automation: null,
    pendingApprovalId: approval,
  });
  const q = async (id: string) =>
    (await s.su.query("select action_hash, resource_id from app.approval_requests where id=$1", [id]))
      .rows[0] as { action_hash: string; resource_id: string };
  const { action_hash, resource_id } = await q(approval);
  const decide = (id: string, actionHash: string, outcome = "approved") =>
    s.sam.request("POST", `/api/v1/approvals/${id}/decision`, { outcome, actionHash }) as Promise<Res>;
  await s.su.query("update app.automation_drafts set routine_template='morning' where id=$1", [resource_id]);
  expect((await decide(approval, action_hash)).status).toBe(409);
  await s.su.query("update app.automation_drafts set routine_template='ideas' where id=$1", [resource_id]);
  const edited = CreateAutomationRequest.parse({
    name: fields.name,
    instructions: fields.instructions,
    target: fields.target,
    agentId: personal,
    trigger: { kind: "schedule", schedule: fields.schedule },
    fromApprovalId: approval,
  });
  const edit = async (change: Record<string, unknown>) =>
    s.sam.request("POST", "/api/v1/automations", { ...edited, ...change });
  expect((await edit({ dmDelivery: "same" })).status).toBe(400);
  expect((await edit({ trigger: { kind: "webhook" } })).status).toBe(400);
  expect((await edit({ preapprovedTools: ["ocw_notice"] })).status).toBe(400);
  expect((await list()).items[2]?.automation).toBeNull();
  expect((await ok(decide(approval, action_hash))).status).toBe("applied");
  const active = (await list()).items[2];
  expect(active?.pendingApprovalId).toBeNull();
  expect(active?.automation?.dmDelivery).toBe("new_chat");
  expect((await decide(approval, action_hash)).status).toBe(409);
  const rejected = (await ok(propose({ routineTemplate: "morning" }))).approvalId as string;
  await ok(decide(rejected, (await q(rejected)).action_hash, "denied"));
  expect((await list()).items[0]).toEqual({
    templateId: "morning",
    automation: null,
    pendingApprovalId: null,
  });
});
