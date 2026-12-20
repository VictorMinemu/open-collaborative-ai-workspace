import { expect, it } from "vitest";
import { useHelperApproval } from "../../testing-helper-approval";
import { helperRecords } from "../../testing-helper-delivery";
import { answerHelper } from "../../testing-helper-results";
import { drainTaskJobs, reportTurnDone, taskEvents, taskRow } from "../../testing-tasks";

const run = useHelperApproval();
it.each(["task", "turn"])("closes queued, active and pending helpers in the %s Stop transaction", (via) =>
  run(async ({ s, core, parent, ask, request, decide }) => {
    const { p, launch } = await parent();
    const x = await launch("Confirm"),
      y = await launch("Check");
    const id = await ask(x);
    const q = await p.launch("Read");
    expect((await p.send(y.input.laneId, "Follow up")).ok).toBe(true);
    const before = await taskRow(s, p.taskId);
    const path = via === "task" ? `${p.url}/stop` : `/api/v1/agent-turns/${p.origin.eventId}/stop`;
    const stop = await s.sam.request("POST", path);
    expect(stop.status).toBe(200);
    expect(await p.rows()).toMatchObject(
      Array.from({ length: 3 }, () => ({ status: "stopped", approval_id: null, mailbox: [] })),
    );
    expect((await request(id)).status).not.toBe("pending");
    expect((await decide(id)).status).not.toBe(200);
    for (const child of [x, y]) {
      expect((await child.row()).state).toBe("cancelled");
      expect((await child.turn()).stopped_at).toBeTruthy();
      expect((await answerHelper(child)).status).not.toBe(200);
    }
    await core.jobs.drain("background.helper");
    expect(await helperRecords(p, q.helperId)).toHaveLength(0);
    expect(await taskRow(s, p.taskId)).toMatchObject({
      outcome: "stopped_by_person",
      wait_seq: before.wait_seq + 1,
      turns_used: before.turns_used,
    });
  }),
);
it("serializes a result and root Stop without reviving the parent", () =>
  run(async ({ s, parent }) => {
    const { p, launch } = await parent();
    const x = await launch("Find");
    await reportTurnDone(s, p.origin.eventId);
    const [r, stop] = await Promise.all([answerHelper(x), s.sam.request("POST", `${p.url}/stop`)]);
    expect(stop.status).toBe(200);
    expect([200, 404]).toContain(r.status);
    await drainTaskJobs(s);
    expect((await taskRow(s, p.taskId)).outcome).toBe("stopped_by_person");
    expect(await taskEvents(s, p.taskId)).toHaveLength(1);
    const [h] = await p.rows();
    expect(h.status).toBe(r.status === 200 ? "complete" : "stopped");
    expect((await x.row()).state).toBe(r.status === 200 ? "completed" : "cancelled");
  }));

it("closes a pending decision after its policy disappears, without waiting for the approval deadline", () =>
  run(async ({ s, core, parent, ask, ruleId, request, decide }) => {
    const { p, launch } = await parent();
    const x = await launch("Read");
    const id = await ask(x);
    await s.su.query("update app.tool_approval_policies set mode='never',reusable_scopes='{}' where id=$1", [
      ruleId,
    ]);
    try {
      await s.su.query("update app.task_helpers set recheck_at=now()-interval '1 minute' where id=$1", [
        x.input.laneId,
      ]);
      await core.db.withTenant({ organizationId: s.orgA }, (tx) =>
        core.jobs.sendInTx(tx, "background.tick", {}),
      );
      await core.jobs.drain("background.tick");
      expect((await request(id)).status).not.toBe("pending");
      expect((await decide(id)).status).not.toBe(200);
      expect((await x.turn()).stopped_at).toBeTruthy();
      expect((await p.rows())[0]?.status).toBe("interrupted");
      expect(await helperRecords(p, x.input.laneId)).toHaveLength(1);
    } finally {
      await s.su.query(
        "update app.tool_approval_policies set mode='always',reusable_scopes=ARRAY['task'] where id=$1",
        [ruleId],
      );
    }
  }));
