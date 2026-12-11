import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { TestClient } from "../../testing";
import type { FakeDevice } from "../../testing-device";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";
import {
  continueAs,
  deliverTaskTurn,
  drainTaskJobs,
  reportTurnDone,
  startTaskFor,
  taskEvents,
} from "../../testing-tasks";
import { connectWithProject, pairDevice, startSession } from "../../testing-workzone";

/**
 * 07.23-20 (D-07, R8; AGS-06; T-07.23-20-01 … 04): the per-viewer names behind origin chips. A bot message carries
 * `origin { kind, refId }` everywhere (07.23-16); REST reads add `name` (and an automation's `trigger`) for each viewer,
 * decided at read time by the module that owns the source: the automation module's own read decision, `work_session.read`
 * through the resolver, the readability of a task's conversation. A viewer who cannot read the source gets `name: null`
 * (the chip shows the kind only). Names never ride a realtime frame. Real PostgreSQL + Redis + pg-boss; Víctor Ruiz
 * (admin) and Sam Lee (standard) in organization A, Eve (admin) in organization B; the team bot Tobi in public #ops and
 * Scout (long tasks) in public #eng and in Sam's DM. The Work Zone and consult cases stamp a real bot reply's origin
 * columns directly (07.23-16 proves the stamping per trigger; here only the naming is under test).
 */

let s: SandboxStack;
let tobiId: string;
let opsId: string;
let engId: string;
/** Messages the earlier cases made, for the batched lookup (Task 3). */
const made: Record<
  "automationReply" | "personMessage" | "channelTaskReply" | "dmTaskReply" | "consultReply",
  string
> = {
  automationReply: "",
  personMessage: "",
  channelTaskReply: "",
  dmTaskReply: "",
  consultReply: "",
};
let device: FakeDevice | undefined;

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
  engId = await channel("eng", [s.scoutId], [s.samId]);
}, 240_000);

afterAll(async () => {
  await device?.close().catch(() => {});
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
    made.automationReply = replyId;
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
    made.personMessage = mine.id as string;
    expect((await restMessage(s.victor, opsId, mine.id as string)).origin ?? null).toBeNull();
    expect((await threadReply(s.victor, mine.id as string, answer)).origin).toEqual({
      kind: "mention",
      refId: null,
    });
  });
});

// ---------------------------------------------------------------- Task 2: tasks, Work Zone sessions, consults

/** A long task's next turn (continued, done, then due): Scout's continuation event. */
async function continuation(who: TestClient, conversationId: string, goal: string, handle?: string | null) {
  const { taskId, event } = await startTaskFor(s, {
    who,
    conversationId,
    goal,
    ...(handle === undefined ? {} : { handle }),
  });
  expect((await continueAs(s, event)).body).toMatchObject({ ok: true });
  expect((await reportTurnDone(s, event.eventId as string)).status).toBe(200);
  expect(await drainTaskJobs(s)).toBeGreaterThan(0);
  const [next] = (await taskEvents(s, taskId)) as [Json];
  expect(next).toBeDefined();
  return { taskId, next };
}

/** A real Scout reply in #eng (Víctor asks), then its stored origin rewritten to `kind` + `refId`. */
async function stampedReply(kind: string, refId: string) {
  const ev = await deliverTaskTurn(s, { who: s.victor, conversationId: engId, text: "status?" });
  const replyId = await replyTo(ev, "All green.");
  await s.su.query("update app.messages set origin_kind = $2, origin_ref = $3 where id = $1", [
    replyId,
    kind,
    refId,
  ]);
  return { rootId: ev.message.id as string, replyId };
}

describe("a task's origin is named for readers of the task's conversation (D-07)", () => {
  it("in a channel: every reader of #eng (Víctor, who asked, and Sam) sees the goal on the continuation reply", async () => {
    const { taskId, next } = await continuation(s.victor, engId, "Sort the backlog by impact");
    const replyId = await replyTo(next, "Sorted the first twenty items.");
    made.channelTaskReply = replyId;
    const root = next.thread.rootMessageId as string;
    for (const who of [s.victor, s.sam]) {
      expect((await threadReply(who, root, replyId)).origin).toEqual({
        kind: "task",
        refId: taskId,
        name: "Sort the backlog by impact",
      });
    }
    expect(Object.keys((await createdFrame(engId, replyId)).origin as Json)).not.toContain("name");
  });

  it("in Sam's DM with Scout: Sam sees the goal (nobody else reads that chat)", async () => {
    const { taskId, next } = await continuation(s.sam, s.samDm, "Draft the onboarding checklist", null);
    const replyId = await replyTo(next, "First draft is ready.");
    made.dmTaskReply = replyId;
    expect((await restMessage(s.sam, s.samDm, replyId)).origin).toEqual({
      kind: "task",
      refId: taskId,
      name: "Draft the onboarding checklist",
    });
  });
});

