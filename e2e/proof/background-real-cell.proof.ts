import { randomUUID } from "node:crypto";
import { type APIRequestContext, type APIResponse, expect, test } from "@playwright/test";
import { Agent, AgentList, CreatePersonalBotResponse } from "../../packages/contracts/src/agent";
import {
  AgentChannelSubagentStopResponse,
  BackgroundTaskView,
  MissionView,
} from "../../packages/contracts/src/background-tasks";
import { taskStopSentence } from "../../packages/contracts/src/bot-tasks";
import { ChannelSummary, Message, MessagePage, ThreadResponse } from "../../packages/contracts/src/chat";
import { Id } from "../../packages/contracts/src/common";
import { SetupResponse } from "../../packages/contracts/src/identity";
import { BackgroundProofSnapshot as snapshot } from "../../packages/contracts/src/testing-background-proof";
import {
  type InstalledHolder,
  type Reported,
  validateRunning,
  withInstalledCell,
} from "../../scripts/background-proof-host.mjs";
import { agreements, dateAgreement } from "../support/background-work";
import { asSuperuser } from "../support/superuser";
import { checkProjectActivity } from "./project-activity";

async function read<T>(res: APIResponse, schema: { parse(value: unknown): T }): Promise<T> {
  expect(res.ok(), `Local request returned HTTP ${res.status()}`).toBe(true);
  return schema.parse(await res.json());
}
const post = async <T>(
  api: APIRequestContext,
  path: string,
  data: unknown,
  schema: { parse(value: unknown): T },
) => read(await api.post(`/api/v1${path}`, { data }), schema);

