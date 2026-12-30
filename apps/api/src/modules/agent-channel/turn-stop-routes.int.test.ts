import { randomUUID } from "node:crypto";
import { inspectionExample, sampleVisit } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { exampleMission } from "../../testing-missions";
import { codeOf, type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.23-27 (D-09, D-17; AGS-07, AGS-08; T-07.23-27-01, -02): Stop is platform-authoritative on EVERY Agent Channel cell
 * route that takes a turn's `eventId` (in its path or its body). For each route a turn is delivered, a person stops it
 * (`POST /api/v1/agent-turns/:eventId/stop`), and the cell then calls the route with that event id and an otherwise
 * valid body: the call is refused with the route's own "no live turn" answer (`turn_stopped`, `unknown_turn` or
 * `no_trigger`), and nothing in the database, the job queue or the sandbox service changed (no message, card, memory
 * write, board move, task step, consult, sandbox or browser action, file transfer or Work Zone action). Only
 * `/turns/:eventId/done` is accepted: it records the end (`outcome: "stopped"`) and never re-opens the turn.
 *
 * The routes are read from the running app (its OpenAPI document), so a new cell route with an `eventId` and no fixture
 * in `STOPPED_TURN_FIXTURES` fails here with its method and path: Stop stays authoritative as the API grows.
 *
 * Real PostgreSQL + Redis + pg-boss and the in-memory sandboxd. Cast: Sam Lee owns the personal agent Nova (his DM with
 * it is where most turns run); Víctor Ruiz (admin) owns the board #ops, where the team bot Scout works a card.
 */

const PREFIX = "/agent-channel/v1";

let s: SandboxStack;
let novaId: string;
let novaDm: string;
let opsId: string;
/** Every app table but the audit log (refusals are audited), and pg-boss's queued jobs. */
let worldSql: string;

/** A delivered turn the fixture acts on, and the person who stops it. */
interface StoppedTurn {
  ev: Json;
  eventId: string;
  agentId: string;
  conversationId: string;
  stopper: TestClient;
}

/** What a fixture's call answered: its status and the refusal code (an error code, or a 200 body's refusal). */
interface Outcome {
  status: number;
  code: string | null;
}

interface StoppedTurnFixture {
  /** Where the turn runs: Sam's DM with his personal agent Nova (default), or a card of the board #ops (Scout). */
  setup?: "nova_dm" | "board";
  /** The route's path with its params filled in (the fixture's key path by default). */
  path?: (t: StoppedTurn) => string;
  /** A body the route's schema accepts, naming the stopped turn. */
  body: (t: StoppedTurn) => Json;
  /** The refusal the route answers a stopped turn with. */
  expected: Outcome;
  /** Replaces the plain cell call (a route whose answer is not a refusal, e.g. typing that is dropped). */
  call?: (t: StoppedTurn, path: string, body: Json) => Promise<Outcome>;
  /** Tables the route legitimately writes for a stopped turn (only the accepted done signal: the turn's end). */
  writes?: string[];
  /** A further check on what the call did not (or did) change. */
  after?: (t: StoppedTurn) => Promise<void>;
}

/** The refusal in a cell answer: the error code (4xx/5xx), else a 200 body's own refusal, else null (it acted). */
function outcomeOf(r: Res): Outcome {
  const b = r.body ?? {};
  if (r.status >= 400) return { status: r.status, code: String(codeOf(r) ?? "") };
  if (b.ok === false) return { status: r.status, code: String(b.code ?? b.reason ?? "refused") };
  if (typeof b.refused === "string") return { status: r.status, code: b.refused };
  if (b.allowed === false || b.decision === "denied") return { status: r.status, code: String(b.reason) };
  return { status: r.status, code: null };
}

