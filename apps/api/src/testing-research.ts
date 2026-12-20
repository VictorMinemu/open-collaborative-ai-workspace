import { randomUUID } from "node:crypto";
import type { ResearchDepth } from "@ocw/contracts";
import { afterAll, beforeAll, expect } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "./testing-sandbox";
import { startTestStorage, type TestStorage } from "./testing-storage";
import { deliverTaskTurn, drainTaskJobs, reportTurnDone, taskEvents, taskRow } from "./testing-tasks";
import { useTestWeb } from "./testing-web";

export const question = "Who checks the release?";
export const quote =
  "The handbook covers the release checklist and the way contributors review changes before publishing.";
export const plan = ["What changes?", "Who approves?", "What remains unknown?", "When was it published?"];
export const report = [
  "## Summary",
  "Review procedures [S1]",
  "## Findings",
  `- Verified: "${quote}" [S1]\n- Unresolved: "This text is missing from the page." [S1]`,
  "## Contradictions",
  "No conflicts found. https://wrong.example/foo",
].join("\n\n");

export function useResearch(options: { storage?: boolean } = {}) {
  const web = useTestWeb();
  let s: SandboxStack;
  let storage: TestStorage | undefined;
  beforeAll(async () => {
    if (options.storage) storage = await startTestStorage();
    s = await startSandboxStack({ env: { ...web.env(), ...storage?.env } });
  }, 240_000);
  afterAll(async () => {
    try {
      await s?.stop();
    } finally {
      await storage?.stop();
    }
  });
  async function start(opts: { depth?: ResearchDepth; channel?: boolean; subject?: string } = {}) {
    const bot = await s.newBot(`Nova${randomUUID().slice(0, 8)}`);
    await ok(
      s.victor.request("PATCH", `/api/v1/agents/${bot.id}/capabilities`, { internet: true }) as Promise<Res>,
    );
    let conversationId = bot.dm;
    if (opts.channel) {
      conversationId = (
        await ok(
          s.victor.request("POST", "/api/v1/channels", {
            name: `research-${randomUUID().slice(0, 8)}`,
            visibility: "public",
          }) as Promise<Res>,
        )
      ).id;
      for (const member of [
        { kind: "agent", id: bot.id },
        { kind: "user", id: s.samId },
        { kind: "user", id: s.alexId },
      ]) {
        await ok(
          s.victor.request("POST", `/api/v1/channels/${conversationId}/members`, member) as Promise<Res>,
        );
      }
    }
    const username = (await s.su.query("select username from app.agents where id=$1", [bot.id])).rows[0]
      .username as string;
    const event = await deliverTaskTurn(s, {
      agentId: bot.id,
      who: s.sam,
      conversationId,
      handle: opts.channel ? username : null,
      text: "Research this for me",
    });
    expect(event.turn.tools).toContain("ocw_research_start");
    const call = (event: Json, route: string, params: Record<string, unknown>) =>
      s.cell(`/${route}`, { eventId: event.eventId, agentId: bot.id, ...params });
    const response = await call(event, "research/start", {
      question: opts.subject ?? question,
      depth: opts.depth,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toMatchObject({ ok: true });
    const id = (await s.su.query("select task_id from app.agent_turns where event_id=$1", [event.eventId]))
      .rows[0].task_id as string;
    const run = async () =>
      (await s.su.query("select * from app.research_runs where task_id=$1", [id])).rows[0] as Json;
    const messages = async () => {
      const body = await ok(
        s.sam.request("GET", `/api/v1/conversations/${conversationId}/messages`) as Promise<Res>,
      );
      return body.messages as Json[];
    };
    const card = async () => (await messages()).find((m) => m.card?.task?.taskId === id)?.card;
    const done = async (e: Json) => {
      await ok(reportTurnDone(s, e.eventId, "replied", { agentId: bot.id }));
    };
    const next = async (e: Json) => {
      await done(e);
      await drainTaskJobs(s);
      const ev = (await taskEvents(s, id)).at(-1);
      expect(ev?.eventId).toBeTruthy();
      expect(ev?.eventId).not.toBe(e.eventId);
      return ev!;
    };
    const planned = async () => {
      const planning = await next(event);
      expect((await call(planning, "research/plan", { subQuestions: plan })).body).toMatchObject({
        ok: true,
      });
      return next(planning);
    };
    const note = { subQuestion: 1, quote, finding: "The checklist is in the handbook.", sourceId: "S1" };
    const read = async (e: Json) => {
      const read = await call(e, "web/read", { targets: [web.page()] });
      expect(read.body).toMatchObject({ pages: [{ sourceId: "S1", outcome: "read" }] });
    };
    const collect = async () => {
      const e = await planned();
      await read(e);
      expect((await call(e, "research/note", note)).body).toMatchObject({ ok: true });
      return e;
    };
    return {
      s,
      event,
      id,
      conversationId,
      call,
      done,
      next,
      planned,
      collect,
      read,
      note,
      run,
      messages,
      card,
      task: () => taskRow(s, id),
      stop: (who = s.sam) => who.request("POST", `/api/v1/bot-tasks/${id}/stop`, {}),
    };
  }
  return { start, stack: () => s, page: web.page };
}
