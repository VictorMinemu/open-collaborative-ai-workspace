import { randomUUID } from "node:crypto";
import type { Tx } from "@ocw/db";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startUsageWorkspace } from "../../testing-usage";
import { dispatchAttempt, doubtAttempt, prepareAttempt, settleAttempt } from "../ai-chat";

let w: Awaited<ReturnType<typeof startUsageWorkspace>>;
beforeAll(async () => {
  w = await startUsageWorkspace(true);
}, 180_000);
afterAll(async () => {
  await w?.stop();
});
it("settles one request per authenticated stream and one per JSON body without a daemon echo", async () => {
  const s = await w.open();
  const prompt = await s.prompt();
  expect(await s.generate()).toBe(200);
  expect(await s.generate(false)).toBe(200);
  await expect.poll(s.rows, { timeout: 5000 }).toHaveLength(2);
  const rows = await s.rows();
  expect(new Set(rows.map((r) => r.execution_key)).size).toBe(2);
  expect(new Set(rows.map((r) => r.grant_id)).size).toBe(1);
  for (const r of rows)
    expect(r).toMatchObject({
      state: "settled",
      coverage: "measured",
      kind: "work_zone",
      subject_id: r.execution_key,
      cost_micros_usd: null,
      requester_user_id: w.userId,
    });
  w.device.event(s.id, {
    type: "prompt.completed",
    promptId: prompt.id,
    usage: { inputTokens: 700, outputTokens: 600 },
  });
  await expect
    .poll(
      async () =>
        (await w.su.query("select status from app.work_prompts where id=$1", [prompt.id])).rows[0].status,
      { timeout: 5000 },
    )
    .toBe("completed");
  expect(await s.rows()).toEqual(rows);
  const changes = await w.su.query(
    "select payload,actor_user_id from app.stream_events where stream_id=$1 and type='work_session.usage_changed'",
    [`ws:${s.id}`],
  );
  expect(changes.rows).toEqual([
    { payload: { sessionId: s.id }, actor_user_id: null },
    { payload: { sessionId: s.id }, actor_user_id: null },
  ]);
  const result = await w.client.request("GET", `/api/v1/work-sessions/${s.id}`);
  expect(result.status).toBe(200);
  const tokens = await w.su.query(
    "select sum(output_tokens)::int as output from app.ai_usage_records where work_session_id=$1",
    [s.id],
  );
  expect(tokens.rows[0].output).toBeGreaterThan(0);
  expect(result.body?.sessionUsage).toEqual({
    inputTokens: 206,
    outputTokens: tokens.rows[0].output,
    cachedInputTokens: 6,
    reasoningTokens: 0,
    completeness: "recorded",
    yourCost: { costMicrosUsd: null, estimatedMicrosUsd: null, coverage: ["measured", "subscription"] },
  });
  expect(await s.rows()).toEqual(rows);
});

it("binds a failover invocation to the session before its uncertain first request settles", async () => {
  const s = await w.open();
  const p = await s.prompt();
  const grant = await w.su.query("select execution_grant->>'id' as grant from app.work_prompts where id=$1", [
    p.id,
  ]);
  const grantId = grant.rows[0].grant as string;
  const asPayer = <T>(fn: (tx: Tx) => Promise<T>) =>
    w.stack.built.core.db.withTenant({ organizationId: w.org, userId: w.userId }, fn);
  const executionKey = randomUUID();
  const reserve = (ordinal: number) =>
    asPayer(async (tx) => {
      const key = await prepareAttempt(tx, {
        producer: "work_zone",
        grantId,
        executionKey,
        ordinal,
        requestKey: randomUUID(),
        model: { backend: "pool_claude", provider: "anthropic", modelId: "claude-sonnet-5-5" },
      });
      expect(await dispatchAttempt(tx, key)).toBe(true);
      return key;
    });
  const first = await reserve(1);
  expect(await asPayer((tx) => doubtAttempt(tx, first))).toBe(true);
  const second = await reserve(2);
  const finish = (key: typeof first, inputTokens: number) =>
    asPayer((tx) =>
      settleAttempt(tx, key, { coverage: "measured", inputTokens, outputTokens: 4 }, { workSessionId: s.id }),
    );
  const secondReceipt = await finish(second, 14);
  expect(secondReceipt).toMatchObject({
    kind: "invocation",
    subjectId: second.id,
    workSessionId: s.id,
    requesterUserId: w.userId,
  });
  expect((await w.client.request("GET", `/api/v1/work-sessions/${s.id}`)).body?.sessionUsage).toMatchObject({
    inputTokens: 14,
    outputTokens: 4,
    yourCost: { coverage: ["in_doubt", "measured", "subscription"] },
  });
  expect(await finish(first, 29)).toMatchObject({
    kind: "work_zone",
    subjectId: executionKey,
    workSessionId: s.id,
  });
  expect((await finish(second, 14)).id).toBe(secondReceipt.id);
  expect((await w.client.request("GET", `/api/v1/work-sessions/${s.id}`)).body?.sessionUsage).toMatchObject({
    inputTokens: 43,
    outputTokens: 8,
    yourCost: { coverage: ["measured", "subscription"] },
  });
  expect(await s.rows()).toHaveLength(2);
});
