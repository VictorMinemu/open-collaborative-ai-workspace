import { modelLine, NO_FACTS, type ProviderModel } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { type MergeContext, mergeModels } from "./merge";
import type { Listed } from "./parse";

const NOW = new Date("2027-01-10T06:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

const listed = (id: string, extra: Partial<Listed> = {}): Listed => ({
  id,
  label: null,
  line: modelLine(id),
  releasedAt: daysAgo(3),
  retiresAt: null,
  status: "active",
  facts: NO_FACTS,
  ...extra,
});
const stored = (id: string, extra: Partial<ProviderModel> = {}): ProviderModel => ({
  ...listed(id),
  firstSeenAt: daysAgo(30),
  missingSince: null,
  state: "none",
  ...extra,
});
const ctx = (extra: Partial<MergeContext> = {}): MergeContext => ({
  provider: "openai",
  now: NOW,
  allowed: ["gpt-5", "gpt-5-mini"],
  autoAdd: true,
  needsPrice: false,
  ...extra,
});
const added = (prev: ProviderModel[], today: Listed[], extra: Partial<MergeContext> = {}) =>
  mergeModels(prev, today, ctx(extra)).added;

describe("what comes on by itself", () => {
  it("a new model, whatever its version", () => {
    expect(added([], [listed("gpt-7-sol")])).toEqual(["gpt-7-sol"]);
    expect(
      added([], [listed("claude-opus-6"), listed("claude-sonnet-5-5")], {
        provider: "anthropic",
        allowed: ["claude-sonnet-5-5", "claude-opus-5-5"],
      }),
    ).toEqual(["claude-opus-6"]);
  });

  it("only the latest of a line", () => {
    expect(added([], [listed("gpt-7-sol"), listed("gpt-7.1-sol"), listed("gpt-6-sol")])).toEqual([
      "gpt-7.1-sol",
    ]);
  });

  it("never one released long ago, a dearer variant, or one on its way out", () => {
    expect(added([], [listed("gpt-7-sol", { releasedAt: daysAgo(400) })])).toEqual([]);
    expect(added([], [listed("gpt-7-sol"), listed("gpt-7-sol-pro")])).toEqual(["gpt-7-sol"]);
    expect(added([], [listed("gpt-7-sol", { status: "deprecated" })])).toEqual([]);
  });

  it("nothing while the switch is off, and everything is still listed", () => {
    const result = mergeModels([], [listed("gpt-7-sol")], ctx({ autoAdd: false }));
    expect(result.added).toEqual([]);
    expect(result.models.map((m) => m.id)).toEqual(["gpt-7-sol"]);
  });

  it("neither what was turned off nor the next of its line", () => {
    const off = stored("gpt-7-sol", { state: "declined" });
    expect(added([off], [listed("gpt-7-sol"), listed("gpt-7.1-sol")])).toEqual([]);
    // Taken out before there was any check: the preselected Opus.
    expect(
      added([], [listed("claude-opus-6")], { provider: "anthropic", allowed: ["claude-sonnet-5-5"] }),
    ).toEqual([]);
  });

  it("one that was listed and left off stays off", () => {
    expect(added([stored("gpt-7-sol")], [listed("gpt-7-sol")])).toEqual([]);
  });

  it("behind an OpenRouter key, only the next of what is in use", () => {
    const today = [listed("openai/gpt-6"), listed("acme/huge-1"), listed("anthropic/claude-opus-6")];
    expect(added([], today, { provider: "openrouter", allowed: ["openai/gpt-5"] })).toEqual(["openai/gpt-6"]);
  });

  it("waits for a price while the company caps its daily cost, and comes on when there is one", () => {
    const first = mergeModels([], [listed("gpt-7-sol")], ctx({ needsPrice: true }));
    expect(first.added).toEqual([]);
    expect(first.models[0]?.state).toBe("waiting");
    const priced = listed("gpt-7-sol", {
      facts: { ...NO_FACTS, price: { input: 2, output: 10, cachedInput: null } },
    });
    expect(added(first.models, [priced], { needsPrice: true })).toEqual(["gpt-7-sol"]);
  });

  it("never more than an administrator could save", () => {
    const allowed = Array.from({ length: 50 }, (_, i) => `x-${i}-m`);
    expect(added([], [listed("gpt-7-sol")], { allowed })).toEqual([]);
  });
});

describe("what is known stays known", () => {
  it("a model that left the list is marked and kept", () => {
    const { models } = mergeModels([stored("gpt-5")], [listed("gpt-7-sol")], ctx());
    expect(models.find((m) => m.id === "gpt-5")?.missingSince).toBe(NOW.toISOString());
  });

  it("is forgotten after three months only when nobody may use it", () => {
    const gone = { missingSince: daysAgo(120) };
    const { models } = mergeModels(
      [stored("gpt-5", gone), stored("gpt-4o", gone)],
      [listed("gpt-7-sol")],
      ctx(),
    );
    expect(models.map((m) => m.id).sort()).toEqual(["gpt-5", "gpt-7-sol"]);
  });

  it("keeps what was declared yesterday when today nobody says", () => {
    const prev = stored("gpt-7-sol", { facts: { ...NO_FACTS, image: false, contextWindow: 9 } });
    const { models } = mergeModels(
      [prev],
      [listed("gpt-7-sol", { facts: { ...NO_FACTS, contextWindow: 10 } })],
      ctx(),
    );
    expect(models[0]?.facts).toMatchObject({ image: false, contextWindow: 10 });
  });

  it("the same list twice changes nothing", () => {
    const first = mergeModels([], [listed("gpt-7-sol"), listed("gpt-5")], ctx());
    const allowed = ["gpt-5", "gpt-5-mini", ...first.added];
    const again = mergeModels(first.models, [listed("gpt-7-sol"), listed("gpt-5")], ctx({ allowed }));
    expect(again.added).toEqual([]);
    expect(again.models.find((m) => m.id === "gpt-7-sol")?.state).toBe("auto");
  });
});
