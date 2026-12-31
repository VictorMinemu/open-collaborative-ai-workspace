import { describe, expect, it } from "vitest";
import {
  catalogueModel,
  claudeModel,
  FUTURE,
  gptModel,
} from "../../../../../infra/fake-model/fake-models.mjs";
import { parseAnthropic, parseCatalogue, parseOpenAI, parseOpenRouter } from "./parse";

const ids = (page: { models: { id: string }[] } | null) => page?.models.map((m) => m.id);
const of = <T extends { id: string }>(page: { models: T[] } | null, id: string) =>
  page?.models.find((m) => m.id === id);

describe("Anthropic's list", () => {
  it("reads what each model declares, without knowing any of them", () => {
    const page = parseAnthropic(FUTURE.anthropic());
    expect(of(page, "claude-opus-6")).toMatchObject({
      line: "claude-opus",
      status: "active",
      facts: {
        image: true,
        pdf: true,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
        adaptiveThinking: true,
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    });
    expect(of(page, "claude-textonly-1")?.facts.image).toBe(false);
  });

  it("knows a dated id by its short one", () => {
    expect(ids(parseAnthropic(FUTURE.anthropic()))).toContain("claude-haiku-4-5");
  });

  it("asks for the next page only while there is one", () => {
    const page = (has_more: boolean) => parseAnthropic({ ...FUTURE.anthropic(), has_more, last_id: "x" });
    expect(page(true)?.next).toBe("x");
    expect(page(false)?.next).toBeNull();
  });

  it("skips a broken entry and ignores a field of another shape", () => {
    const odd = parseAnthropic({
      data: [
        { id: 7 },
        null,
        claudeModel("claude-opus-6", { capabilities: "all", max_input_tokens: "a lot", created_at: "soon" }),
      ],
    });
    expect(odd?.models).toHaveLength(1);
    expect(odd?.models[0]).toMatchObject({ releasedAt: null, facts: { image: null, contextWindow: null } });
  });

  it("is not a list when the answer has another shape", () => {
    for (const json of [null, "ok", [], {}, { data: "none" }, { error: { message: "no" } }])
      expect(parseAnthropic(json)).toBeNull();
  });
});

describe("OpenAI's list", () => {
  const catalogue = parseCatalogue(FUTURE.catalogue());

  it("offers the ones that talk and nothing else", () => {
    expect(ids(parseOpenAI(FUTURE.openai(), catalogue))).toEqual([
      "gpt-7-sol",
      "gpt-7.1-sol",
      "gpt-7-blind",
      "gpt-5",
      "gpt-5-mini",
    ]);
  });

  it("takes from the catalogue what OpenAI does not say", () => {
    const page = parseOpenAI(FUTURE.openai(), catalogue);
    expect(of(page, "gpt-7.1-sol")?.facts).toMatchObject({
      image: true,
      contextWindow: 1_050_000,
      efforts: ["low", "medium", "high", "xhigh"],
      price: { input: 2, output: 10, cachedInput: 0.2 },
    });
    expect(of(page, "gpt-7-blind")?.facts.image).toBe(false);
    // Nobody describes it yet: nothing is made up here, its family answers later.
    expect(of(page, "gpt-7-sol")?.facts.image).toBeNull();
  });

  it("works without a catalogue", () => {
    expect(ids(parseOpenAI(FUTURE.openai(), null))).toContain("gpt-7.1-sol");
  });

  it("marks one with a shutdown date, and one already shut down", () => {
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const page = parseOpenAI(
      {
        data: [
          { ...gptModel("gpt-5"), shutdown_date: at(86_400_000) },
          { ...gptModel("gpt-5-mini"), shutdown_date: at(-86_400_000) },
        ],
      },
      null,
    );
    expect(page?.models.map((m) => m.status)).toEqual(["deprecated", "retired"]);
  });
});

describe("the public catalogue", () => {
  it("speaks of GPT and Claude under one spelling, and never of a variant", () => {
    expect(Object.keys(parseCatalogue(FUTURE.catalogue()) ?? {}).sort()).toEqual([
      "anthropic/claude-opus-6",
      "anthropic/claude-sonnet-5-5",
      "openai/gpt-7-1-sol",
      "openai/gpt-7-blind",
      "openai/gpt-image-3",
    ]);
  });

  it("is an OpenRouter key's own list too: text out and tools in", () => {
    const page = parseOpenRouter({
      data: [
        ...(FUTURE.catalogue().data as unknown[]),
        catalogueModel("google/gemini-9-pro", { inputs: ["text", "image", "audio"] }),
        catalogueModel("acme/no-tools", { tools: false }),
      ],
    });
    expect(ids(page)).toEqual([
      "openai/gpt-7.1-sol",
      "openai/gpt-7-blind",
      "anthropic/claude-opus-6",
      "anthropic/claude-sonnet-5.5",
      "google/gemini-9-pro",
    ]);
    expect(of(page, "google/gemini-9-pro")?.facts.audio).toBe(true);
  });

  it("is nothing when it answers something else", () => {
    expect(parseCatalogue({ data: [] })).toBeNull();
    expect(parseCatalogue("<html>")).toBeNull();
  });
});