describe("a Work Zone origin is named only for viewers who may read the session (`work_session.read`, D-07)", () => {
  let sessionId: string;
  let title: string;
  let rootId: string;
  let replyId: string;

  it("Víctor's session on his laptop; a Scout reply in #eng carries it as its origin", async () => {
    const paired = await pairDevice(s.stack, s.victor, "victor-laptop");
    const connected = await connectWithProject(s.stack, s.victor, paired.token, {
      localId: "lp_billing-api",
      name: "billing-api",
    });
    device = connected.device;
    sessionId = await startSession(s.victor, device, connected.projectId, { title: "Fix the invoice test" });
    title = (await s.su.query("select title from app.work_sessions where id = $1", [sessionId])).rows[0]
      .title as string;
    expect(title).toBe("Fix the invoice test");
    ({ rootId, replyId } = await stampedReply("work_session", sessionId));
  });

  it("Víctor (in the session's audience) sees its title", async () => {
    expect((await threadReply(s.victor, rootId, replyId)).origin).toEqual({
      kind: "work_session",
      refId: sessionId,
      name: title,
    });
  });

  it("Sam reads #eng but not the session: `name: null`", async () => {
    expect((await threadReply(s.sam, rootId, replyId)).origin).toEqual({
      kind: "work_session",
      refId: sessionId,
      name: null,
    });
  });
});

describe("a consult origin is never named (the chip says “Asked by another agent”)", () => {
  it("`name: null` for every reader, the chain id kept", async () => {
    const chainId = randomUUID();
    const { rootId, replyId } = await stampedReply("consult", chainId);
    made.consultReply = replyId;
    for (const who of [s.victor, s.sam]) {
      expect((await threadReply(who, rootId, replyId)).origin).toEqual({
        kind: "consult",
        refId: chainId,
        name: null,
      });
    }
  });
});

// ---------------------------------------------------------------- Task 3: the batched lookup for live messages

const origins = (as: TestClient, ids: string[]) =>
  as.request("GET", `/api/v1/origins?ids=${ids.join(",")}`) as Promise<Res>;

describe("GET /api/v1/origins: a live message's chip gets its name with one small batched request (R8)", () => {
  it("as Víctor: his automation reply and the channel task named, the consult null; a person's message and Sam's DM omitted", async () => {
    const body = await ok(
      origins(s.victor, [
        made.automationReply,
        made.channelTaskReply,
        made.consultReply,
        made.personMessage,
        made.dmTaskReply,
      ]),
    );
    expect(body).toEqual({
      origins: {
        // 07.23-33: with the kind-level trigger, so a live chip says "From scheduled task".
        [made.automationReply]: { name: "Morning summary", trigger: "schedule" },
        [made.channelTaskReply]: { name: "Sort the backlog by impact" },
        [made.consultReply]: { name: null },
      },
    });
  });

  it("as Sam: the automation's name is withheld (null), its kind-level trigger kept; his own DM task is named", async () => {
    const body = await ok(origins(s.sam, [made.automationReply, made.dmTaskReply]));
    expect(body).toEqual({
      origins: {
        [made.automationReply]: { name: null, trigger: "schedule" },
        [made.dmTaskReply]: { name: "Draft the onboarding checklist" },
      },
    });
  });

  it("repeated ids collapse; more than 50 distinct ids, none or a malformed one is a 400", async () => {
    expect(await ok(origins(s.victor, [made.automationReply, made.automationReply]))).toEqual({
      origins: { [made.automationReply]: { name: "Morning summary", trigger: "schedule" } },
    });
    const many = Array.from({ length: 51 }, () => randomUUID());
    expect((await origins(s.victor, many)).status).toBe(400);
    expect(((await s.victor.request("GET", "/api/v1/origins?ids=")) as Res).status).toBe(400);
    expect((await origins(s.victor, ["not-an-id"])).status).toBe(400);
  });

  it("an unknown id is omitted, and organization B's admin gets nothing for A's messages", async () => {
    expect(await ok(origins(s.victor, [randomUUID()]))).toEqual({ origins: {} });
    expect(
      await ok(origins(s.eve, [made.automationReply, made.channelTaskReply, made.consultReply])),
    ).toEqual({ origins: {} });
  });

  it("a member who cannot read a channel gets none of its messages' origins", async () => {
    await s.su.query("update app.conversations set visibility = 'private' where id = $1", [engId]);
    await s.su.query(
      "delete from app.conversation_members where conversation_id = $1 and member_kind = 'user' and member_id = $2",
      [engId, s.alexId],
    );
    try {
      expect(await ok(origins(s.alex, [made.channelTaskReply, made.consultReply]))).toEqual({ origins: {} });
    } finally {
      await s.su.query("update app.conversations set visibility = 'public' where id = $1", [engId]);
    }
  });
});

