import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as chat from "./bot-chat";
import { MODEL_PRICES } from "./model-prices";

const id = randomUUID();
describe("bot chat queue, steer and context", () => {
  it("keeps queue states and refusal copy closed", () => {
    expect(chat.BotQueueState.options).toEqual([
      "queued",
      "dispatched",
      "steering",
      "steered",
      "removed",
      "expired",
    ]);
    expect(chat.BOT_QUEUE_LIVE_STATES).toEqual(["queued", "steering"]);
    expect(chat.BOT_HISTORY_EXCLUDED_STATES).toEqual(["queued", "steering", "removed", "expired"]);
    expect([
      chat.BOT_QUEUE_MAX,
      chat.BOT_STEER_MAX,
      chat.BOT_QUEUE_EXPIRY_HOURS,
      chat.BOT_STEER_TIMEOUT_SECONDS,
      chat.BOT_QUEUE_LISTED_DAYS,
    ]).toEqual([10, 5, 24, 120, 7]);
    expect(Object.keys(chat.BOT_STEER_REFUSAL_TEXT).sort()).toEqual([...chat.BotSteerRefusal.options].sort());
    expect(chat.BOT_QUEUE_FULL_TEXT).toBe(
      "The queue is full (10 messages). Wait for the current answer or remove a queued message.",
    );
    expect(chat.BOT_STEER_REFUSAL_TEXT.has_context).toBe(
      "Files and context wait for their own turn. Your message stays in the queue.",
    );
  });
  it("refuses bodies on queue views", () => {
    const item = {
      messageId: id,
      state: "queued",
      position: 1,
      hasContext: false,
      steerRequestedAt: null,
      intoEventId: null,
    };
    const view = { steerable: false, running: true, runningEventId: id, items: [item] };
    expect(chat.BotQueueView.parse(view)).toEqual(view);
    expect(chat.BotQueueView.safeParse({ ...view, items: [{ ...item, body: "private" }] }).success).toBe(
      false,
    );
    expect(chat.BotQueueView.safeParse({ ...view, body: "private" }).success).toBe(false);
  });
  it("ContextRefs refuses a fourth ref, invalid shapes and oversized labels", () => {
    const c = { kind: "channel", conversationId: id };
    const t = { kind: "thread", conversationId: id, rootMessageId: randomUUID() };
    const w = { kind: "work_session", sessionId: id };
    expect(chat.ContextRefs.parse([c, t, w])).toEqual([c, t, w]);
    for (const refs of [
      [c, t, w, c],
      [{ ...c, kind: "thread" }],
      [{ ...w, conversationId: id }],
      [{ ...c, body: "extra" }],
    ])
      expect(chat.ContextRefs.safeParse(refs).success).toBe(false);
    const ref = { kind: "thread", ordinal: 3, label: "x".repeat(120) };
    expect(chat.AboutContext.parse(ref)).toEqual(ref);
    for (const invalid of [
      { ...ref, label: "x".repeat(121) },
      { ...ref, ordinal: 4 },
      { ...ref, ordinal: 0 },
    ])
      expect(chat.AboutContext.safeParse(invalid).success).toBe(false);
    expect(
      chat.MessageContextRefView.safeParse({ ...ref, label: null, href: null, readable: false }).success,
    ).toBe(true);
    expect([
      chat.CONTEXT_READ_MAX_BYTES,
      chat.CONTEXT_CHANNEL_MESSAGES_MAX,
      chat.CONTEXT_THREAD_REPLIES_MAX,
      chat.CONTEXT_SESSION_ITEMS_MAX,
      chat.CONTEXT_READS_PER_TURN_MAX,
    ]).toEqual([32768, 50, 100, 30, 10]);
  });
});
const opus = "anthropic/claude-opus-5-5",
  sonnet = "anthropic/claude-sonnet-5-5",
  haiku = "anthropic/claude-haiku-4-5",
  mini = "openai/gpt-5-mini",
  gpt = "openai/gpt-5";
const pick = (preference: chat.AutoPreference, catalog: string[], hard = false, defaultRef = sonnet) =>
  chat.pickAutoModel({ preference, catalog, hard, defaultRef });