test("one installed bot runs private siblings independently and closes every lane on root Stop", async ({
  request: api,
}) => {
  const plan = validateRunning(process.env);
  const upstream = `http://127.0.0.1:${plan.model}/__fake/background`;
  const { user, organization } = await post(
    api,
    "/setup",
    {
      token: process.env.OCW_SETUP_TOKEN,
      name: "Local Owner",
      email: "owner@offline.example.test",
      orgName: "Local review",
      password: `${randomUUID()}-test`,
    },
    SetupResponse,
  );
  const { id: agentId } = await post(
    api,
    "/agents",
    {
      username: "reviewer",
      name: "Reviewer",
      instructions: "Review the assigned dates.",
      modelProvider: "mock",
      modelId: "mock-1",
    },
    Agent,
  );

  // The owner bot exists before the gateway starts. A child never provisions a bot or joins a chat.
  const personal = await post(
    api,
    "/agents/personal",
    {
      name: "Date assistant",
      instructions: "Review only the agreed date.",
      modelProvider: "mock",
      modelId: "mock-1",
    },
    CreatePersonalBotResponse,
  );
  const ownerBot = personal.agent.id;
  expect((await api.post(`/api/v1/agents/${ownerBot}/onboarding`, { data: { action: "skip" } })).ok()).toBe(
    true,
  );
  async function review(holder: InstalledHolder, reported: Reported, cancel: boolean) {
    const client = agreements(api, ownerBot);
    const nonce = randomUUID();
    const terms = dateAgreement("2026-01-01", "private");
    terms.objective = `Check the due date for case ${nonce}`;
    const agreement = await client.start(terms);
    const { id } = agreement;
    const criterion = Id.parse(agreement.criteria[0]?.id);
    const history = async () =>
      (
        await read(await api.get(`/api/v1/conversations/${personal.dmId}/messages`), MessagePage)
      ).messages.map((m) => m.id);
    const before = await history();
    expect(
      (
        await api.post(`${upstream}/proof`, {
          data: { kind: cancel ? "heldReview" : "review", id, criterion, nonce },
        })
      ).status(),
    ).toBe(201);
    await client.decide(agreement, "review");
    const stage = cancel ? "reviewStarted" : "reviewed";
    const ready = await api.get(`${upstream}/proof/${id}/${stage}`, { timeout: 65000 });
    const { events } = snapshot.parse(await ready.json());
    if (!ready.ok()) {
      const current = await client.read(id);
      throw new Error(
        `Private review returned HTTP ${ready.status()} with ${events.map((e) => e.event).join(", ") || "no provider activity"} and result ${current.lastResult}.`,
      );
    }
    const record = async () =>
      (
        await asSuperuser<{
          event: string;
          state: string;
          valid: boolean;
        }>(
          `select t.event_id as event,x.state,
       (x.admitted_at is not null and x.helper_id is null and t.task_id is null and t.done_at is not null
        and t.private_kind='review' and t.agent_id=$2 and t.user_id=$3 and t.conversation_id=$4
        and x.organization_id=t.organization_id and q.organization_id=t.organization_id
        and (case when $6::boolean then x.assessment is null and t.stopped_at is not null and q.state='cancelled'
          else x.assessment->'items'->0->>'criterionId'=$5
            and x.assessment->'items'->0->>'outcome'='review' and q.state='completed' end)) as valid
       from app.background_occurrences q join app.background_executions x on x.occurrence_id=q.id
       join app.agent_turns t on t.event_id=x.event_id
       where q.follow_up_id=$1`,
          [id, ownerBot, user.id, personal.dmId, criterion, cancel],
        )
      ).rows;
    const executions = await record();
    expect(executions.length).toBe(1);
    const event = Id.parse(executions[0]?.event);
    if (cancel) {
      expect(executions[0]?.state).toBe("admitted");
      const stopped = await client.decide(await client.read(id), "stop");
      expect(stopped.status).toBe("stopped");
      const result = await api.get(`${upstream}/proof/${id}/reviewStopped`, { timeout: 65000 });
      expect(result.ok()).toBe(true);
    }
    await reported(event);
    const digest = holder(event, ownerBot, organization.id, event);
    expect(digest).toBeTruthy();
    expect(await record()).toEqual([{ event, state: cancel ? "cancelled" : "completed", valid: true }]);
    expect(await history()).toEqual(before);
    const after = await client.read(id);
    expect(after.status).toBe(cancel ? "stopped" : "active");
    if (!cancel) {
      expect(after.lastResult).toBe("needs_review");
      expect(after.criteria[0]?.outcome).toBe("review");
    }
    const final = await read(await api.get(`${upstream}/proof`), snapshot);
    expect(final.events.map((e) => e.event)).toEqual(cancel ? ["start", "abort"] : ["reviewed"]);
    console.log(
      "review session digest",
      digest?.slice(0, 16),
      cancel ? "stopped upstream, no public reply" : "tool-free, checked, no public reply",
    );
    return digest;
  }

  // A cell bearer from before the private subscription cannot admit even
  // one private event. No fixture ever mints an approval or task event.
  const legacy = await api.post("/agent-channel/v1/background/admit", {
    headers: { authorization: `Bearer ${process.env.OCW_CELL_TOKEN}` },
    data: {
      agentId,
      connectionId: randomUUID(),
      eventId: randomUUID(),
      laneId: randomUUID(),
    },
  });
  expect(legacy.status()).toBe(404);

  async function run(kind: "reverse" | "one" | "root", holder: InstalledHolder, reported: Reported) {
    const id = randomUUID(),
      first = randomUUID(),
      second = randomUUID();
    const { id: conversationId } = await post(
      api,
      "/channels",
      { name: `dates-${kind}`, visibility: "private", layout: "text" },
      ChannelSummary,
    );
    const join = await api.post(`/api/v1/channels/${conversationId}/members`, {
      data: { kind: "agent", id: agentId },
    });
    expect(join.ok()).toBe(true);
    const objective = `Review the dates [[bg-parent:${id}]]`;
    const { id: anchor } = await post(
      api,
      `/conversations/${conversationId}/messages`,
      { body: objective, clientMessageId: randomUUID() },
      Message,
    );
    const draft = await post(
      api,
      `/background/${agentId}/missions`,
      {
        conversationId,
        rootMessageId: anchor,
        requestId: randomUUID(),
        plan: {
          objective,
          criteria: ["Read the west date", "Read the east date", "Verify both dates"].map((label) => ({
            id: randomUUID(),
            label,
          })),
          assumptions: ["Use the shared note"],
          steps: ["Check each date", "Compare the results"],
        },
      },
      MissionView,
    );
    expect(
      (
        await api.post(`${upstream}/proof`, { data: { id, first, second, anchor, queued: kind === "root" } })
      ).status(),
    ).toBe(201);
    const accepted = await post(
      api,
      `/missions/${draft.id}/decisions`,
      {
        action: "accept",
        requestId: randomUUID(),
        expectedVersion: draft.version,
        actionHash: draft.actionHash,
      },
      MissionView,
    );
    const taskId = Id.parse(accepted.taskId);
    const root = `/api/v1/bot-tasks/${taskId}`;
    // Inspect the disposable ledger read-only. No cookie, event body,
    // assignment or tool response is passed through this observation.
    async function ledger() {
      const { rows } = await asSuperuser<{
        event: string;
        lane: string;
        state: string;
        pending: number;
        accepted: boolean;
        bound: boolean;
      }>(
        `select x.event_id as event,x.lane_id as lane,x.state,jsonb_array_length(h.mailbox) as pending,
           x.admitted_at is not null as accepted,
           (t.private_kind='helper' and t.agent_id=$2 and t.user_id=$3 and t.conversation_id=$4 and t.task_id=$1
             and t.organization_id=h.organization_id and x.parent_event_id=h.parent_event_id) as bound
           from app.task_helpers h join app.background_executions x on x.helper_id=h.id
           join app.agent_turns t on t.event_id=x.event_id where h.task_id=$1 order by h.slot,x.ordinal`,
        [taskId, agentId, user.id, conversationId],
      );
      expect(rows).toHaveLength(2);
      expect(new Set(rows.map((r) => r.lane)).size).toBe(2);
      expect(rows.every((r) => r.bound && r.accepted)).toBe(true);
      return rows;
    }
    const detail = async () => read(await api.get(`${root}/background`), BackgroundTaskView);
    async function parentReport() {
      const current = await asSuperuser<{ event: string }>(
        `select k.current_event_id as event from app.bot_tasks k
          join app.agent_turns t on t.event_id=k.current_event_id and t.task_id=k.id
          where k.id=$1 and t.private_kind is null and t.agent_id=$2 and t.conversation_id=$3 and t.user_id=$4`,
        [taskId, agentId, conversationId, user.id],
      );
      const event = Id.parse(current.rows[0]?.event);
      await reported(event);
      return event;
    }
    const parentMessages = new Map<string, string>();
    async function verifyParent(body: string) {
      const event = await parentReport();
      const posts = await asSuperuser<{ id: string }>(
        `select m.id from app.messages m join app.agent_turns t on t.event_id = $1
          where t.done_at is not null and t.private_kind is null and t.task_id=$2 and m.organization_id=t.organization_id
            and m.conversation_id=t.conversation_id and m.author_id=t.agent_id and m.author_kind='agent'
            and m.client_message_id='evt:'||t.event_id::text and m.body=$3`,
        [event, taskId, body],
      );
      expect(posts.rows.length, "Missing or altered parent response").toBe(1);
      parentMessages.set(Id.parse(posts.rows[0]?.id), body);
    }
    const transcript = async (blocked = false) => {
      const page = await read(await api.get(`/api/v1/conversations/${conversationId}/messages`), MessagePage);
      const thread = await read(await api.get(`/api/v1/messages/${anchor}/thread`), ThreadResponse);
      const rows = [...new Map([...page.messages, ...thread.replies].map((m) => [m.id, m])).values()];
      const authored = rows.filter((m) => m.authorKind === "agent");
      // The fixed parent sentences must have the exact controlling turn's
      // idempotency key. Fail without printing a mismatched message body.
      expect(parentMessages.size).toBe(blocked ? 2 : 1);
      for (const [id, text] of parentMessages)
        expect(
          authored.some(
            (m) =>
              m.id === id && m.authorId === agentId && m.threadId === anchor && m.body === text && !m.card,
          ),
        ).toBe(true);
      expect(authored.length).toBe(parentMessages.size + (blocked ? 2 : 1));
      const cards = authored.filter((m) => m.card?.kind === "task");
      expect(cards.length).toBe(1);
      const card = cards[0]?.card;
      if (blocked) {
        const end = authored.find((m) => !m.card && !parentMessages.has(m.id));
        expect(end?.authorId).toBe(agentId);
        expect(end?.threadId).toBe(anchor);
        expect(end?.body.replace(/^@\S+ /, "")).toBe(
          taskStopSentence("blocked", { maxTurns: accepted.maxTurns, maxHours: accepted.maxHours }),
        );
      }
      expect(card).toMatchObject({ kind: "task", task: { taskId, kind: "task", requesterId: user.id } });
      expect(JSON.stringify(rows)).not.toMatch(
        /PRIVATE_PROOF_OUTPUT|Review the deadline for record|West confirmed|East confirmed|Review the second date/,
      );
      return card?.task;
    };
    async function signal(stage: string) {
      const res = await api.get(`${upstream}/proof/${id}/${stage}`, { timeout: 65000 });
      const { events } = snapshot.parse(await res.json());
      if (!res.ok()) {
        const d = await detail();
        throw new Error(
          `${kind} failed at ${stage} (HTTP ${res.status()}). Provider events ${events.map((e) => e.event).join(", ")}. Task ${d.mission?.taskStatus}, ${d.unavailable ?? "available"}, slots ${d.helpers.map((h, i) => h.status + (h.assignment?.includes(i ? second : first) ? " (matched)" : " (no match)")).join(", ")}.`,
        );
      }
      expect(
        events.some((e) =>
          ["expired", "missing", "rejected", "crossed", "no_assignment", "no_parent"].includes(e.event),
        ),
      ).toBe(false);
      return events;
    }
    async function release(lane: string) {
      expect((await api.post(`${upstream}/release`, { data: { lane } })).status()).toBe(204);
    }
    try {
      await signal("overlap");
      await signal(kind === "root" ? "queued" : "yield");
      await verifyParent("I will compare the dates when both checks have finished.");
      const held = await detail();
      const active = await ledger();
      const holders = active.map(({ event, lane }) => holder(event, agentId, organization.id, lane));
      expect(holders.every(Boolean), "Missing private session receipt").toBe(true);
      expect(new Set(holders).size, "Each held execution must own its own session").toBe(2);
      console.log(kind, "session digests", holders.map((v) => v?.slice(0, 16)).join(", "));
      expect(active.map((row) => [row.state, row.pending])).toEqual([
        ["admitted", kind === "root" ? 1 : 0],
        ["admitted", 0],
      ]);
      expect(held.helpers).toMatchObject([
        { slot: 1, name: "West", status: "running" },
        { slot: 2, name: "East", status: "running" },
      ]);
      expect(held.helpers[0]?.assignment).toContain(first);
      expect(held.helpers[1]?.assignment).toContain(second);
      const before = await transcript();
      // One accepted parent turn plus two separately admitted helpers. A
      // private result and the parent's wait do not spend an extra turn.
      expect(before?.turnsUsed).toBe(3);
      if (kind === "root") {
        expect((await api.post(`${root}/stop`)).ok()).toBe(true);
        const events = await signal("bothStopped");
        const queue = events.findIndex((e) => e.event === "queued");
        expect(events.slice(0, queue).filter((e) => e.event === "start")).toHaveLength(2);
        expect(events.slice(queue + 1).filter((e) => e.event === "abort")).toHaveLength(2);
        expect(events.filter((e) => e.event === "abort")).toHaveLength(2);
        expect(events.some((e) => e.event === "reported" || e.event === "release")).toBe(false);
        const stopped = await detail();
        expect((await ledger()).map((row) => [row.state, row.pending])).toEqual([
          ["cancelled", 0],
          ["cancelled", 0],
        ]);
        expect(stopped.mission?.taskStatus).toBe("stopped");
        expect(stopped.helpers.map((h) => h.status)).toEqual(["stopped", "stopped"]);
        expect((await transcript())?.turnsUsed).toBe(3);
      } else {
        if (kind === "one") {
          const stopped = await read(
            await api.post(`${root}/helpers/${held.helpers[0]?.id}/stop`, {
              data: { requestId: randomUUID() },
            }),
            AgentChannelSubagentStopResponse,
          );
          expect(stopped).toMatchObject({ ok: true, status: "stopped" });
          await signal("firstStopped");
          expect((await detail()).helpers.map((h) => h.status)).toEqual(["stopped", "running"]);
        }
        await release(second);
        await signal("secondReturned");
        const east = await detail();
        expect(east.helpers[1]?.claims[0]?.text).toBe("East confirmed");
        if (kind === "reverse") {
          expect(east.helpers[0]?.status).toBe("running");
          expect((await transcript())?.turnsUsed).toBe(3);
          await release(first);
          await signal("firstReturned");
        }
        const events = await signal("finished");
        await verifyParent("Which date should I use for the delivery?");
        const starts = events.filter((e) => e.event === "start");
        const releases = events.filter((e) => e.event === "release");
        expect(new Set(starts.map((e) => e.lane))).toEqual(new Set([first, second]));
        expect(starts).toHaveLength(2);
        expect(releases.map((e) => e.lane)).toEqual(kind === "reverse" ? [second, first] : [second]);
        expect(starts.every((e) => e.at <= (releases[0]?.at ?? 0))).toBe(true);
        expect(events.filter((e) => e.event === "abort").map((e) => e.lane)).toEqual(
          kind === "reverse" ? [] : [first],
        );
        const done = await detail();
        expect((await ledger()).map((row) => row.state)).toEqual([
          kind === "one" ? "cancelled" : "completed",
          "completed",
        ]);
        expect(done.helpers[0]?.id).toBe(held.helpers[0]?.id);
        expect(done.helpers[0]?.claims.map((c) => c.text)).toEqual(
          kind === "reverse" ? ["West confirmed"] : [],
        );
        expect(done.helpers[1]?.claims.map((c) => c.text)).toEqual(["East confirmed"]);
        expect(done.mission?.outcome).toBe("blocked");
        expect((await transcript(true))?.turnsUsed).toBe(4);
      }
      const { events } = await read(await api.get(`${upstream}/proof`), snapshot);
      console.log(
        kind,
        events
          .map(
            (e) => `${e.lane === first ? "west" : e.lane === second ? "east" : "parent"} ${e.event} ${e.at}`,
          )
          .join(", "),
      );
      expect(events.filter((e) => e.event === "start")).toHaveLength(2);
      expect(events.filter((e) => e.event === "unmatched")).toHaveLength(0);
    } finally {
      const state = await detail();
      if (state.mission?.taskStatus === "running" || state.mission?.taskStatus === "waiting")
        await api.post(`${root}/stop`);
    }
  }
  await withInstalledCell(async (holder, reported) => {
    const list = await read(await api.get("/api/v1/agents"), AgentList);
    const original = [agentId, ownerBot].sort();
    expect(
      list.agents
        .filter((a) => a.status === "ready")
        .map((a) => a.id)
        .sort(),
    ).toEqual(original);
    const checked = await test.step("private date review", () => review(holder, reported, false));
    const stopped = await test.step("cancel a private review in flight", () =>
      review(holder, reported, true));
    expect(stopped).not.toBe(checked);
    for (const kind of ["reverse", "one", "root"] as const)
      await test.step(kind, () => run(kind, holder, reported));
    await test.step("project tools, DM activity and selected connector account", () =>
      checkProjectActivity(api, user.id, ownerBot, personal.dmId));
    const after = await read(await api.get("/api/v1/agents"), AgentList);
    expect(after.agents.map((a) => a.id).sort()).toEqual(original);
  });
});
