import { describe, expect, it } from "vitest";
import { MODEL_PROVIDER_CATALOG, modelLabel } from "./agent";
import { effectiveEffort, isReasoningModel, modelTierOf, pickAutoModel } from "./bot-chat";
import {
  CELL_NATIVE_MODELS,
  claudeThinksAdaptively,
  compareVersions,
  isConversationModel,
  modelAcceptsImages,
  modelCapabilities,
  modelLine,
  NO_FACTS,
} from "./model-catalog";
import { declaredPrice, estimateCostMicros } from "./model-prices";

const images = (provider: string, ids: string[]) => ids.map((id) => [id, modelAcceptsImages(provider, id)]);
const all = (ids: string[], value: boolean) => ids.map((id) => [id, value]);

/** What each provider's own pages say on 2026-12-30 (ADR-0187). */
const GPT_READS_IMAGES = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "gpt-6-astra",
  "gpt-5.6-terra",
  "gpt-5.5",
  "gpt-5.4-nano",
  "gpt-5.4-pro",
  "gpt-5.3-codex",
  "gpt-5-codex",
  "gpt-5",
  "gpt-5-mini",
  "gpt-4.1",
  "gpt-4.1-nano",
  "gpt-4o",
  "gpt-4o-mini",
  "o3",
  "o3-pro",
  "o4-mini",
];
const OPENAI_NO_IMAGES = [
  "gpt-6.2-cyber",
  "gpt-4",
  "gpt-3.5-turbo",
  "o3-mini",
  "o1-mini",
  "gpt-oss-120b",
  "gpt-4o-search-preview",
  "gpt-4o-audio-preview",
  "gpt-4o-mini-tts",
  "gpt-4o-transcribe",
  "text-embedding-3-small",
];

describe("modelAcceptsImages: what a model reads (ADR-0187)", () => {
  it("a GPT or Claude nobody has heard of reads images from its first day, by key, by plan and through OpenRouter", () => {
    const gpt = ["gpt-7", "gpt-7-sol", "gpt-7.1-astra", "gpt-10-luna", "gpt-12.4-something"];
    const claude = ["claude-opus-6", "claude-sonnet-7-1", "claude-haiku-6-5", "claude-newline-1"];
    expect(images("openai", gpt)).toEqual(all(gpt, true));
    expect(images("openai-codex", gpt)).toEqual(all(gpt, true));
    expect(images("anthropic", claude)).toEqual(all(claude, true));
    expect(modelAcceptsImages("openrouter", "openai/gpt-7-sol")).toBe(true);
    expect(modelAcceptsImages("openrouter", "anthropic/claude-opus-6")).toBe(true);
    expect(modelAcceptsImages("openrouter", "google/gemini-9-pro")).toBe(true);
    expect(modelAcceptsImages("openai-codex", "GPT-7-Sol")).toBe(true);
  });

  it("tells the truth of every model of today", () => {
    expect(images("openai", GPT_READS_IMAGES)).toEqual(all(GPT_READS_IMAGES, true));
    expect(images("openai", OPENAI_NO_IMAGES)).toEqual(all(OPENAI_NO_IMAGES, false));
    for (const entry of MODEL_PROVIDER_CATALOG)
      for (const m of entry.models)
        expect([m.id, modelAcceptsImages(entry.provider, m.id)]).toEqual([m.id, true]);
    expect(modelAcceptsImages("mock", "mock-1")).toBe(true);
  });

  it("what is declared wins over the family, both ways", () => {
    expect(modelAcceptsImages("openai", "gpt-7-text", { image: false, pdf: null, audio: null })).toBe(false);
    expect(modelAcceptsImages("anthropic", "claude-opus-6", { image: false, pdf: null, audio: null })).toBe(
      false,
    );
    expect(modelAcceptsImages("openrouter", "qwen/qwen-9-vl", { image: true, pdf: null, audio: null })).toBe(
      true,
    );
    // Nobody says: the family.
    expect(modelAcceptsImages("openai", "gpt-7-sol", NO_FACTS)).toBe(true);
  });

  it("an unknown family is closed", () => {
    expect(modelAcceptsImages("openai-compatible", "llama-3.1-70b")).toBe(false);
    expect(modelAcceptsImages("openai-compatible", "gpt-7")).toBe(false);
    expect(modelAcceptsImages("openrouter", "meta-llama/llama-3.1-8b")).toBe(false);
    expect(modelAcceptsImages("openai", "omni-9")).toBe(false);
  });

  it("nobody is said to hear audio unless it is declared", () => {
    expect(modelCapabilities("openai", "gpt-7-sol").audio).toBe(false);
    expect(modelCapabilities("anthropic", "claude-opus-6").audio).toBe(false);
    expect(modelCapabilities("openai", "gpt-6.3-astra", { image: true, pdf: true, audio: true }).audio).toBe(
      true,
    );
  });
});

