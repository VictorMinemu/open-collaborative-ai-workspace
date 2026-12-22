import { randomUUID } from "node:crypto";
import { MAX_TOOL_CALLS_PER_TURN } from "@ocw/contracts";
import { agentTurns } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JOB_QUEUES } from "../../lib/jobs";
import { startTestStack, type TestStack } from "../../testing";
import { type AgentTurnRow, claimToolCall } from "./claim";

const organizationId = randomUUID();
const userId = randomUUID();
const agentId = randomUUID();
const ctx = { organizationId, userId };
let stack: TestStack;
beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_JOBS_WORKER: "off" } });
  const seed = new pg.Client({ connectionString: stack.db.migratorUrl });
  await seed.connect();
  try {
    await seed.query("insert into auth.organization(id,name,slug) values ($1,'Search','search')", [
      organizationId,
    ]);
    await seed.query(
      "insert into app.agents (id,organization_id,name,username,instructions,model_provider,model_id) values ($1,$2,'Scout','scout','x','mock','m')",
      [agentId, organizationId],
    );
  } finally {
    await seed.end();
  }
});
afterAll(async () => {
  await stack?.stop();
});

async function turn() {
  return stack.built.core.db.withTenant(ctx, async (tx) => {
    const [row] = await tx
      .insert(agentTurns)
      .values({
        ...ctx,
        agentId,
        eventId: randomUUID(),
        messageId: randomUUID(),
        conversationId: randomUUID(),
        conversationKind: "channel",
      })
      .returning();
    if (!row) throw new Error("missing test turn");
    return row;
  });
}
async function read(row: AgentTurnRow) {
  return stack.built.core.db.withTenant(
    ctx,
    async (tx) => (await tx.select().from(agentTurns).where(eq(agentTurns.eventId, row.eventId)))[0],
  );
}

type Counter = { webSearch: true } | { webPage: number } | { searchCall: true };

function claim(
  row: AgentTurnRow,
  counter: Counter,
  reason: string | null = null,
  flags = { untrustedOutput: !("searchCall" in counter), sideEffecting: false },
) {
  const core = stack.built.core;
  return core.db.withTenant(ctx, (tx) =>
    claimToolCall(tx, core, {
      cell: { organizationId, cellId: organizationId, credentialId: "env", source: "env" },
      turn: row,
      tool: "searchCall" in counter ? "ocw_search" : "webPage" in counter ? "ocw_web_read" : "ocw_web_search",
      flags,
      web: !("searchCall" in counter),
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason,
      metadata: { eventId: row.eventId },
      ...counter,
    }),
  );
}

