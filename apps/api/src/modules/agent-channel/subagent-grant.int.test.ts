import { BackgroundTaskView } from "@ocw/contracts";
import { expect, it } from "vitest";
import { fakeStats } from "../../testing-connectors";
import { useHelperApproval } from "../../testing-helper-approval";
import { dispatchTestHelper, helperRecords } from "../../testing-helper-delivery";
import { taskRow } from "../../testing-tasks";

const run = useHelperApproval();

it.each(["once", "task"])(
  "routes %s back into a fresh private event and pins the exact canonical action",
  (scope) =>
    run(async ({ s, core, ask, decide, parent, call, request, logical, lookup }) => {
      const { p, launch } = await parent();
      const x = await launch("Release writer");
      // Only the published read-only lookup is eligible for reusable consent.
      const title = scope === "task" ? null : "Release once";
      const id = await ask(x, title);
      if (scope === "once") {
        const refused = await decide(id, "task");
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ error: { code: "approval_scope_unavailable" } });
        expect((await request(id)).status).toBe("pending");
      }
      const card = async () =>
        BackgroundTaskView.parse((await s.sam.request("GET", `${p.url}/background`)).body);
      expect((await card()).helpers[0]).toMatchObject({ status: "approval", approvalId: id, canStop: true });
      const before = await taskRow(s, p.taskId);
      const decision = await decide(id, scope);
      expect(decision.status, JSON.stringify(decision.body)).toBe(200);
      expect((await card()).helpers[0]?.approvalId).toBeNull();
      const approved = await request(id);
      const [ordinary] = (
        await s.su.query(
          "select count(*)::int as n from app.agent_turns where message_id=$1 and private_kind is null",
          [approved.card_message_id],
        )
      ).rows;
      expect(ordinary.n).toBe(0);
      const y = await dispatchTestHelper(core, p, x.input.laneId);
      expect(y.input.eventId).not.toBe(x.input.eventId);
      expect(await y.row()).toMatchObject({ ordinal: 2, approval_id: id, parent_event_id: p.origin.eventId });
      expect(await y.turn()).toMatchObject({
        user_id: s.samId,
        message_id: approved.card_message_id,
        private_kind: "helper",
      });
      const entry = await y.accepted();
      expect(entry.pin).toMatchObject({
        tool: scope === "task" ? lookup : logical,
        arguments: JSON.stringify(title === null ? {} : { title }),
      });
      expect((await call(y, "Changed")).status).not.toBe(200);
      expect((await request(id)).consumed_at).toBeNull();
      const { mcpCalls } = await fakeStats(s);
      const results = await Promise.all([call(y, title), call(y, title)]);
      expect(results.map((r) => r.status).sort(), JSON.stringify(results.map((r) => r.body?.error))).toEqual([
        200, 409,
      ]);
      expect((await request(id)).consumed_at).toBeTruthy();
      expect(await helperRecords(p, x.input.laneId)).toHaveLength(2);
      const [used] = (
        await s.su.query(
          "select count(*)::int as n from app.agent_tool_calls where approval_id=$1 and decision='allowed' and event_id=$2",
          [id, y.input.eventId],
        )
      ).rows;
      expect(used.n).toBe(1);
      expect(await taskRow(s, p.taskId)).toMatchObject({
        turns_used: Number(before.turns_used) + 1,
        current_event_id: p.origin.eventId,
      });
      // Stop ends the lease, never undoing an already committed remote action.
      expect((await s.sam.request("POST", `${p.url}/stop`, {})).status).toBe(200);
      expect((await call(y, title)).status).toBe(404);
      expect((await request(id)).status).toBe("applied");
      expect((await fakeStats(s)).mcpCalls).toBe(mcpCalls + 1);
    }),
);