describe("isConversationModel: what may be offered to a bot", () => {
  it("leaves out voice, pictures, embeddings, moderation, search, research and snapshots", () => {
    for (const id of [
      "text-embedding-4",
      "omni-moderation-latest",
      "gpt-image-3",
      "gpt-5.4-image-2",
      "gpt-audio-2",
      "gpt-realtime-3",
      "gpt-live-2",
      "gpt-live-transcribe",
      "gpt-4o-mini-tts",
      "gpt-7-search-preview",
      "gpt-oss-120b",
      "gpt-7-chat-latest",
      "gpt-7-cyber",
      "gpt-7-sol-2027-03-01",
      "o3-deep-research",
      "whisper-1",
      "sora-3",
      "dall-e-3",
    ])
      expect([id, isConversationModel("openai", id)]).toEqual([id, false]);
    for (const id of ["gpt-7", "gpt-7-sol", "gpt-7.1-astra-pro", "gpt-6.3-astra", "gpt-5-mini"])
      expect([id, isConversationModel("openai", id)]).toEqual([id, true]);
    expect(isConversationModel("anthropic", "claude-opus-6")).toBe(true);
    expect(isConversationModel("openrouter", "openai/gpt-7-sol:batch")).toBe(false);
    expect(isConversationModel("openrouter", "~openai/gpt-latest")).toBe(false);
  });

  it("offers a name nobody expected once it is described", () => {
    expect(isConversationModel("openai", "omega-1")).toBe(false);
    expect(isConversationModel("openai", "omega-1", { textOutputOnly: true, tools: true })).toBe(true);
    expect(isConversationModel("openai", "gpt-audio-9", { textOutputOnly: true, tools: true })).toBe(false);
  });

  it("believes the provider when it says it writes no text or takes no tools", () => {
    expect(isConversationModel("openrouter", "openai/gpt-7-sol", { tools: false })).toBe(false);
    expect(isConversationModel("openrouter", "google/gemini-9", { textOutputOnly: false })).toBe(false);
  });
});