describe("07.28 turn counters", () => {
  for (const [name, counter, field, total, allowed] of [
    ["12 concurrent webPage claims allow exactly 10", { webPage: 1 }, "webPages", 12, 10],
    ["6 concurrent webSearch claims allow exactly 5", { webSearch: true }, "webSearches", 6, 5],
    ["11 searchCall claims allow exactly 10", { searchCall: true }, "searchCalls", 11, 10],
  ] as const) {
    it(name, async () => {
      const row = await turn();
      const calls = await Promise.all(Array.from({ length: total }, () => claim(row, counter)));
      expect(calls.filter((c) => c.allowed)).toHaveLength(allowed);
      expect(calls.filter((c) => !c.allowed && c.reason === "cap_reached")).toHaveLength(total - allowed);
      expect(await read(row)).toMatchObject({ [field]: allowed, toolCalls: 0, webCalls: 0 });
      const ledgers = await stack.built.core.db.withTenant(ctx, (tx) =>
        tx.execute(sql`select
        (select count(*)::int from app.agent_tool_calls where event_id=${row.eventId}::uuid) as claims,
        (select count(*)::int from app.audit_events where action='bot.tool_call' and metadata->>'eventId'=${row.eventId}::text) as audited`),
      );
      expect(ledgers.rows).toEqual([{ claims: total, audited: total }]);
    });
  }

  it("a counted claim on a stopped turn is turn_stopped", async () => {
    const row = await turn();
    await stack.built.core.db.withTenant(ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ stoppedAt: new Date().toISOString(), stoppedByUserId: userId })
        .where(eq(agentTurns.eventId, row.eventId)),
    );
    for (const counter of [{ webPage: 2 }, { searchCall: true }, { webSearch: true }] as const) {
      expect(await claim(row, counter)).toMatchObject({ allowed: false, reason: "turn_stopped" });
    }
    expect(await read(row)).toMatchObject({ webPages: 0, webSearches: 0, searchCalls: 0, tainted: false });
  });

  it("web claims taint the turn and never touch tool_calls or web_calls", async () => {
    const row = await turn();
    expect(await claim(row, { webSearch: true })).toMatchObject({ allowed: true });
    for (const n of [3, 3, 3]) expect(await claim(row, { webPage: n })).toMatchObject({ allowed: true });
    expect(await claim(row, { webPage: 2 })).toMatchObject({ allowed: false, reason: "cap_reached" });
    expect(await read(row)).toMatchObject({
      webPages: 9,
      webSearches: 1,
      searchCalls: 0,
      toolCalls: 0,
      webCalls: 0,
      tainted: true,
    });
    expect(await claim(row, { webPage: 1 })).toMatchObject({ allowed: true });
  });

  it("a searchCall claim does not taint by itself", async () => {
    const row = await turn();
    expect(await claim(row, { searchCall: true })).toMatchObject({ allowed: true });
    expect(await claim(row, { webPage: 1 }, "forbidden")).toMatchObject({
      allowed: false,
      reason: "forbidden",
    });
    expect(await read(row)).toMatchObject({ searchCalls: 1, webPages: 0, tainted: false });
  });

  it("taints a web read even without an untrusted-output flag and never exempts side effects from the general cap", async () => {
    const row = await turn();
    await stack.built.core.db.withTenant(ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ toolCalls: MAX_TOOL_CALLS_PER_TURN })
        .where(eq(agentTurns.eventId, row.eventId)),
    );
    expect(
      await claim(row, { searchCall: true }, null, { sideEffecting: true, untrustedOutput: false }),
    ).toMatchObject({ allowed: false, reason: "cap_reached" });
    expect(
      await claim(row, { webPage: 1 }, null, { sideEffecting: false, untrustedOutput: false }),
    ).toMatchObject({ allowed: true });
    expect(await read(row)).toMatchObject({
      toolCalls: MAX_TOOL_CALLS_PER_TURN,
      webPages: 1,
      searchCalls: 0,
      tainted: true,
    });
  });

  it("keeps the three read budgets independent with the general and legacy web caps already reached", async () => {
    const row = await turn();
    await stack.built.core.db.withTenant(ctx, (tx) =>
      tx
        .update(agentTurns)
        .set({ toolCalls: MAX_TOOL_CALLS_PER_TURN, webCalls: 5 })
        .where(eq(agentTurns.eventId, row.eventId)),
    );
    for (const counter of [{ webPage: 3 }, { searchCall: true }, { webSearch: true }] as const) {
      expect(await claim(row, counter)).toMatchObject({ allowed: true });
    }
    expect(await read(row)).toMatchObject({
      toolCalls: MAX_TOOL_CALLS_PER_TURN,
      webCalls: 5,
      webPages: 3,
      webSearches: 1,
      searchCalls: 1,
      tainted: true,
    });
  });
  it("invalid page increments never reduce the counter or taint the turn", async () => {
    const row = await turn();
    for (const n of [-1, 0, 1.5, 11])
      expect(await claim(row, { webPage: n })).toMatchObject({ allowed: false });
    expect(await read(row)).toMatchObject({ webPages: 0, tainted: false });
  });
});

it("search and web queues accept only typed identifiers, integer versions and the two empty ticks", () => {
  const id = randomUUID(),
    model = "intfloat/multilingual-e5-small@614241f622f5";
  for (const [queue, payload] of [
    ["search.embed", { organizationId, kind: "memory_file", id, sourceVersion: 1 }],
    ["search.document", { organizationId, kind: "saved_file", id, sourceVersion: 1 }],
    ["search.backfill", { organizationId, model, after: `message:${id}` }],
    ["search.sweep", {}],
    ["web.eval", { organizationId, runId: id }],
    ["web.cache_purge", {}],
  ] as const) {
    expect(JOB_QUEUES[queue].parse(payload)).toEqual(payload);
    expect(JOB_QUEUES[queue].safeParse({ ...payload, text: "private" }).success).toBe(false);
  }
  for (const bad of [{ kind: "file" }, { sourceVersion: -1 }, { id: "not-an-id" }]) {
    expect(
      JOB_QUEUES["search.embed"].safeParse({ organizationId, kind: "message", id, sourceVersion: 1, ...bad })
        .success,
    ).toBe(false);
  }
  for (const bad of [{ model: "https://test.invalid/query?q=private" }, { after: "private text" }]) {
    expect(JOB_QUEUES["search.backfill"].safeParse({ organizationId, model, ...bad }).success).toBe(false);
  }
});
