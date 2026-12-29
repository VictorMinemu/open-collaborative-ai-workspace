import { randomUUID } from "node:crypto";
import { ROUTINE_TEMPLATES, RoutineList, RoutineView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { useBackground } from "../../testing-background";
import { endInterviewForTest } from "../../testing-onboarding";
import { ok, type Res } from "../../testing-sandbox";

const f = useBackground();
it("keeps the three choices optional after the interview ends, enrolls once and reuses the ordinary schedule", async () => {
  const { s, personal } = f.get();
  const base = `/api/v1/background/${personal}/routines`;
  const list = async () => RoutineList.parse(await ok(s.sam.request("GET", base) as Promise<Res>));
  const before = await list();
  expect(before.items.map((i) => i.templateId)).toEqual(["morning", "monday", "ideas"]);
  expect(before.items.every((i) => !i.automation && !i.pendingApprovalId)).toBe(true);
  expect(await endInterviewForTest(s.su, personal)).toBe("skipped");
  expect(await list()).toEqual(before);
  for (const who of [s.alex, s.victor, s.eve]) expect((await who.request("GET", base)).status).toBe(404);
  const { instructions, cron } = ROUTINE_TEMPLATES[0];
  const input = {
    instructions,
    cron,
    requestId: randomUUID(),
    timeZone: "Europe/Madrid",
    model: before.model,
  };
  const enroll = (fields: Record<string, unknown> = {}) =>
    s.sam.request("POST", `${base}/morning`, { ...input, ...fields }) as Promise<Res>;
  for (const unsafe of [
    { preapprovedTools: ["read"] },
    { target: { kind: "here" } },
    { agentId: personal },
    { mailbox: "inbox" },
    { instructions: "See https://example.invalid/" },
  ])
    expect((await enroll(unsafe)).status).toBe(400);
  const raced = await Promise.all([enroll(), enroll()]);
  const [first, second] = await Promise.all(raced.map(async (r) => RoutineView.parse(await ok(r, 201))));
  expect(first).toEqual(second);
  const schedule = first?.automation;
  if (!schedule) throw new Error("No created schedule");
  expect(schedule).toMatchObject({
    target: { kind: "dm" },
    dmDelivery: "new_chat",
    name: "Morning briefing",
  });
  expect((await enroll({ instructions: "Changed" })).status).toBe(409);
  expect((await enroll({ requestId: randomUUID() })).status).toBe(409);
  expect((await list()).items.filter((i) => i.automation)).toHaveLength(1);
  const path = `/api/v1/automations/${schedule.id}`;
  await ok(s.sam.request("POST", `${path}/pause`) as Promise<Res>);
  expect((await list()).items[0]?.automation?.status).toBe("paused");
  const monday = RoutineView.parse(
    await ok(
      s.sam.request("POST", `${base}/monday`, {
        ...input,
        requestId: randomUUID(),
        cron: "0 10 * * 1",
        instructions: "Review Monday blockers.",
        model: null,
        delivery: "same",
        sourceScope: "memory",
        notifyDone: true,
      }) as Promise<Res>,
      201,
    ),
  );
  const edit = monday.automation;
  if (!edit) throw new Error("No Monday check-in");
  expect(edit.dmDelivery).toBe("same");
  expect((await list()).items[1]).toMatchObject({ sourceScope: "memory", notifyDone: true });
  const attempt = await s.sam.request("PATCH", `/api/v1/automations/${edit.id}`, {
    expectedVersion: edit.version,
    target: { kind: "channel", conversationId: f.get().channelId },
  });
  expect(attempt.status).toBe(400);
  await ok(
    s.sam.request("PATCH", `/api/v1/automations/${edit.id}`, {
      expectedVersion: edit.version,
      instructions: "Review two blockers.",
    }) as Promise<Res>,
  );
  expect((await list()).items[1]?.automation?.instructions).toBe("Review two blockers.");
  const mondayRun = await ok(
    s.sam.request("POST", `/api/v1/automations/${edit.id}/run`) as Promise<Res>,
    202,
  );
  await s.stack.built.core.jobs.drain("automation.fire", { max: 1 });
  const [narrow] = (
    await s.su.query(
      "select t.event_id,t.tools,t.conversation_id,r.anchor_message_id from app.automation_runs r join app.agent_turns t on t.event_id=r.agent_event_id where r.id=$1",
      [mondayRun.runId],
    )
  ).rows;
  expect(narrow.conversation_id).toBe(f.get().dm);
  for (const tool of narrow.tools) expect(tool).toMatch(/^ocw_memory_(list|read|search)$/);
  const reply = await s.cell("/messages", {
    agentId: personal,
    conversationId: narrow.conversation_id,
    threadRootMessageId: null,
    inReplyToMessageId: narrow.anchor_message_id,
    eventId: narrow.event_id,
    text: "All checked.",
    idempotencyKey: `evt:${narrow.event_id}:monday`,
  });
  expect(reply.status).toBeLessThan(300);
  const notices = (
    await s.su.query(
      "select user_id,title from app.notices where source_ref_id=$1 and kind='automation.done'",
      [mondayRun.runId],
    )
  ).rows;
  expect(notices).toEqual([{ user_id: s.samId, title: "Your routine finished." }]);
  expect((await s.sam.request("DELETE", path)).status).toBe(204);
  expect((await list()).items[0]?.automation).toBeNull();
  expect((await enroll()).status).toBe(409);
  const scheduled = RoutineView.parse(await ok(enroll({ requestId: randomUUID() }), 201));
  const defaultModel = RoutineView.parse(
    await ok(
      s.sam.request("POST", `${base}/ideas`, {
        ...input,
        requestId: randomUUID(),
        model: null,
      }) as Promise<Res>,
      201,
    ),
  );
  const ideasRun = await ok(
    s.sam.request("POST", `/api/v1/automations/${defaultModel.automation?.id}/run`) as Promise<Res>,
    202,
  );
  await s.stack.built.core.jobs.drain("automation.fire", { max: 1 });
  const [advice] = (
    await s.su.query(
      "select t.tools from app.automation_runs r join app.agent_turns t on t.event_id=r.agent_event_id where r.id=$1",
      [ideasRun.runId],
    )
  ).rows;
  expect(advice.tools.length).toBeGreaterThan(0);
  expect(advice.tools).not.toContain("ocw_automation_propose");
  expect(advice.tools).not.toContain("ocw_reminder_create");
  expect(advice.tools).not.toContain("ocw_task_start");
  await s.su.query(
    `insert into app.bot_policies (organization_id,personal_allowed_models) values ($1,$2)
   on conflict (organization_id) do update set personal_allowed_models=excluded.personal_allowed_models`,
    [s.orgA, ["mock/no-longer-available"]],
  );
  for (const view of [scheduled, defaultModel]) {
    const { runId } = await ok(
      s.sam.request("POST", `/api/v1/automations/${view.automation?.id}/run`) as Promise<Res>,
      202,
    );
    await s.stack.built.core.jobs.drain("automation.fire", { max: 1 });
    const [run] = (
      await s.su.query(
        "select status,reason,agent_event_id,anchor_message_id from app.automation_runs where id=$1",
        [runId],
      )
    ).rows;
    expect(run).toMatchObject({
      status: "skipped",
      reason: "model_not_allowed",
      agent_event_id: null,
      anchor_message_id: null,
    });
  }
});
