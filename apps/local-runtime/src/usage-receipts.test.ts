import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { normalizeUsage, runtimeUsageCapability, UsageOutbox } from "./usage-receipts";

it("labels pinned SDK totals and last-only snapshots, never claiming per-call precision", () => {
  const u = { inputTokens: 12, outputTokens: 3, cacheReadInputTokens: 7, cacheCreationInputTokens: 2 };
  expect(normalizeUsage("claude-code", u)).toEqual({
    coverage: "aggregate",
    inputTokens: 21,
    outputTokens: 3,
    cachedInputTokens: 7,
  });
  expect(normalizeUsage("codex", u)).toEqual({
    coverage: "partial",
    inputTokens: 19,
    outputTokens: 3,
    cachedInputTokens: 7,
  });
  expect(normalizeUsage("codex", { inputTokens: 1, outputTokens: -2 })).toEqual({ coverage: "unavailable" });
  expect(normalizeUsage("codex", { inputTokens: 0, outputTokens: 0 })).toEqual({ coverage: "unavailable" });
  expect(runtimeUsageCapability).toEqual({ version: 1, codex: "partial", "claude-code": "aggregate" });
});
it("retries an identical, content-free envelope until acknowledged and never emits an ungranted or duplicate completion", () => {
  const q = new UsageOutbox(),
    sessionId = randomUUID(),
    promptId = randomUUID(),
    grant = { id: randomUUID(), model: "m1" };
  const event = {
    type: "prompt.completed" as const,
    promptId,
    usage: { inputTokens: 3, outputTokens: 8 },
    covert: "never persist",
  };
  expect(q.complete(sessionId, event)).toBeUndefined();
  q.bind(sessionId, promptId, "codex", grant);
  const first = q.complete(sessionId, event);
  expect(first?.evidence.coverage).toBe("partial");
  expect(q.complete(sessionId, event)).toBeUndefined();
  expect(q.pending()).toEqual([first]);
  expect(JSON.stringify(q.pending())).not.toContain("never persist");
  q.ack(randomUUID(), true);
  expect(q.pending()).toEqual([first]);
  q.ack(first!.id, true);
  expect(q.pending()).toEqual([]);
});

it("keeps unresolved receipts for reconnect but makes room for new work when the bounded outbox fills", () => {
  const q = new UsageOutbox();
  const sessionId = randomUUID();
  function submit() {
    const promptId = randomUUID();
    q.bind(sessionId, promptId, "codex", { id: randomUUID(), model: "m1" });
    return q.complete(sessionId, {
      type: "prompt.completed",
      promptId,
      usage: { inputTokens: 5, outputTokens: 2 },
    });
  }
  const accepted = Array.from({ length: 128 }, submit);
  expect(q.pending()).toEqual(accepted);
  q.ack(randomUUID(), false);
  expect(submit()).toBeUndefined();
  q.ack(accepted[11]!.id, false);
  expect(q.pending()).toEqual(accepted);
  const newest = submit();
  expect(newest).toBeDefined();
  expect(q.pending()).toEqual([...accepted.slice(0, 11), ...accepted.slice(12), newest]);
  expect(submit()).toBeUndefined();
});

import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("recovers only private, valid content-free receipts after restart and never revives an acknowledged entry", () => {
  const home = mkdtempSync(join(tmpdir(), "ocw-runtime-receipt-"));
  try {
    const first = new UsageOutbox(home);
    const sessionId = randomUUID(),
      promptId = randomUUID(),
      grant = { id: randomUUID(), model: "m1" };
    const event = {
      type: "prompt.completed" as const,
      promptId,
      usage: { inputTokens: 9, outputTokens: 4 },
      note: "omit these private words",
    };
    first.bind(sessionId, promptId, "claude-code", grant);
    const receipt = first.complete(sessionId, event);
    expect(receipt?.evidence.coverage).toBe("aggregate");
    const data = join(home, "usage-receipts.json");
    const json = readFileSync(data, "utf8");
    expect(json.includes(event.note)).toBe(false);
    if (process.platform !== "win32") expect(statSync(data).mode & 0o077).toBe(0);
    const restarted = new UsageOutbox(home);
    expect(restarted.pending()).toEqual([receipt]);
    restarted.ack(grant.id, false);
    expect(restarted.pending()).toEqual([receipt]);
    const retry = new UsageOutbox(home);
    expect(retry.pending()).toEqual([receipt]);
    retry.ack(grant.id, true);
    expect(new UsageOutbox(home).pending()).toEqual([]);
    for (const invalid of [
      "{",
      JSON.stringify([{ ...receipt, text: event.note }]),
      JSON.stringify([{ ...receipt, grantId: randomUUID() }]),
      JSON.stringify([receipt, receipt]),
    ]) {
      writeFileSync(data, invalid);
      expect(new UsageOutbox(home).pending()).toEqual([]);
    }
    if (process.platform !== "win32") {
      writeFileSync(data, json);
      chmodSync(data, 0o644);
      expect(new UsageOutbox(home).pending()).toEqual([]);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
