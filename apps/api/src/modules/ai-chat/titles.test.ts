import { type AiModelOption, DEFAULT_AI_CHAT_POLICY, type ModelRef } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { describe, expect, it } from "vitest";
import type { ModelGateway } from "../model-gateway";
import { pickTitleModel } from "./titles";

/** Titles run on a small model of the chat's own backend; on a ChatGPT plan without a "luna" slug, a mini/nano slug. */
const plan = (modelId: string): ModelRef => ({ backend: "chatgpt_plan", provider: "openai", modelId });
const option = (ref: ModelRef): AiModelOption =>
  ({ ref, label: ref.modelId, available: true }) as unknown as AiModelOption;
const gatewayListing = (refs: ModelRef[]) =>
  ({
    listModels: async () => ({ models: refs.map(option), defaultRef: refs[0] ?? null }),
  }) as unknown as ModelGateway;
const tx = {} as Tx;

describe("pickTitleModel on a ChatGPT plan", () => {
  it("the configured title model, else a luna slug, else a mini slug, else a nano slug, else the chat's own", async () => {
    const big = plan("gpt-6-astra");
    const pick = (slugs: string[], titleModels: Record<string, string> = {}) =>
      pickTitleModel(tx, gatewayListing(slugs.map(plan)), big, "owner", {
        ...DEFAULT_AI_CHAT_POLICY,
        titleModels,
      }).then((r) => r.modelId);
    expect(await pick(["gpt-6-astra", "gpt-5.6-luna", "gpt-6-mini"], { chatgpt_plan: "gpt-6-mini" })).toBe(
      "gpt-6-mini",
    );
    expect(await pick(["gpt-6-astra", "gpt-6-mini", "gpt-5.6-luna"])).toBe("gpt-5.6-luna");
    expect(await pick(["gpt-6-astra", "gpt-6-nano", "gpt-6-codex-mini"])).toBe("gpt-6-codex-mini");
    expect(await pick(["gpt-6-astra", "gpt-6-nano"])).toBe("gpt-6-nano");
    expect(await pick(["gpt-6-astra", "gpt-6-terminal"])).toBe("gpt-6-astra");
  });
});
