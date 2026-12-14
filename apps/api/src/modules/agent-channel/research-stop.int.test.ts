import { expect, it } from "vitest";
import { quote, report, useResearch } from "../../testing-research";
import { ok, type Res } from "../../testing-sandbox";
import { setTask, taskEvents } from "../../testing-tasks";
import { createPermissionService } from "../organization";
import { tickBotTasks } from "./task-wakes";

const f = useResearch();
it("Stop delivers the checked partial once, refuses stale controls and does not nudge", async () => {
  const t = await f.start();
  const event = await t.collect();
  const [one, two] = await Promise.all([t.stop(), t.stop()]);
  expect([one.status, two.status]).toEqual([200, 200]);
  const run = await t.run();
  expect(run).toMatchObject({ phase: "stopped", end_reason: "stopped", stopped_by: t.s.samId });
  expect((await t.card()).research).toMatchObject({
    phase: "stopped",
    stoppedBy: { id: t.s.samId },
    reportMessageId: run.report_message_id,
  });
  expect((await t.call(event, "web/read", { targets: [f.page()] })).status).toBe(409);
  expect((await t.call(event, "research/note", t.note)).body).toMatchObject({ ok: false });
  await t.done(event);
  expect(await taskEvents(t.s, t.id)).toHaveLength(2);
  const reports = (await t.messages()).filter((m) => m.research);
  expect(reports).toHaveLength(1);
  expect(reports[0]?.body).toContain(quote);
  expect(reports[0]?.body).toContain("Who approves?");
  expect(reports[0]?.research.partial).toMatchObject({ reason: "stopped", by: { id: t.s.samId } });
  const audits = await t.s.su.query(
    "select metadata from app.audit_events where resource_id=$1 and action='research.stop'",
    [t.id],
  );
  expect(audits.rows).toHaveLength(1);
  expect(JSON.stringify(audits.rows)).not.toContain(quote);
}, 60_000);
it("the platform deadline ends a task even if the cell never answers", async () => {
  const t = await f.start({ depth: "quick" });
  await setTask(t.s, t.id, {
    started_at: new Date(Date.now() - 180_000),
    deadline_at: new Date(Date.now() - 3000),
  });
  const core = t.s.stack.built.core;
  const tick = () => tickBotTasks(core, { perms: createPermissionService(core) });
  await tick();
  await tick();
  const run = await t.run();
  expect(run).toMatchObject({ phase: "partial", end_reason: "minutes" });
  expect((await t.messages()).filter((m) => m.research)).toHaveLength(1);
  expect((await t.task()).outcome).toBe("budget_time");
});
it("only the requester or a moderator may stop research in a channel, never a foreign tenant", async () => {
  const t = await f.start({ channel: true });
  expect((await t.stop(t.s.alex)).status).toBe(403);
  expect((await t.stop(t.s.eve)).status).toBe(404);
  await ok(t.stop(t.s.victor) as Promise<Res>);
  const run = await t.run();
  expect(run).toMatchObject({ phase: "stopped", stopped_by: t.s.victorId });
  const result = await t.s.su.query("select conversation_id,thread_id from app.messages where id=$1", [
    run.report_message_id,
  ]);
  expect(result.rows[0]).toMatchObject({ conversation_id: t.conversationId, thread_id: t.event.message.id });
});
it("Stop racing with finish posts one report and one terminal audit", async () => {
  const t = await f.start();
  const final = await t.next(await t.collect());
  await Promise.all([t.call(final, "research/finish", { report }), t.stop()]);
  const run = await t.run();
  expect(["stopped", "done"]).toContain(run.phase);
  expect((await t.messages()).filter((m) => m.research)).toHaveLength(1);
  expect(
    (
      await t.s.su.query(
        "select action from app.audit_events where resource_id=$1 and action in ('research.finish','research.stop','research.partial')",
        [t.id],
      )
    ).rows,
  ).toHaveLength(1);
}, 60_000);
