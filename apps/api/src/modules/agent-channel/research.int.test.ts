import { expect, it } from "vitest";
import { plan, quote, report, useResearch } from "../../testing-research";
import { taskEvents } from "../../testing-tasks";

const f = useResearch();
it("keeps the full question, snapshots budgets, authorizes only the scheduled controller, and follows the requester", async () => {
  const subject = "A".repeat(500);
  const t = await f.start({ subject });
  expect(await t.run()).toMatchObject({
    question: subject,
    phase: "planning",
    depth: "standard",
    max_turns: 8,
    max_searches: 6,
    max_reads: 12,
    max_minutes: 3,
  });
  expect(await t.task()).toMatchObject({
    kind: "research",
    max_turns: 8,
    requester_user_id: t.s.samId,
    goal: subject.slice(0, 200),
  });
  expect((await t.card()).research).toMatchObject({
    askedBy: { id: t.s.samId, name: "Sam Lee" },
    question: subject,
    phase: "planning",
  });
  for (const [route, params] of [
    ["tasks/continue", { progress: "x", nextStep: "y" }],
    ["tasks/finish", { outcome: "done", summary: "premature" }],
  ] as const) {
    expect((await t.call(t.event, route, params)).body).toMatchObject({ ok: false });
  }
  const first = await t.next(t.event);
  expect(first.turn.task.research.phase).toBe("planning");
  expect(first.turn.tools).toEqual(
    expect.arrayContaining([
      "ocw_research_plan",
      "ocw_research_note",
      "ocw_research_finish",
      "ocw_web_search",
    ]),
  );
  expect(first.turn.tools.some((name: string) => /^ocw_(?:browser|task)_/u.test(name))).toBe(false);
  expect(JSON.stringify(first.message)).toContain("ocw_research_plan");
  expect((await t.call(first, "research/plan", { subQuestions: plan })).body).toMatchObject({ ok: true });
  const card = await t.card();
  expect(card.research.plan.map((q: { state: string }) => q.state)).toEqual([
    "active",
    "active",
    "active",
    "pending",
  ]);
  expect((await t.call(first, "research/plan", { subQuestions: plan })).body).toMatchObject({ ok: false });
  const next = await t.next(first);
  expect(next.turn.task.research.phase).toBe("researching");
  expect((await t.call(first, "research/note", t.note)).status).toBeGreaterThanOrEqual(400);
  await t.done(first);
  expect(await taskEvents(t.s, t.id)).toHaveLength(2);
});
it("checks scope, the quoted page and subquestion, preserves taint, and can reflect before writing", async () => {
  const t = await f.start({ depth: "deep" });
  const event = await t.planned();
  await t.read(event);
  expect((await t.call(event, "research/note", { ...t.note, subQuestion: 100 })).body).toMatchObject({
    ok: false,
  });
  expect(
    (await t.call(event, "research/note", { ...t.note, quote: "This string is not on that web page." })).body,
  ).toMatchObject({ ok: false, message: "quote not found in S1" });
  expect((await t.call(event, "research/note", t.note)).body).toMatchObject({ ok: true });
  const reflect = await t.next(event);
  expect(reflect.turn.task.research.phase).toBe("reflecting");
  expect((await t.task()).tainted).toBe(true);
  expect(
    (await t.call(reflect, "research/plan", { subQuestions: ["Another question?", "Any contradictions?"] }))
      .body,
  ).toMatchObject({ ok: true });
  expect((await t.card()).research.plan).toHaveLength(6);
  const again = await t.next(reflect);
  expect(again.turn.task.research.phase).toBe("researching");
  const reflect2 = await t.next(again);
  expect(reflect2.turn.task.research.phase).toBe("reflecting");
  const write = await t.next(reflect2);
  expect(write.turn.task.research.phase).toBe("writing");
  expect(
    (await t.call(write, "research/finish", { report: report.replace("[S1]", "[S999]") })).body,
  ).toMatchObject({ ok: false });
  expect((await t.call(write, "research/finish", { report })).body).toMatchObject({ ok: true });
  const run = await t.run();
  expect(run.phase).toBe("done");
  expect(run.report_message_id).toBeTruthy();
  expect(run.report_attachment_id).toBeNull();
  expect((await t.messages()).find((m) => m.id === run.report_message_id)?.body).toContain(quote);
  expect((await t.card()).research.reportMessageId).toBe(run.report_message_id);
}, 60_000);

it("deduplicates the identical note and continues with pending questions after reflection", async () => {
  const t = await f.start({ depth: "deep" });
  const first = await t.planned();
  await t.read(first);
  for (let i = 0; i < 2; i++)
    expect((await t.call(first, "research/note", t.note)).body).toMatchObject({ ok: true });
  const { rows } = await t.s.su.query("select id from app.research_notes where task_id=$1", [t.id]);
  expect(rows).toHaveLength(1);
  const reflect = await t.next(first);
  expect(reflect.turn.task.research.phase).toBe("reflecting");
  expect(JSON.stringify(reflect.message)).toContain("pending");
  const again = await t.next(reflect);
  expect(again.turn.task.research.phase).toBe("researching");
  expect(again.turn.task.research.subQuestions[3]).toMatchObject({ state: "active", ord: 4 });
  const reflect2 = await t.next(again);
  expect(reflect2.turn.task.research.phase).toBe("reflecting");
  expect((await t.next(reflect2)).turn.task.research.phase).toBe("writing");
}, 60_000);