describe("names, lines and effort of a model nobody listed", () => {
  it("reads as a name", () => {
    expect(modelLabel("openai", "gpt-7.1-sol")).toBe("GPT-7.1 Sol");
    expect(modelLabel("openai-codex", "gpt-7")).toBe("GPT-7");
    expect(modelLabel("anthropic", "claude-opus-6")).toBe("Claude Opus 6");
    expect(modelLabel("anthropic", "claude-sonnet-6-1")).toBe("Claude Sonnet 6.1");
    expect(modelLabel("openrouter", "anthropic/claude-opus-6.1")).toBe("Claude Opus 6.1");
    expect(modelLabel("openrouter", "qwen/qwen-9")).toBe("qwen/qwen-9");
    expect(modelLabel("openai-compatible", "llama-4-70b")).toBe("llama-4-70b");
  });

  it("groups the versions of one line", () => {
    expect(modelLine("gpt-7.1-sol")).toBe(modelLine("gpt-6-sol"));
    expect(modelLine("claude-opus-6")).toBe(modelLine("claude-opus-5-5"));
    expect(modelLine("anthropic/claude-opus-6")).toBe(modelLine("anthropic/claude-opus-5.5"));
    expect(modelLine("gpt-7-luna")).not.toBe(modelLine("gpt-7-sol"));
    expect(compareVersions("gpt-7-sol", "gpt-6.2-sol")).toBeGreaterThan(0);
    expect(compareVersions("claude-opus-5-10", "claude-opus-5-9")).toBeGreaterThan(0);
    expect(compareVersions("claude-opus-6", "claude-opus-5-6")).toBeGreaterThan(0);
  });

  it("offers Effort on a new model, and on today's exactly as before", () => {
    expect(isReasoningModel("anthropic/claude-opus-6")).toBe(true);
    expect(isReasoningModel("openai/gpt-7-sol")).toBe(true);
    expect(isReasoningModel("openai-codex/gpt-7-sol")).toBe(true);
    expect(isReasoningModel("openai/gpt-7-sol", { ...NO_FACTS, efforts: [] })).toBe(false);
    expect(isReasoningModel("anthropic/claude-opus-4-1")).toBe(false);
    const before = [...CELL_NATIVE_MODELS].filter((ref) => isReasoningModel(ref));
    expect(before.sort()).toEqual([
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-opus-5-5",
      "anthropic/claude-sonnet-5-5",
      "openai/gpt-5",
      "openai/gpt-5-mini",
      "openrouter/anthropic/claude-sonnet-5.5",
      "openrouter/openai/gpt-5",
    ]);
    const auto = { mode: "auto", preference: "cost", pinned: null } as const;
    expect(effectiveEffort({ ...auto, ref: "openai-codex/gpt-6-astra" })).toBeNull();
    expect(effectiveEffort({ ...auto, ref: "openai-codex/gpt-7-sol" })).toBe("low");
  });

  it("knows which Claude thinks adaptively", () => {
    for (const id of ["claude-opus-6", "claude-newline-1", "claude-sonnet-5-6"])
      expect([id, claudeThinksAdaptively(id)]).toEqual([id, id !== "claude-newline-1"]);
    expect(claudeThinksAdaptively("claude-newline-1", { ...NO_FACTS, adaptiveThinking: true })).toBe(true);
    expect(claudeThinksAdaptively("claude-3-5-sonnet-20241022")).toBe(false);
    expect(claudeThinksAdaptively("claude-haiku-4-5")).toBe(false);
  });
});

describe("the price of a model the table does not have", () => {
  const price = { input: 3, output: 30, cachedInput: 0.3 };
  const usage = { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0 };

  it("counts what the catalogue declares, never over a row of the table", () => {
    const declared = declaredPrice({ price });
    expect(estimateCostMicros("org_key", "openai", "gpt-7-sol", usage, declared)).toEqual({
      costMicrosUsd: 6000,
      priceRef: "declared:openai/gpt-7-sol",
    });
    expect(estimateCostMicros("org_key", "openai", "gpt-5", usage, declared).costMicrosUsd).toBe(2250);
    expect(estimateCostMicros("org_key", "openai", "gpt-7-sol", usage).costMicrosUsd).toBeNull();
    expect(
      estimateCostMicros("chatgpt_plan", "openai", "gpt-7-sol", usage, declared).costMicrosUsd,
    ).toBeNull();
  });

  it("places it in Auto by that price", () => {
    const declared = declaredPrice({ price });
    if (!declared) throw new Error("no price");
    expect(modelTierOf("openai/gpt-7-sol", declared)).toBe("frontier");
    expect(modelTierOf("openai/gpt-7-sol")).toBe("balanced");
    const catalog = ["openai/gpt-5", "openai/gpt-7-sol"];
    const pick = { preference: "smartest", catalog, defaultRef: "openai/gpt-5", hard: false } as const;
    expect(pickAutoModel({ ...pick, prices: { "openai/gpt-7-sol": declared } })).toBe("openai/gpt-7-sol");
  });
});