// ---------------------------------------------------------------- 07.26-26 (D-20, D-37; UI-SPEC R3): import and onboarding

/** The origin-names registry, which every app built by the test stack has. */
const registry = () => {
  const names = core().originNames;
  if (!names) throw new Error("origin names are not wired");
  return names;
};

describe("an import chip is named with its source only for the import's owner (D-20, D-37)", () => {
  let importId: string;
  let chatId: string;
  let summaryId: string;

  it("Sam's import from ChatGPT: his agent's message in the import chat reads «ChatGPT» for him over REST and /origins", async () => {
    const botId = (await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)).agent
      .id as string;
    importId = (
      await ok(
        s.sam.request("POST", `/api/v1/agents/${botId}/imports`, {
          source: "paste",
          text: "## About me\nSam, support lead.\nEND OF EXPORT",
        }) as Promise<Res>,
      )
    ).importId as string;
    const view = await ok(s.sam.request("GET", `/api/v1/imports/${importId}`) as Promise<Res>);
    const applied = await ok(
      s.sam.request("POST", `/api/v1/imports/${importId}/apply`, {
        itemIds: (view.preview.items as Json[]).map((i) => i.id),
        previewHash: view.preview.hash,
      }) as Promise<Res>,
    );
    chatId = applied.chatId as string;
    expect(chatId).toBeTruthy();
    // The pasted answer joined a ChatGPT export (D-14): ChatGPT is the source the chip names.
    await s.su.query("update app.assistant_imports set source = 'chatgpt' where id = $1", [importId]);
    summaryId = (
      await s.su.query("select summary_message_id from app.assistant_imports where id = $1", [importId])
    ).rows[0].summary_message_id as string;

    expect((await restMessage(s.sam, chatId, summaryId)).origin).toEqual({
      kind: "import",
      refId: importId,
      name: "ChatGPT",
    });
    expect(await ok(origins(s.sam, [summaryId]))).toEqual({ origins: { [summaryId]: { name: "ChatGPT" } } });
    // The realtime frame carries the kind and the id, never the name.
    expect(Object.keys((await createdFrame(chatId, summaryId)).origin as Json)).not.toContain("name");
  });

  it("in anyone else's transaction the import resolver answers nothing for it, so the chip shows its kind only", async () => {
    const ref = [{ kind: "import" as const, refId: importId }];
    for (const [organizationId, userId] of [
      [s.orgA, s.victorId],
      [s.orgA, s.alexId],
      [s.orgB, s.eveId],
    ] as const) {
      const found = await core().db.withTenant({ organizationId, userId }, (tx) =>
        registry().resolve(tx, userId, ref),
      );
      expect(found.get("import")?.size ?? 0, userId).toBe(0);
    }
    const mine = await core().db.withTenant({ organizationId: s.orgA, userId: s.samId }, (tx) =>
      registry().resolve(tx, s.samId, ref),
    );
    expect(mine.get("import")?.get(importId)).toEqual({ name: "ChatGPT" });
    // Víctor (the admin) does not read Sam's agent chat: the lookup omits the message altogether.
    expect(await ok(origins(s.victor, [summaryId]))).toEqual({ origins: {} });
  });
});

describe("an onboarding origin is never named (the chip says “Interview”)", () => {
  it("`name: null` for every reader, and no resolver is asked", async () => {
    const ref = randomUUID();
    const { rootId, replyId } = await stampedReply("onboarding", ref);
    const resolve = vi.spyOn(registry(), "resolve");
    try {
      for (const who of [s.victor, s.sam]) {
        expect((await threadReply(who, rootId, replyId)).origin).toEqual({
          kind: "onboarding",
          refId: ref,
          name: null,
        });
      }
      expect(await ok(origins(s.victor, [replyId]))).toEqual({ origins: { [replyId]: { name: null } } });
      for (const call of resolve.mock.calls) {
        expect(call[2].some((r) => r.kind === "onboarding")).toBe(false);
      }
    } finally {
      resolve.mockRestore();
    }
  });
});