async function cellAt(method: string, path: string, body: unknown): Promise<Res> {
  const res = await fetch(`${s.stack.baseUrl}${PREFIX}${path}`, {
    method,
    headers: {
      authorization: "Bearer ocw-test-cell-token-sandbox-0123456789abcdef",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
}

/** Frames published on `topic` while `fn` runs (and a short settle after it). */
async function framesDuring<T>(topic: string, fn: () => Promise<T>, settleMs = 300) {
  const frames: Json[] = [];
  const off = await s.stack.built.core.realtime.listen(topic, (f) => frames.push(f as unknown as Json));
  try {
    const result = await fn();
    await new Promise((r) => setTimeout(r, settleMs));
    return { result, frames };
  } finally {
    await off();
  }
}

const turn = (t: StoppedTurn) => ({ eventId: t.eventId, agentId: t.agentId });
const anyId = () => randomUUID();
const NO_PRIVATE: Outcome = { status: 404, code: "not_found" };
const NO_PARENT: Outcome = { status: 200, code: "not_in_turn" };
const command = (t: StoppedTurn) => ({ ...turn(t), requestId: anyId() });
const admission = (t: StoppedTurn) => ({ ...turn(t), laneId: anyId(), connectionId: anyId() });
const STOPPED: Outcome = { status: 409, code: "turn_stopped" };
const UNKNOWN: Outcome = { status: 404, code: "unknown_turn" };
const NO_TRIGGER: Outcome = { status: 403, code: "no_trigger" };

/**
 * The routes that read the turn themselves (memory, memory files, boards) say why in their refusal's audit row:
 * `turn_stopped`, with ids only (the answer stays the route's own "no live turn").
 */
const auditedStopped = (action: string) => async (t: StoppedTurn) => {
  const rows = (
    await s.su.query(
      "select result, agent_id, metadata from app.audit_events where action = $1 and agent_id = $2 order by occurred_at desc limit 1",
      [action, t.agentId],
    )
  ).rows as Json[];
  expect(rows, `${action} audited`).toHaveLength(1);
  expect(rows[0]?.result).toBe("denied");
  expect(rows[0]?.metadata.reason).toBe("turn_stopped");
  if ("eventId" in (rows[0]?.metadata ?? {})) expect(rows[0]?.metadata.eventId).toBe(t.eventId);
};

/**
 * One fixture per cell route that takes an `eventId` (key = `<METHOD> <path>` as registered, below the Agent Channel
 * prefix). The coverage test below fails when the app registers such a route without a fixture here.
 */
const appScope = () => ({ appId: anyId(), releaseId: anyId(), generation: 1, digest: "1".repeat(64) });
const stoppedApp = {
  expected: { status: 200, code: "app_unavailable" },
  after: auditedStopped("bot.tool_call"),
};
const STOPPED_TURN_FIXTURES: Record<string, StoppedTurnFixture> = {
  // An ordinary turn never names an external generation. No live external subscription was negotiated.
  "POST /external/claim": {
    body: (t) => ({ ...turn(t), version: 1, connectionId: anyId(), generationId: anyId() }),
    expected: { status: 403, code: "forbidden" },
  },
  "POST /mini-apps/draft": {
    ...stoppedApp,
    body: (t) => ({ eventId: t.eventId, kind: "draft", ...inspectionExample }),
  },
  "POST /mini-apps/query": {
    ...stoppedApp,
    body: (t) => ({
      eventId: t.eventId,
      scope: appScope(),
      call: { op: "ocw.db.query", alias: "visits", query: {} },
    }),
  },
  "POST /mini-apps/change": {
    ...stoppedApp,
    body: (t) => ({
      eventId: t.eventId,
      scope: appScope(),
      call: { op: "ocw.db.create", alias: "visits", values: sampleVisit },
    }),
  },
  // Search and recall share a budget. A stopped turn may consume none of it.
  "POST /local-folders": {
    body: (t) => ({ ...turn(t), toolCallId: "folder-1", call: { op: "list" } }),
    expected: STOPPED,
  },
  "POST /local-folders/approved": { body: (t) => turn(t), expected: STOPPED },
  "POST /search": { body: (t) => ({ ...turn(t), query: "delivery" }), expected: STOPPED },
  "POST /search/memory": { body: (t) => ({ ...turn(t), query: "delivery" }), expected: STOPPED },
  "POST /search/recall": { body: (t) => ({ ...turn(t), from: "2026-01-01" }), expected: STOPPED },
  // Web and research calls must stop before they spend a budget or advance a task.
  "POST /web/search": { body: (t) => ({ ...turn(t), queries: ["delivery"] }), expected: STOPPED },
  "POST /web/read": { body: (t) => ({ ...turn(t), targets: ["S1"] }), expected: STOPPED },
  "POST /research/start": { body: (t) => ({ ...turn(t), question: "When is delivery?" }), expected: STOPPED },
  "POST /research/plan": {
    body: (t) => ({
      ...turn(t),
      subQuestions: ["When will the package arrive?", "Where can we collect it?"],
    }),
    expected: STOPPED,
  },
  "POST /research/note": {
    body: (t) => ({
      ...turn(t),
      sourceId: "S1",
      subQuestion: 1,
      quote: "The package will arrive on Tuesday.",
      finding: "Delivery is due on Tuesday.",
    }),
    expected: STOPPED,
  },
  "POST /research/finish": {
    body: (t) => ({ ...turn(t), report: "Delivery is due on Tuesday." }),
    expected: STOPPED,
  },
  // Strict, otherwise valid requests. Schema errors must never count as proof of Stop.
  "POST /background/admit": { body: admission, expected: NO_PRIVATE },
  "POST /background/result": {
    body: (t) => ({
      ...admission(t),
      assessment: { items: [{ criterionId: anyId(), outcome: "pending", references: [] }] },
    }),
    expected: NO_PRIVATE,
  },
  "POST /missions/propose": { body: (t) => ({ ...command(t), plan: exampleMission() }), expected: NO_PARENT },
  "POST /missions/progress": {
    body: (t) => ({
      ...command(t),
      expectedVersion: 1,
      step: 1,
      criterionId: anyId(),
      references: [{ kind: "message", id: t.ev.message.id, version: "1" }],
    }),
    expected: NO_PARENT,
  },
  "POST /subagents/launch": {
    body: (t) => ({ ...command(t), name: "Review", assignment: "Read the brief" }),
    expected: NO_PARENT,
  },
  "POST /subagents/list": { body: turn, expected: NO_PARENT },
  "POST /subagents/send": {
    body: (t) => ({ ...command(t), helperId: anyId(), text: "Read the brief" }),
    expected: NO_PARENT,
  },
  "POST /subagents/stop": { body: (t) => ({ ...command(t), helperId: anyId() }), expected: NO_PARENT },
  "POST /subagents/result": {
    body: (t) => ({ ...turn(t), status: "unresolved", claims: [] }),
    expected: NO_PRIVATE,
  },
  // ---------------------------------------------------------------- posts, cards, typing, the done signal
  "POST /messages": {
    body: (t) => ({
      agentId: t.agentId,
      conversationId: t.conversationId,
      threadRootMessageId: null,
      inReplyToMessageId: t.ev.message.id,
      eventId: t.eventId,
      text: "Here is what I found.",
      idempotencyKey: `evt:${t.eventId}:reply`,
    }),
    expected: STOPPED,
  },
  "POST /typing": {
    body: (t) => ({
      agentId: t.agentId,
      conversationId: t.conversationId,
      threadRootMessageId: null,
      typing: true,
      eventId: t.eventId,
    }),
    // Typing is not refused but dropped: nothing reaches the conversation's readers.
    call: async (t, path, body) => {
      const { result, frames } = await framesDuring(`conv:${t.conversationId}`, () =>
        cellAt("POST", path, body),
      );
      const typing = frames.filter((f) => f.type === "agent.typing");
      return { status: result.status, code: typing.length === 0 ? "dropped" : "published" };
    },
    expected: { status: 200, code: "dropped" },
  },
  "POST /cards": {
    body: (t) => ({
      agentId: t.agentId,
      conversationId: t.conversationId,
      threadRootId: null,
      eventId: t.eventId,
      idempotencyKey: `card-${t.eventId}`,
      card: {
        kind: "deployment",
        title: "Deploy api v2.3",
        fields: [{ label: "Environment", value: "production" }],
        status: "running",
        actions: [{ kind: "follow", label: "Follow" }],
        summary: "Deploying api v2.3 to production",
      },
    }),
    expected: STOPPED,
  },
  "POST /turns/:eventId/steers/:steerEventId": {
    path: (t) => `/turns/${t.eventId}/steers/${anyId()}`,
    body: () => ({ outcome: "steered" }),
    expected: { status: 204, code: null },
  },
  "POST /turns/:eventId/activity": {
    path: (t) => `/turns/${t.eventId}/activity`,
    body: (t) => ({ agentId: t.agentId, phase: "start", toolCallId: "call", tool: "ocw_memory_read" }),
    expected: UNKNOWN,
  },
  // A stopped turn cannot start a billed attempt. Late receipts require an actual pre-Stop grant.
  "POST /turns/:eventId/usage-claims": {
    path: (t) => `/turns/${t.eventId}/usage-claims`,
    body: (t) => ({
      agentId: t.agentId,
      capability: "attempt_v1",
      ordinal: 1,
      requestKey: anyId(),
      modelRef: "mock/mock-1",
    }),
    expected: { status: 409, code: "attempt_conflict" },
  },
  "POST /usage-receipts": {
    body: (t) => ({
      ...turn(t),
      receipt: {
        ordinal: 1,
        requestKey: anyId(),
        id: anyId(),
        grantId: anyId(),
        result: "completed",
        evidence: { coverage: "measured", inputTokens: 20, outputTokens: 5 },
      },
    }),
    expected: { status: 409, code: "attempt_conflict" },
  },
  "POST /turns/:eventId/done": {
    path: (t) => `/turns/${t.eventId}/done`,
    body: (t) => ({ agentId: t.agentId, outcome: "stopped" }),
    // D-17: the end of a stopped turn is recorded (a chat knows it no longer works); it never re-opens it.
    call: async (_t, path, body) => {
      const r = await cellAt("POST", path, body);
      return {
        status: r.status,
        code: r.status === 200 && r.body?.ok === true ? "recorded" : String(codeOf(r)),
      };
    },
    expected: { status: 200, code: "recorded" },
    // The owner's chat list hears the end (`agent_chat.updated` on `user:<owner>`).
    writes: ["agent_turns", "stream_events", "streams"],
    after: async (t) => {
      const row = (
        await s.su.query("select stopped_at, done_at from app.agent_turns where event_id = $1", [t.eventId])
      ).rows[0] as Json;
      expect(row.done_at, "the end is recorded").not.toBeNull();
      expect(row.stopped_at, "still stopped").not.toBeNull();
      // Still nothing for the turn after its end.
      const again = outcomeOf(
        await cellAt("POST", "/messages", {
          agentId: t.agentId,
          conversationId: t.conversationId,
          threadRootMessageId: null,
          inReplyToMessageId: t.ev.message.id,
          eventId: t.eventId,
          text: "One more thing.",
          idempotencyKey: `evt:${t.eventId}:late`,
        }),
      );
      expect(again).toEqual(STOPPED);
    },
  },

  // ---------------------------------------------------------------- the tool gate and the proxies
  "POST /tool-calls": {
    body: (t) => ({ ...turn(t), tool: "web_search", toolCallId: "call-1", params: { query: "q1 launch" } }),
    expected: { status: 200, code: "turn_stopped" },
  },
  "POST /http-requests": {
    body: (t) => ({
      ...turn(t),
      handle: "k_abcdefghij",
      method: "GET",
      url: "https://api.example.com/v1/items",
    }),
    expected: NO_TRIGGER,
  },
  "POST /connectors/call": {
    body: (t) => ({ ...turn(t), connector: "m0123abcd", tool: "list_issues", arguments: {} }),
    expected: NO_TRIGGER,
  },
  "POST /connectors/list": {
    body: (t) => ({ ...turn(t) }),
    expected: NO_TRIGGER,
  },

  // ---------------------------------------------------------------- memory
  "POST /memories": {
    body: (t) => ({ ...turn(t), text: "Sam prefers short answers" }),
    expected: UNKNOWN,
    after: auditedStopped("agent.memory_saved"),
  },
  "POST /memory/list": {
    body: (t) => ({ ...turn(t) }),
    expected: NO_TRIGGER,
    after: auditedStopped("memory.agent_refused"),
  },
  "POST /memory/read": {
    body: (t) => ({ ...turn(t), scope: "personal", path: "MEMORY.md" }),
    expected: NO_TRIGGER,
    after: auditedStopped("memory.agent_refused"),
  },
  "POST /memory/write": {
    body: (t) => ({
      ...turn(t),
      scope: "personal",
      path: "notes/launch.md",
      mode: "replace",
      content: "Q1 launch.",
    }),
    expected: NO_TRIGGER,
    after: auditedStopped("memory.agent_refused"),
  },
  "POST /memory/propose": {
    body: (t) => ({ ...turn(t), scope: "agent", path: "launch.md", op: "create", content: "Q1 launch." }),
    expected: NO_TRIGGER,
    after: auditedStopped("memory.agent_refused"),
  },

  // ---------------------------------------------------------------- boards (a card of #ops)
  "POST /board/read": {
    setup: "board",
    body: (t) => ({ ...turn(t) }),
    expected: NO_TRIGGER,
    after: auditedStopped("agent.board.refused"),
  },
  "POST /board/cards": {
    setup: "board",
    body: (t) => ({ ...turn(t), idempotencyKey: `${t.eventId}:board:1`, description: "Order spare valve" }),
    expected: NO_TRIGGER,
    after: auditedStopped("agent.board.refused"),
  },
  "PATCH /board/cards/:messageId": {
    setup: "board",
    path: (t) => `/board/cards/${t.ev.message.id}`,
    body: (t) => ({ ...turn(t), expectedVersion: 1, waitingOn: "customer" }),
    expected: NO_TRIGGER,
    after: auditedStopped("agent.board.refused"),
  },

  // ---------------------------------------------------------------- Work Zone
  "POST /computers": { body: (t) => ({ ...turn(t), need: "computer" }), expected: UNKNOWN },
  "POST /work-projects/targets": { body: (t) => turn(t), expected: UNKNOWN },
  "POST /work-projects/create": {
    body: (t) => ({ ...turn(t), name: "Books", deviceId: anyId(), teamUnitId: anyId() }),
    expected: UNKNOWN,
  },
  "POST /work-projects/update": {
    body: (t) => ({ ...turn(t), action: "assign_team", projectUnitId: anyId(), teamUnitId: anyId() }),
    expected: UNKNOWN,
  },
  "POST /work-zone/projects": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /work-zone/proposals": {
    body: (t) => ({ ...turn(t), projectId: anyId(), deviceId: anyId(), prompt: "Fix the flaky test" }),
    expected: UNKNOWN,
  },
  "POST /work-sessions/start": {
    body: (t) => ({ ...turn(t), projectId: anyId(), prompt: "Fix the flaky test" }),
    expected: UNKNOWN,
  },
  "POST /work-sessions/prompt": {
    body: (t) => ({ ...turn(t), workSessionId: anyId(), prompt: "And the other one" }),
    expected: UNKNOWN,
  },
  "POST /work-sessions/stop": { body: (t) => ({ ...turn(t), workSessionId: anyId() }), expected: UNKNOWN },
  "POST /work-sessions/upload": {
    body: (t) => ({ ...turn(t), workSessionId: anyId(), attachmentId: anyId(), path: "in/report.csv" }),
    expected: UNKNOWN,
  },
  "POST /work-sessions/download": {
    body: (t) => ({ ...turn(t), workSessionId: anyId(), path: "out/report.csv" }),
    expected: UNKNOWN,
  },
  "POST /context/read": { body: (t) => ({ ...turn(t), ref: 1 }), expected: UNKNOWN },
  "POST /work-sessions/read": { body: (t) => ({ ...turn(t), workSessionId: anyId() }), expected: UNKNOWN },

  // ---------------------------------------------------------------- automations, conversations, chats
  "POST /automations/propose": {
    body: (t) => ({
      ...turn(t),
      name: "Monday digest",
      instructions: "Summarise last week",
      schedule: { cron: "0 9 * * 1", timeZone: "Europe/Madrid" },
      target: { kind: "here" },
    }),
    expected: UNKNOWN,
  },
  "POST /conversations/open": {
    body: (t) => ({ ...turn(t), items: [{ externalKey: "issue-1", title: "Pump 3 leaks" }] }),
    expected: UNKNOWN,
  },
  "POST /chats/open": {
    body: (t) => ({
      ...turn(t),
      key: "launch",
      title: "Q1 launch",
      emoji: "rocket",
      message: "Let's plan it.",
    }),
    expected: UNKNOWN,
  },
  // 07.24-08: a stopped turn asks nobody (no question, no card).
  "POST /questions": {
    body: (t) => ({ ...turn(t), question: "Which plan?", options: ["Basic", "Pro"] }),
    expected: UNKNOWN,
  },
  // A stopped turn cannot react to the original human message.
  "POST /reactions": { body: (t) => ({ ...turn(t), emoji: "👀" }), expected: UNKNOWN },
  // 07.24-14: a stopped turn leaves its owner no note.
  "POST /notices": { body: (t) => ({ ...turn(t), text: "The report is ready." }), expected: UNKNOWN },
  "POST /watch-reports": { body: (t) => ({ ...turn(t), items: [], unavailable: [] }), expected: UNKNOWN },
  "POST /pulse-reports": { body: (t) => turn(t), expected: UNKNOWN },
  "POST /pulse": { body: (t) => ({ ...turn(t), action: "less", less: { stop: true } }), expected: UNKNOWN },
  // ADR-0151: a stopped turn writes to no colleague, answers no request and changes no trust.
  "POST /teammate": { body: (t) => ({ ...turn(t), call: { action: "list" } }), expected: UNKNOWN },
  // ADR-0150: a "yes" read by a stopped turn decides no card.
  "POST /approvals/answer": { body: (t) => ({ ...turn(t), outcome: "approved" }), expected: UNKNOWN },
  // ADR-0161: a stopped turn neither reads nor changes a setting.
  "POST /settings": { body: (t) => ({ ...turn(t), action: "read", area: "me" }), expected: UNKNOWN },
  // ADR-0173: a stopped turn neither reads nor changes a mini app or its rows.
  "POST /apps": {
    body: (t) => ({ ...turn(t), tool: "ocw_apps", call: { action: "list" } }),
    expected: UNKNOWN,
  },
  // 07.24-31: a stopped turn sets, lists and cancels no reminder.
  "POST /reminders": {
    body: (t) => ({
      ...turn(t),
      kind: "notice",
      name: "Call the accountant",
      when: { kind: "once", runAt: "2027-01-15T09:00", timeZone: "Europe/Madrid" },
    }),
    expected: UNKNOWN,
  },
  "POST /automations/manage": {
    body: (t) => ({ ...turn(t), action: "pause", automationId: anyId(), expectedVersion: 1 }),
    expected: UNKNOWN,
  },
  "POST /work/status": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /work-zone/sessions": { body: (t) => ({ ...turn(t), action: "list" }), expected: UNKNOWN },
  // ADR-0129: a stopped turn neither proposes a change to a session nor stops one.
  "POST /work-zone/control": {
    body: (t) => ({ ...turn(t), action: "interrupt", workSessionId: anyId() }),
    expected: UNKNOWN,
  },
  "POST /reminders/list": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /reminders/cancel": { body: (t) => ({ ...turn(t), automationId: anyId() }), expected: UNKNOWN },

  // ---------------------------------------------------------------- long tasks
  "POST /tasks/start": { body: (t) => ({ ...turn(t), goal: "Read the knowledge pack" }), expected: UNKNOWN },
  "POST /tasks/continue": {
    body: (t) => ({ ...turn(t), progress: "Read 40 files", nextStep: "Read the next 40" }),
    expected: UNKNOWN,
  },
  "POST /tasks/finish": {
    body: (t) => ({ ...turn(t), summary: "Read the pack", outcome: "done" }),
    expected: UNKNOWN,
  },

  // ---------------------------------------------------------------- HR tools
  "POST /hr/me": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /hr/people": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /hr/person": { body: (t) => ({ ...turn(t), personId: anyId() }), expected: UNKNOWN },
  "POST /hr/month": { body: (t) => ({ ...turn(t), period: "2026-11" }), expected: UNKNOWN },
  "POST /hr/history": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /hr/calc": { body: (t) => ({ ...turn(t), personId: anyId() }), expected: UNKNOWN },
  "POST /hr/simulate": { body: (t) => ({ ...turn(t), personId: anyId() }), expected: UNKNOWN },
  "POST /hr/convert": {
    body: (t) => ({ ...turn(t), amount: "100.00", from: "EUR", to: "USD" }),
    expected: UNKNOWN,
  },
  "POST /hr/fx_rate": { body: (t) => ({ ...turn(t), from: "EUR", to: "USD" }), expected: UNKNOWN },
  "POST /hr/time": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /hr/absences": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /hr/profile": { body: (t) => ({ ...turn(t) }), expected: UNKNOWN },
  "POST /hr/propose": {
    body: (t) => ({ ...turn(t), change: { kind: "terms" }, note: "New rate" }),
    expected: UNKNOWN,
  },
  "POST /hr/ask": {
    body: (t) => ({ ...turn(t), personId: anyId(), question: "Did you get paid?" }),
    expected: UNKNOWN,
  },

  // ---------------------------------------------------------------- consults, records, files
  "POST /consultations": {
    body: (t) => ({
      ...turn(t),
      target: s.scoutId,
      question: "What do you know?",
      idempotencyKey: `c-${t.eventId}`,
    }),
    expected: UNKNOWN,
  },
  "POST /records/update": {
    body: (t) => ({ ...turn(t), changes: { "/status": "done" } }),
    expected: NO_TRIGGER,
  },
  "POST /attachments/read": { body: (t) => ({ ...turn(t), attachmentId: anyId() }), expected: NO_TRIGGER },
  // 07.25-16: a stopped turn sends no file (no claim, no attachment row, nothing stored).
  "POST /files/send": {
    body: (t) => ({ ...turn(t), name: "report.md", content: "# Q3" }),
    expected: { status: 200, code: "not_in_turn" },
  },
  // 07.26-12: a stopped turn reads no skill (no claim, no text); the body names the turn only (the stored turn says whose).
  "POST /skills/read": { body: (t) => ({ eventId: t.eventId, name: "about-ocw" }), expected: UNKNOWN },
  // 07.26-10: a stopped turn proposes no profile (no request, no card).
  "POST /delegation/propose": {
    body: (t) => ({ ...turn(t), proposal: { operation: "create", unitId: null, name: "Team helper" } }),
    expected: UNKNOWN,
  },
  "POST /profile/propose": {
    body: (t) => ({ eventId: t.eventId, sections: { goals: "Ship it." } }),
    expected: UNKNOWN,
  },
  // 07.27-10: a stopped turn drafts no skill (no claim, no draft, no card); the body names the turn only.
  "POST /skills/draft": {
    body: (t) => ({
      eventId: t.eventId,
      name: "supplier-emails",
      description: "How we write to suppliers.",
      body: "# Supplier emails\n",
    }),
    expected: UNKNOWN,
  },
  // 07.26-14: a stopped turn finds no connector (no registry query, no card).
  "POST /connectors/api-draft": {
    body: (t) => ({ ...turn(t), request: anyId(), source: { kind: "definition", definition: {} } }),
    expected: UNKNOWN,
  },
  "POST /connectors/find": {
    body: (t) => ({ ...turn(t), query: "holded" }),
    expected: { status: 200, code: "not_in_turn" },
  },
  // 07.45-18: a stopped turn finds no catalog skill (no candidates, no claim, no suggestion card).
  "POST /skills/find": {
    body: (t) => ({ ...turn(t), query: "press release" }),
    expected: { status: 200, code: "not_in_turn" },
  },
  // 07.41-02: a stopped turn connects nothing (no catalog read, no way-in preview, no request row, no card); its own
  // closed code says why.
  "POST /connect": {
    body: (t) => ({ ...turn(t), service: "Notion" }),
    expected: { status: 200, code: "turn_stopped" },
  },
  // 07.41-13: a stopped turn lists nothing and posts no confirm card; its own closed code says why.
  "POST /connections": {
    body: (t) => ({ ...turn(t), action: "list", service: "Notion" }),
    expected: { status: 200, code: "turn_stopped" },
  },

  // Phase 34 (ADR-0145): a stopped turn reads no WhatsApp chat and posts no card or draft (the locked turn is gone).
  "POST /whatsapp/read": {
    body: (t) => ({ ...turn(t), action: "chats", scope: "names" }),
    expected: UNKNOWN,
  },
  "POST /whatsapp/draft": { body: (t) => ({ ...turn(t), action: "offer_link" }), expected: UNKNOWN },

  // ---------------------------------------------------------------- the sandbox
  "POST /sandbox/exec": { body: (t) => ({ ...turn(t), argv: ["echo", "hi"] }), expected: NO_TRIGGER },
  "POST /sandbox/process": {
    body: (t) => ({ ...turn(t), processId: "p1", action: "poll" }),
    expected: NO_TRIGGER,
  },
  "POST /sandbox/read": { body: (t) => ({ ...turn(t), path: "notes.txt" }), expected: NO_TRIGGER },
  "POST /sandbox/write": {
    body: (t) => ({ ...turn(t), path: "notes.txt", content: "hi", mode: "create" }),
    expected: NO_TRIGGER,
  },
  "POST /sandbox/list": { body: (t) => ({ ...turn(t), path: "notes" }), expected: NO_TRIGGER },
  "POST /sandbox/delete": { body: (t) => ({ ...turn(t), path: "notes.txt" }), expected: NO_TRIGGER },
  "POST /sandbox/share": { body: (t) => ({ ...turn(t), path: "notes.txt" }), expected: NO_TRIGGER },
  "POST /sandbox/import": { body: (t) => ({ ...turn(t), attachmentId: anyId() }), expected: NO_TRIGGER },

  // ---------------------------------------------------------------- the browser
  "POST /browser/open": { body: (t) => ({ ...turn(t), url: "https://example.com/" }), expected: NO_TRIGGER },
  "POST /browser/snapshot": { body: (t) => ({ ...turn(t) }), expected: NO_TRIGGER },
  "POST /browser/act": { body: (t) => ({ ...turn(t), action: "click", ref: "e1" }), expected: NO_TRIGGER },
  "POST /browser/screenshot": { body: (t) => ({ ...turn(t) }), expected: NO_TRIGGER },
  "POST /browser/wait": { body: (t) => ({ ...turn(t), for: "load" }), expected: NO_TRIGGER },
  "POST /browser/signin": {
    body: (t) => ({ ...turn(t), reason: "Sign in to the CRM" }),
    expected: NO_TRIGGER,
  },
  "POST /browser/close": { body: (t) => ({ ...turn(t) }), expected: NO_TRIGGER },
};

/** The cell routes (`<METHOD> <path>` below the prefix) whose path params or body schema carry `eventId`. */
function eventIdRoutes(): string[] {
  // biome-ignore lint/suspicious/noExplicitAny: the OpenAPI document is plain JSON
  const doc = s.stack.built.app.swagger() as { paths: Record<string, Record<string, any>> };
  const hasEventId = (schema: unknown, seen = new Set<unknown>()): boolean => {
    if (!schema || typeof schema !== "object" || seen.has(schema)) return false;
    seen.add(schema);
    const props = (schema as { properties?: Record<string, unknown> }).properties;
    if (props && "eventId" in props) return true;
    return Object.values(schema).some((v) => hasEventId(v, seen));
  };
  const keys: string[] = [];
  for (const [path, ops] of Object.entries(doc.paths)) {
    if (!path.startsWith(`${PREFIX}/`)) continue;
    for (const [method, op] of Object.entries(ops)) {
      const inPath = ((op.parameters ?? []) as Json[]).some((p) => p.in === "path" && p.name === "eventId");
      const inBody = hasEventId(op.requestBody);
      if (!inPath && !inBody) continue;
      keys.push(`${method.toUpperCase()} ${path.slice(PREFIX.length).replace(/\{(\w+)\}/gu, ":$1")}`);
    }
  }
  return keys.sort();
}

/** A content hash per table (every app table but the audit log; only allowed tool calls; pg-boss's jobs). */
async function world(): Promise<Record<string, string>> {
  const rows = (await s.su.query(worldSql)).rows as Array<{ t: string; h: string }>;
  return Object.fromEntries(rows.map((r) => [r.t, r.h]));
}

async function deliver(setup: StoppedTurnFixture["setup"]): Promise<StoppedTurn> {
  await s.su.query("delete from app.agent_usage_daily");
  if (setup === "board") {
    const card = await ok(
      s.victor.request("POST", `/api/v1/boards/${opsId}/cards`, {
        description: `Pump ${randomUUID().slice(0, 4)} leaks\n@scout open a follow-up`,
        clientMessageId: randomUUID(),
      }) as Promise<Res>,
    );
    const rows = (
      await s.su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
        [`cell:${s.orgA}`, card.messageId, s.scoutId],
      )
    ).rows;
    expect(rows, "one delivered turn of Scout").toHaveLength(1);
    const ev = rows[0].payload as Json;
    return { ev, eventId: ev.eventId, agentId: s.scoutId, conversationId: opsId, stopper: s.victor };
  }
  const ev = await s.turnOf(s.sam, novaDm, novaId);
  // Sam's first post names the DM in the background (ADR-0113): let it settle so the world hash below is the route's.
  for (const until = Date.now() + 15_000; ; ) {
    const [row] = (
      await s.su.query("select title_source from app.agent_chats where conversation_id = $1", [novaDm])
    ).rows;
    if (row?.title_source !== "pending") break;
    if (Date.now() > until) throw new Error("the DM's title did not settle");
    await new Promise((r) => setTimeout(r, 50));
  }
  return { ev, eventId: ev.eventId, agentId: novaId, conversationId: novaDm, stopper: s.sam };
}

beforeAll(async () => {
  s = await startSandboxStack();
  await s.setPolicy({ enabled: true });
  const personal = await ok(
    s.sam.request("POST", "/api/v1/agents/personal", { name: "Nova" }) as Promise<Res>,
  );
  novaId = personal.agent.id as string;
  novaDm = personal.dmId as string;
  await s.su.query("update app.agents set status = 'ready' where id = any($1)", [[novaId, s.scoutId]]);
  await s.setBotSandbox(novaId, true);
  opsId = (
    await ok(s.victor.request("POST", "/api/v1/channels", { name: "ops", layout: "board" }) as Promise<Res>)
  ).id as string;
  await ok(
    s.victor.request("POST", `/api/v1/channels/${opsId}/members`, {
      kind: "agent",
      id: s.scoutId,
    }) as Promise<Res>,
  );

  const tables = (
    await s.su.query(
      "select table_name as t from information_schema.tables where table_schema = 'app' and table_type = 'BASE TABLE' and table_name <> 'audit_events' order by 1",
    )
  ).rows.map((r) => r.t as string);
  const hashOf = (from: string) =>
    `md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as h from ${from}`;
  worldSql = [
    ...tables.map((t) =>
      t === "agent_tool_calls"
        ? `select '${t}' as t, ${hashOf("app.agent_tool_calls x where x.decision = 'allowed'")}`
        : `select '${t}' as t, ${hashOf(`app."${t}" x`)}`,
    ),
    `select 'pgboss.job' as t, ${hashOf("pgboss.job x")}`,
  ].join(" union all ");
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.agent_usage_daily");
});

describe("Stop covers every cell route that takes a turn (D-09, T-07.23-27-02)", () => {
  it("every registered cell route with an eventId has a stopped-turn fixture, and no fixture names a route that is gone", () => {
    const registered = eventIdRoutes();
    expect(registered.length, "the app registers the Agent Channel's cell routes").toBeGreaterThan(40);
    const missing = registered.filter((k) => !(k in STOPPED_TURN_FIXTURES));
    const stale = Object.keys(STOPPED_TURN_FIXTURES).filter((k) => !registered.includes(k));
    expect(missing, "cell routes taking an eventId without a STOPPED_TURN_FIXTURES entry").toEqual([]);
    expect(stale, "STOPPED_TURN_FIXTURES entries for routes the app no longer registers").toEqual([]);
  });
});

describe("a stopped turn can do nothing on any cell route (D-09, D-17, T-07.23-27-01)", () => {
  for (const [key, fixture] of Object.entries(STOPPED_TURN_FIXTURES)) {
    it(`${key}: refused, nothing changed`, async () => {
      const t = await deliver(fixture.setup);
      const stopped = await ok(
        t.stopper.request("POST", `/api/v1/agent-turns/${t.eventId}/stop`) as Promise<Res>,
      );
      expect(stopped).toEqual({ stopped: true, alreadyStopped: false });

      const [method, keyPath] = key.split(" ") as [string, string];
      const path = fixture.path ? fixture.path(t) : keyPath;
      const body = fixture.body(t);
      const before = await world();
      const sandboxBefore = s.sandboxd.stats();
      const outcome = fixture.call
        ? await fixture.call(t, path, body)
        : outcomeOf(await cellAt(method, path, body));
      const afterWorld = await world();
      expect(outcome, `${key} answers the stopped turn`).toEqual(fixture.expected);

      const changed = Object.keys(afterWorld).filter(
        (table) => afterWorld[table] !== before[table] && !(fixture.writes ?? []).includes(table),
      );
      expect(changed, `${key} changed nothing for the stopped turn`).toEqual([]);
      expect(s.sandboxd.stats(), `${key} reached no sandbox or browser`).toEqual(sandboxBefore);
      await fixture.after?.(t);
    });
  }
});
