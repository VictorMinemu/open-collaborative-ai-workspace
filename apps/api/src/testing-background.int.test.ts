import { randomUUID } from "node:crypto";
import {
  AgentChannelAutomationPropose,
  ApprovalScope,
  ApprovalSubagent,
  BUILTIN_TOOLS,
  TURN_PLATFORM_RESERVE,
} from "@ocw/contracts";
import { agentTurns, approvalSubagentTurns } from "@ocw/db";
import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { bindSubagentApprovalTurn } from "./modules/approval";
import { useBackground } from "./testing-background";
import { continueAs, reportTurnDone, taskRow } from "./testing-tasks";
import { TOOL } from "./testing-tool-approvals";

const f = useBackground();
it("uses the integrated approval scopes and never accepts a human preapproval over the cell", () => {
  expect(ApprovalScope.options).toEqual(["once", "task", "hour", "always"]);
  expect(BUILTIN_TOOLS.react).toBe("ocw_react");
  expect(TURN_PLATFORM_RESERVE).toBeGreaterThanOrEqual(45);
  const proposal = {
    eventId: randomUUID(),
    agentId: randomUUID(),
    name: "Morning",
    instructions: "Review",
    schedule: { cron: "0 9 * * 1-5", timeZone: "UTC" },
    target: { kind: "dm" },
  };
  expect(AgentChannelAutomationPropose.safeParse(proposal).success).toBe(true);
  expect(AgentChannelAutomationPropose.safeParse({ ...proposal, preapprovedTools: [TOOL] }).success).toBe(
    false,
  );
});
it("controls the real private board and verified feed and distinguishes a peer, admin and other tenant", async () => {
  const { s, boardId, cardId, feed } = f.get();
  const path = `/api/v1/boards/${boardId}`;
  expect((await s.sam.request("GET", path)).status).toBe(200);
  for (const user of [s.alex, s.eve]) expect((await user.request("GET", path)).status).toBe(404);
  expect(cardId).toMatch(/^[a-f0-9-]{36}$/);
  expect((await feed.send()).status).toBe(202);
  expect((await feed.send({ tamper: true })).status).toBeGreaterThanOrEqual(400);
  expect(
    (
      await s.su.query(
        "select id from app.automation_events where organization_id=$1 and result='accepted'",
        [s.orgA],
      )
    ).rows,
  ).toHaveLength(1);
  expect(s.victorId).not.toEqual(s.samId);
  expect(s.orgA).not.toEqual(s.orgB);
});
it("binds trusted turns after the controlling parent yields and never after stop, reparenting, recursion or substitution", async () => {
  const { s, core } = f.get();
  const { event, taskId } = await f.startTask();
  const ctx = { organizationId: s.orgA, userId: s.samId };
  const parentEventId = event.eventId as string;
  const subagent = ApprovalSubagent.parse({ id: randomUUID(), name: "Verifier" });
  const bind = async (
    overrides: Partial<typeof agentTurns.$inferInsert> = {},
    parent = parentEventId,
    as = ctx,
  ) => {
    const eventId = randomUUID();
    await core.db.withTenant(as, async (tx) => {
      await tx.insert(agentTurns).values({
        organizationId: s.orgA,
        userId: s.samId,
        agentId: s.scoutId,
        eventId,
        taskId,
        conversationId: s.samDm,
        conversationKind: "dm",
        messageId: event.message.id,
        privateKind: "helper",
        ...overrides,
      });
      await bindSubagentApprovalTurn(tx, { eventId, parentEventId: parent, subagent });
    });
    return eventId;
  };
  expect((await continueAs(s, event, { afterSeconds: 120 })).body?.ok).toBe(true);
  await reportTurnDone(s, parentEventId);
  const waiting = await taskRow(s, taskId);
  expect(waiting).toMatchObject({ status: "waiting", wait_kind: "timer", current_event_id: parentEventId });
  const [before] = await core.db.withTenant(ctx, (tx) =>
    tx.select().from(agentTurns).where(eq(agentTurns.eventId, parentEventId)),
  );
  expect(before?.doneAt).toBeTruthy();
  const child = await bind();
  const links = await core.db.withTenant(ctx, (tx) =>
    tx.select().from(approvalSubagentTurns).where(eq(approvalSubagentTurns.eventId, child)),
  );
  expect(links).toMatchObject([
    { subagentId: subagent.id, name: subagent.name, parentEventId, eventId: child },
  ]);
  await expect(bind({ userId: s.alexId })).rejects.toThrow();
  await expect(bind({ taskId: randomUUID() })).rejects.toThrow();
  await expect(bind({ agentId: f.get().personal })).rejects.toThrow();
  await expect(bind({ conversationId: f.get().boardId })).rejects.toThrow();
  await expect(bind({}, child)).rejects.toThrow();
  await expect(bind({}, parentEventId, { ...ctx, userId: s.victorId })).rejects.toThrow();
  await s.su.query(
    "update app.bot_tasks set status='stopped',outcome='stopped_by_person',finished_at=now() where id=$1",
    [taskId],
  );
  await expect(bind()).rejects.toThrow();
});
