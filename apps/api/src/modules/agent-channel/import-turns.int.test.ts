import { randomUUID } from "node:crypto";
import { BROWSER_TOOL_NAMES, IMPORT_LIMITS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { importReviewFor, previewOf } from "../assistant-import";
import type { ParsedItem } from "../assistant-import/parse";
import { importTurnEventId, importTurnSentence } from "./import-turns";

/**
 * 07.26-11 Task 3 (D-18, D-43, D-52, D-57; AGS4-02, AGS4-07; T-0726-11-E): Nova's one import turn. Applying Ana's
 * import opens its tainted agent chat with the summary card; the `assistant_import.turn` job delivers exactly one turn
 * anchored on that card: trigger and origin `import` (ref = the import), tainted from its first event, as Ana, with a
 * derived event id (a second run delivers nothing), never the files' contents and no browser tools. A turned-off Nova
 * gets it once she is back on. `importReviewFor` answers only Ana's applied import for that agent. Real PostgreSQL +
 * Redis; the import is seeded `ready` with a preview built by `previewOf`, then applied through the route.
 */

const CELL_TOKEN = "ocw-test-cell-token-import-turns-0123456789ab";
const SAM = {
  name: "Sam Admin",
  email: "sam@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};
/** A sentence only the imported files hold: no event, turn or chat message may carry it. */
const FIXTURE = "Lighthouse inventory for the coastal warehouse";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: TestStack;
let su: pg.Client;
let sam: TestClient;
let ana: TestClient;
let orgId: string;
let anaId: string;
let miaId: string;
let novaId: string;
let orionId: string;

async function ok(res: Promise<{ status: number; body: Json | null }>, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function joinAs(email: string, name: string): Promise<[TestClient, string]> {
  const inv = await ok(sam.request("POST", "/api/v1/invitations", { email, role: "developer" }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string];
}

const PARSED: ParsedItem[] = [
  {
    kind: "instructions",
    title: "How I want you to answer",
    text: `${FIXTURE}. Answer briefly.`,
    date: null,
  },
  { kind: "conversation", title: "Budget", text: `${FIXTURE}, second shelf.`, date: "2026-11-03" },
];

/** An import of Ana's for `agentId`, `ready`, as the parse job would leave it. */
async function seedReady(agentId: string): Promise<{ id: string; itemIds: string[]; hash: string }> {
  const id = randomUUID();
  const { stored, hash } = previewOf(PARSED, { source: "chatgpt" });
  await su.query(
    `insert into app.assistant_imports (id, organization_id, agent_id, owner_user_id, source, status, preview,
       preview_hash, item_count, parsed_at, expires_at)
     values ($1, $2, $3, $4, 'chatgpt', 'ready', $5, $6, $7, now(), now() + make_interval(days => $8))`,
    [
      id,
      orgId,
      agentId,
      anaId,
      JSON.stringify(stored),
      hash,
      stored.view.items.length,
      IMPORT_LIMITS.previewDays,
    ],
  );
  return { id, itemIds: stored.view.items.map((i) => i.id), hash };
}

const apply = (s: { id: string; itemIds: string[]; hash: string }) =>
  ok(ana.request("POST", `/api/v1/imports/${s.id}/apply`, { itemIds: s.itemIds, previewHash: s.hash }));

const importRow = async (id: string) =>
  (await su.query("select * from app.assistant_imports where id = $1", [id])).rows[0] as Json;

const turnEvents = async (importId: string) =>
  (
    await su.query(
      "select payload from app.stream_events where stream_id = $1 and payload->>'eventId' = $2",
      [`cell:${orgId}`, importTurnEventId(importId)],
    )
  ).rows.map((r) => r.payload as Json);

const turnRows = async (importId: string) =>
  (await su.query("select * from app.agent_turns where event_id = $1", [importTurnEventId(importId)]))
    .rows as Json[];

const queued = async (importId: string) =>
  (
    await su.query(
      "select id, data, start_after from pgboss.job where name = 'assistant_import.turn' and data->>'importId' = $1 and state in ('created', 'retry')",
      [importId],
    )
  ).rows as Json[];

const drain = async () => {
  await su.query("delete from app.agent_usage_daily");
  return stack.built.core.jobs.drain("assistant_import.turn");
};

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  sam = new TestClient(stack.baseUrl);
  const setup = await ok(sam.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...SAM }));
  orgId = setup.organization.id;
  [ana, anaId] = await joinAs("ana@example.test", "Ana García");
  [, miaId] = await joinAs("mia@example.test", "Mia Torres");
  novaId = (await ok(ana.request("POST", "/api/v1/agents/personal", { name: "Nova" }))).agent.id;
  orionId = (await ok(ana.request("POST", "/api/v1/agents/personal", { name: "Orion" }))).agent.id;
  await su.query("update app.agents set status = 'ready' where id = any($1::uuid[])", [[novaId, orionId]]);
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("Nova's import turn: one turn on the summary card, tainted, paths only (D-18, D-43, D-57)", () => {
  let imp: { id: string; itemIds: string[]; hash: string };
  let chatId: string;

  it("the apply opens the chat and queues one ids-only turn job; draining it appends exactly one mention", async () => {
    imp = await seedReady(novaId);
    const res = await apply(imp);
    chatId = res.chatId;
    expect(chatId).toEqual(expect.any(String));
    const jobs = await queued(imp.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.data).toEqual({ organizationId: orgId, userId: anaId, importId: imp.id });

    expect(await drain()).toBe(1);
    const events = await turnEvents(imp.id);
    expect(events).toHaveLength(1);
    const ev = events[0] as Json;
    const row = await importRow(imp.id);
    expect(ev.type).toBe("agent.mention.v1");
    expect(ev.eventId).toBe(importTurnEventId(imp.id));
    expect(ev.agent.id).toBe(novaId);
    expect(ev.conversation.id).toBe(chatId);
    expect(ev.message.id).toBe(row.summary_message_id);
    expect(ev.message.author).toMatchObject({ kind: "user", id: anaId });
    expect(ev.message.text).toBe(importTurnSentence("ChatGPT"));
    expect(ev.turn.tainted).toBe(true);

    const [turn] = await turnRows(imp.id);
    expect(turn).toMatchObject({
      agent_id: novaId,
      user_id: anaId,
      conversation_id: chatId,
      message_id: row.summary_message_id,
      origin_kind: "import",
      origin_ref: imp.id,
      tainted: true,
    });
  });

  it("the turn carries paths only: never the files' text, never a browser tool", async () => {
    const [ev] = await turnEvents(imp.id);
    const text = JSON.stringify(ev);
    expect(text).not.toContain(FIXTURE);
    for (const tool of BROWSER_TOOL_NAMES) expect(ev?.turn.tools).not.toContain(tool);
    const review = await stack.built.core.db.withTenant({ organizationId: orgId, userId: anaId }, (tx) =>
      importReviewFor(tx, { agentId: novaId, userId: anaId, importId: imp.id }),
    );
    expect(review?.importId).toBe(imp.id);
    expect(review?.sourceLabel).toBe("ChatGPT");
    expect(review?.files.length).toBe(2);
    for (const f of review?.files ?? []) {
      expect(Object.keys(f)).toEqual(["path"]);
      expect(f.path).toMatch(
        /^imported\/chatgpt\/\d{4}-\d{2}-\d{2}\/(instructions\.md|conversations\/2026-11-03-01\.md)$/,
      );
    }
    // 07.26-10 places the review on the turn through `importReviewFor` (buildMentionEvents); once it does, it is this
    // exact block (scope-relative paths only).
    if (ev?.turn.importReview !== undefined) expect(ev.turn.importReview).toEqual(review);
  });

  it("running the job again delivers nothing new: one agent_turns row for the derived event id", async () => {
    await stack.built.core.db.withTenant({ organizationId: orgId, userId: anaId }, (tx) =>
      stack.built.core.jobs.sendInTx(tx, "assistant_import.turn", {
        organizationId: orgId,
        userId: anaId,
        importId: imp.id,
      }),
    );
    expect(await drain()).toBe(1);
    expect(await turnRows(imp.id)).toHaveLength(1);
    expect(await turnEvents(imp.id)).toHaveLength(1);
    const messages = await su.query(
      "select count(*)::int as n from app.messages where conversation_id = $1",
      [chatId],
    );
    expect(messages.rows[0].n).toBe(1);
  });
});

describe("a turned-off Nova gets her import turn when she is back on", () => {
  it("apply answers chatId null and opens nothing; the job waits an hour; once Nova is on, the chat, its card and one turn", async () => {
    const imp = await seedReady(novaId);
    await su.query("update app.agents set status = 'disabled' where id = $1", [novaId]);
    try {
      const res = await apply(imp);
      expect(res.chatId).toBeNull();
      expect((await importRow(imp.id)).status).toBe("applied");
      expect(
        (await su.query("select count(*)::int as n from app.agent_chats where origin_ref = $1", [imp.id]))
          .rows[0].n,
      ).toBe(0);

      expect(await drain()).toBe(1);
      expect(await turnEvents(imp.id)).toHaveLength(0);
      const waiting = await queued(imp.id);
      expect(waiting).toHaveLength(1);
      const wait = new Date(waiting[0]?.start_after).getTime() - Date.now();
      expect(wait).toBeGreaterThan(50 * 60_000);
      expect(wait).toBeLessThan(61 * 60_000);
    } finally {
      await su.query("update app.agents set status = 'ready' where id = $1", [novaId]);
    }

    await su.query(
      "update pgboss.job set start_after = now() where name = 'assistant_import.turn' and data->>'importId' = $1 and state = 'created'",
      [imp.id],
    );
    expect(await drain()).toBe(1);
    const row = await importRow(imp.id);
    expect(row.conversation_id).not.toBeNull();
    expect(row.summary_message_id).not.toBeNull();
    const chat = (
      await su.query("select * from app.agent_chats where conversation_id = $1", [row.conversation_id])
    ).rows[0];
    expect(chat).toMatchObject({ origin_kind: "import", origin_ref: imp.id, tainted: true, emoji: "inbox" });
    const events = await turnEvents(imp.id);
    expect(events).toHaveLength(1);
    expect(events[0]?.message.id).toBe(row.summary_message_id);
    expect(events[0]?.turn.tainted).toBe(true);
    expect(await queued(imp.id)).toHaveLength(0);
  });
});

describe("importReviewFor answers only the owner's applied import for that agent (D-20)", () => {
  it("Mia, another agent of Ana's and an import not applied yet get null", async () => {
    const applied = await seedReady(novaId);
    await apply(applied);
    const pending = await seedReady(novaId);
    const as = (userId: string, fn: Parameters<typeof importReviewFor>[1]) =>
      stack.built.core.db.withTenant({ organizationId: orgId, userId }, (tx) => importReviewFor(tx, fn));

    expect(await as(miaId, { agentId: novaId, userId: miaId, importId: applied.id })).toBeNull();
    expect(await as(miaId, { agentId: novaId, userId: anaId, importId: applied.id })).toBeNull();
    expect(await as(anaId, { agentId: orionId, userId: anaId, importId: applied.id })).toBeNull();
    expect(await as(anaId, { agentId: novaId, userId: anaId, importId: pending.id })).toBeNull();
    expect(await as(anaId, { agentId: novaId, userId: anaId, importId: randomUUID() })).toBeNull();
    const review = await as(anaId, { agentId: novaId, userId: anaId, importId: applied.id });
    expect(review?.files.length).toBe(2);
    // A second import of the same day moved to `-2` (the layout's rule), still under the same folder.
    expect(review?.files.map((f) => f.path).some((p) => /-\d+\.md$/.test(p))).toBe(true);
  });
});
