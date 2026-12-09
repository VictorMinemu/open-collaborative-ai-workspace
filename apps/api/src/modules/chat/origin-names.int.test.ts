import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.23-20 (D-07, R8; AGS-06; T-07.23-20-01 … 04): the per-viewer names behind origin chips. A bot message carries
 * `origin { kind, refId }` everywhere (07.23-16); REST reads add `name` (and an automation's `trigger`) for each viewer,
 * decided at read time by the module that owns the source: the automation module's own read decision, `work_session.read`
 * through the resolver, the readability of a task's conversation. A viewer who cannot read the source gets `name: null`
 * (the chip shows the kind only). Names never ride a realtime frame. Real PostgreSQL + Redis + pg-boss; Víctor Ruiz
 * (admin) and Sam Lee (standard) in organization A, Eve (admin) in organization B; the team bot Tobi in public #ops.
 */

let s: SandboxStack;
let tobiId: string;
let opsId: string;

const core = () => s.stack.built.core;
const drain = () => core().jobs.drain("automation.fire", { max: 50 });

async function channel(name: string, botIds: string[], people: string[] = []): Promise<string> {
  const id = (
    await ok(s.victor.request("POST", "/api/v1/channels", { name, visibility: "public" }) as Promise<Res>)
  ).id as string;
  for (const botId of botIds) {
    await ok(
      s.victor.request("POST", `/api/v1/channels/${id}/members`, {
        kind: "agent",
        id: botId,
      }) as Promise<Res>,
    );
  }
  for (const userId of people) {
    await ok(
      s.victor.request("POST", `/api/v1/channels/${id}/members`, {
        kind: "user",
        id: userId,
      }) as Promise<Res>,
    );
  }
  return id;
}

/** The `message.created` payload of one message on its conversation's stream. */
const createdFrame = async (conversationId: string, messageId: string) => {
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'message.created' and payload->'message'->>'id' = $2",
      [`conv:${conversationId}`, messageId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0].payload.message as Json;
};

/** One top-level message as `as` reads it on the conversation's REST page. */
const restMessage = async (as: TestClient, conversationId: string, messageId: string) => {
  const page = await ok(
    as.request("GET", `/api/v1/conversations/${conversationId}/messages`) as Promise<Res>,
  );
  const m = (page.messages as Json[]).find((x) => x.id === messageId);
  expect(m, `message ${messageId} on the page`).toBeDefined();
  return m as Json;
};

/** One thread reply as `as` reads it through the thread route. */
const threadReply = async (as: TestClient, rootId: string, messageId: string) => {
  const thread = await ok(as.request("GET", `/api/v1/messages/${rootId}/thread`) as Promise<Res>);
  const m = (thread.replies as Json[]).find((x) => x.id === messageId);
  expect(m, `reply ${messageId} in the thread`).toBeDefined();
  return m as Json;
};

/** The cell's reply to a delivered event: flat in a DM, else in the event's thread. */
const replyTo = async (ev: Json, text = "Done.") => {
  const res = await s.cell("/messages", {
    agentId: ev.agent.id,
    conversationId: ev.conversation.id,
    threadRootMessageId: ev.conversation.kind === "channel" ? ev.thread.rootMessageId : null,
    inReplyToMessageId: ev.message.id,
    eventId: ev.eventId,
    text,
    idempotencyKey: `evt:${ev.eventId}:${randomUUID().slice(0, 6)}`,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body?.messageId as string;
};

const runEvent = async (runId: string) => {
  const rows = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.automation_run.v1' and payload->'automationRun'->>'runId' = $2 order by seq",
      [`cell:${s.orgA}`, runId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0].payload as Json;
};

beforeAll(async () => {
  s = await startSandboxStack();
  const { id } = await s.newBot("Tobi");
  tobiId = id;
  await s.su.query("update app.agents set status = 'ready' where id = $1", [tobiId]);
  opsId = await channel("ops", [tobiId], [s.samId]);
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  // Many turns run in this file; the bots' daily limit is not what is tested here.
  await s.su.query("delete from app.agent_usage_daily");
});

// ---------------------------------------------------------------- Task 1: automations

describe("tracer: a reader of a scheduled task sees its name on the reply; one who cannot sees only its kind (D-07, R8)", () => {
  let automationId: string;
  let anchorId: string;
  let replyId: string;

  it("Víctor's scheduled automation «Morning summary» runs in #ops and Tobi replies in the run's thread", async () => {
    automationId = (
      await ok(
        s.victor.request("POST", "/api/v1/automations", {
          name: "Morning summary",
          agentId: tobiId,
          instructions: "Summarise what happened overnight in #ops.",
          trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "Europe/Madrid" } },
          target: { kind: "channel", conversationId: opsId },
          maxRunsPerDay: 24,
        }) as Promise<Res>,
        201,
      )
    ).automation.id as string;
    const runId = (
      await ok(s.victor.request("POST", `/api/v1/automations/${automationId}/run`) as Promise<Res>, 202)
    ).runId as string;
    expect(await drain()).toBe(1);
    const ev = await runEvent(runId);
    anchorId = (await s.su.query("select anchor_message_id from app.automation_runs where id = $1", [runId]))
      .rows[0].anchor_message_id as string;
    expect(ev.thread.rootMessageId).toBe(anchorId);
    replyId = await replyTo(ev, "Overnight: two alerts, both resolved.");
  });

  it("Víctor (its owner) reads the reply named: kind, id, trigger `schedule` and «Morning summary»", async () => {
    expect((await threadReply(s.victor, anchorId, replyId)).origin).toEqual({
      kind: "automation",
      refId: automationId,
      trigger: "schedule",
      name: "Morning summary",
    });
    // The run's own card (a top-level message of #ops) is named for him the same way.
    expect((await restMessage(s.victor, opsId, anchorId)).origin).toEqual({
      kind: "automation",
      refId: automationId,
      trigger: "schedule",
      name: "Morning summary",
    });
  });

  it("Sam reads #ops but not the automation: the same reply has `name: null` and keeps the kind-level trigger", async () => {
    expect((await threadReply(s.sam, anchorId, replyId)).origin).toEqual({
      kind: "automation",
      refId: automationId,
      trigger: "schedule",
      name: null,
    });
    expect((await restMessage(s.sam, opsId, anchorId)).origin).toEqual({
      kind: "automation",
      refId: automationId,
      trigger: "schedule",
      name: null,
    });
  });

  it("an `automation.manage` holder reads it named too (the automation module's own read rule)", async () => {
    await s.su.query("update app.org_members set role = 'admin' where user_id = $1", [s.samId]);
    try {
      expect((await threadReply(s.sam, anchorId, replyId)).origin?.name).toBe("Morning summary");
    } finally {
      await s.su.query("update app.org_members set role = 'standard' where user_id = $1", [s.samId]);
    }
    expect((await threadReply(s.sam, anchorId, replyId)).origin?.name).toBeNull();
  });

  it("the reply's `message.created` frame carries `{ kind, refId }` and no name key", async () => {
    const frame = await createdFrame(opsId, replyId);
    expect(frame.origin).toEqual({ kind: "automation", refId: automationId });
    expect(Object.keys(frame.origin as Json)).not.toContain("name");
    expect(JSON.stringify(frame)).not.toContain("Morning summary");
  });

  it("a person's message and a person-started reply get no name key", async () => {
    const mine = await ok(
      s.victor.request("POST", `/api/v1/conversations/${opsId}/messages`, {
        body: "@tobi what is the queue depth?",
        mentions: [{ kind: "agent", id: tobiId }],
      }) as Promise<Res>,
    );
    const [ev] = (
      await s.su.query(
        `select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1'
           and payload->'message'->>'id' = $2`,
        [`cell:${s.orgA}`, mine.id],
      )
    ).rows.map((r) => r.payload as Json) as [Json];
    const answer = await replyTo(ev, "Twelve jobs.");
    expect((await restMessage(s.victor, opsId, mine.id as string)).origin ?? null).toBeNull();
    expect((await threadReply(s.victor, mine.id as string, answer)).origin).toEqual({
      kind: "mention",
      refId: null,
    });
  });
});
