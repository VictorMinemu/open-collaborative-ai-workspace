import { randomUUID } from "node:crypto";
import {
  AgentChannelHttpRequest,
  ApprovalDecisionRequest,
  ApprovalScope,
  ApprovalSubagent,
  CreateAutomationRequest,
  UpdateAutomationRequest,
} from "@ocw/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { keysFixture, keysTask } from "../../testing-keys";
import {
  approvalRow,
  callFor,
  clearRequests,
  decideAs,
  ok,
  requiredId,
  seedTurn,
  setRule,
  TOOL,
} from "../../testing-tool-approvals";
import { approvalParent, bindSubagentApprovalTurn } from "./index";

const setup = keysFixture();
beforeEach(async () => {
  const f = setup();
  await clearRequests(f);
  await setRule(f, { mode: "always" });
  await f.su.query(
    "update app.bot_tasks set status='done',outcome='done',finished_at=now() where organization_id=$1 and finished_at is null",
    [f.orgA],
  );
});
describe("upstream approval interfaces", () => {
  it("preserves human scheduling, closed scopes and the simple single-use grant", async () => {
    const f = setup(),
      turn = await seedTurn(f);
    expect(ApprovalScope.options).toEqual(["once", "task", "hour", "always"]);
    expect(
      ApprovalDecisionRequest.safeParse({ outcome: "approved", actionHash: "a".repeat(64) }).success,
    ).toBe(true);
    const scheduled = {
      name: "File a note",
      agentId: f.keeperId,
      instructions: "Write one note",
      trigger: { kind: "schedule", schedule: { cron: "0 10 * * *", timeZone: "Etc/UTC" } },
      target: { kind: "channel", conversationId: turn.conversationId },
      preapprovedTools: [TOOL],
    };
    expect(CreateAutomationRequest.parse(scheduled).preapprovedTools).toEqual([TOOL]);
    expect(
      UpdateAutomationRequest.parse({ expectedVersion: 1, preapprovedTools: [TOOL] }).preapprovedTools,
    ).toEqual([TOOL]);
    const args = { text: "Record it" };
    const id = requiredId(await callFor(f, turn, args));
    expect((await ok(f.sam.request("GET", `/api/v1/approvals/${id}`))).reusableScopes ?? []).toEqual([]);
    expect((await decideAs(f, f.sam, id, "approved")).status).toBe(200);
    expect((await callFor(f, await seedTurn(f), args)).kind).toBe("grant");
    expect((await callFor(f, await seedTurn(f), args)).kind).not.toBe("grant");
  });
  it("separates two server-bound helpers on one task and refuses expired or stopped returns", async () => {
    const f = setup();
    const parent = await seedTurn(f);
    // Both server events belong to this request. A new human prompt would finish
    // the preceding DM turn before the second binding was exercised.
    const childTurn = async () => {
      const eventId = randomUUID();
      const result = await f.su.query(
        `insert into app.agent_turns
           (event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,tools,tainted)
         select $1,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,tools,tainted
         from app.agent_turns where event_id=$2 and done_at is null and stopped_at is null`,
        [eventId, parent.eventId],
      );
      expect(result.rowCount).toBe(1);
      return { ...parent, eventId };
    };
    const first = await childTurn();
    const second = await childTurn();
    const task = await keysTask(f, parent, [first, second]);
    const ctx = { organizationId: f.orgA, userId: f.samId };
    for (const child of [first, second]) {
      const subagent = ApprovalSubagent.parse({ id: randomUUID(), name: "Reviewer" });
      const alleged = AgentChannelHttpRequest.parse({
        agentId: child.agentId,
        eventId: child.eventId,
        subagent,
        handle: "k_abcdefghij",
        method: "GET",
        url: "https://example.test",
      });
      expect(alleged).not.toHaveProperty("subagent");
      await f.stack.built.core.db.withTenant(ctx, async (tx) => {
        await bindSubagentApprovalTurn(tx, {
          eventId: child.eventId,
          parentEventId: parent.eventId,
          subagent,
        });
        expect((await approvalParent(tx, child.eventId))?.id).toEqual(subagent.id);
      });
    }
    const args = { text: "One action" };
    const firstId = requiredId(await callFor(f, first, args));
    expect((await decideAs(f, f.sam, firstId, "approved")).status).toBe(200);
    const secondId = requiredId(await callFor(f, second, args));
    expect((await approvalRow(f, firstId)).consumed_at).toBeNull();
    expect((await approvalRow(f, firstId)).action_hash === (await approvalRow(f, secondId)).action_hash).toBe(
      false,
    );
    await f.su.query("update app.agent_turns set stopped_at=now() where event_id=$1", [second.eventId]);
    expect((await callFor(f, second, args)).kind).toBe("refused");
    await f.su.query("update app.bot_tasks set deadline_at=now()-interval '1 second' where id=$1", [task]);
    await expect(callFor(f, first, args)).rejects.toMatchObject({ code: "approval_parent_unavailable" });
    expect((await approvalRow(f, firstId)).consumed_at).toBeNull();
  });
});