describe("Automatic, effort and cost", () => {
  it("prices map to tiers and unknown models stay balanced", () => {
    expect(Object.keys(chat.MODEL_TIERS).sort()).toEqual(Object.keys(MODEL_PRICES).sort());
    expect(chat.modelTierOf("other/new")).toBe("balanced");
  });
  it("pickAutoModel cost picks the lowest-cost fast model of the catalog, else the lowest-cost model", () => {
    expect(pick("cost", [opus, haiku, mini, sonnet])).toBe(mini);
    expect(pick("cost", [opus, "other/unpriced", sonnet])).toBe(sonnet);
    expect(pick("smartest", [sonnet, gpt, opus])).toBe(opus);
    expect(pick("balanced", [haiku, sonnet, opus])).toBe(sonnet);
    expect(pick("balanced", [haiku, sonnet, opus], true)).toBe(opus);
    expect(pick("balanced", [haiku, opus], true, haiku)).toBe(haiku);
    expect(pick("balanced", [haiku, opus, sonnet], true, haiku)).toBe(sonnet);
  });
  it("never leaves even a partial catalog", () => {
    const pool = [...Object.keys(chat.MODEL_TIERS), "future/new"];
    for (let i = 0; i < 1024; i++) {
      const catalog = pool.filter((_, j) => i & (1 << j));
      for (const preference of chat.AutoPreference.options)
        expect(catalog.length ? catalog : [sonnet]).toContain(pick(preference, catalog, !!(i % 2)));
    }
  });
  it("uses server facts only to identify hard turns", () => {
    const plain = {
      chars: 1500,
      attachments: 0,
      fileRef: false,
      contextRefs: 0,
      skillInvoked: false,
      taskContinuation: false,
    };
    expect(chat.isHardTurn(plain)).toBe(false);
    for (const fact of [
      { chars: 1501 },
      { attachments: 1 },
      { fileRef: true },
      { contextRefs: 1 },
      { skillInvoked: true },
      { taskContinuation: true },
    ])
      expect(chat.isHardTurn({ ...plain, ...fact })).toBe(true);
  });
  it("only applies effort to reasoning models", () => {
    for (const preference of chat.AutoPreference.options) {
      const input = { mode: "auto", preference, ref: opus, pinned: null } as const;
      expect(chat.effectiveEffort(input)).toBe(chat.AUTO_EFFORT[preference]);
      expect(chat.effectiveEffort({ ...input, pinned: "low" })).toBe("low");
      expect(chat.effectiveEffort({ ...input, mode: "fixed" })).toBeNull();
      for (const ref of ["other/new", "openai/gpt-4.1", "mock/mock-1"])
        expect(chat.effectiveEffort({ ...input, ref, pinned: "high" })).toBeNull();
    }
    expect(chat.UpdateBotChatSettingsRequest.safeParse({ modelMode: "fixed" }).success).toBe(false);
    expect(
      chat.UpdateBotChatSettingsRequest.safeParse({ modelMode: "fixed", modelRef: gpt, effort: "xhigh" })
        .success,
    ).toBe(false);
    expect(
      chat.UpdateBotChatSettingsRequest.safeParse({ modelMode: "auto", autoPreference: "smartest" }).success,
    ).toBe(true);
  });
  it("uses 20 observations on each side or clearly marked estimates", () => {
    const input = {
      ref: opus,
      defaultRef: sonnet,
      medians: { [opus]: 300, [sonnet]: 100 },
      counts: { [opus]: 20, [sonnet]: 20 },
    };
    expect(chat.costFactorFrom(input)).toEqual({ value: 3, basis: "usage" });
    for (const ref of [opus, sonnet])
      expect(chat.costFactorFrom({ ...input, counts: { ...input.counts, [ref]: 19 } })).toEqual({
        value: 2,
        basis: "prices",
      });
    expect(chat.priceFactor(opus, "mock/mock-1")).toBeNull();
    expect(chat.priceFactor("other/new", sonnet)).toBeNull();
    expect([0.34, 1.44, 9.96, 12.6].map(chat.roundFactor)).toEqual([0.3, 1.4, 10, 13]);
  });
});
