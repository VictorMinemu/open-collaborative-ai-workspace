import { expect, it } from "vitest";
import { AgentChannelToolRefusal as CellRefusal } from "./agent-channel-protocol.js";
import { REFUSAL_SENTENCE } from "./connector-tools.js";

const contracts = (file: string) => new URL(`../../../packages/contracts/src/${file}`, import.meta.url).href;
it("accepts only supported personal-use responses with fixed, non-retrying language", async () => {
  const { AgentChannelToolRefusal: PublicRefusal } = (await import(contracts("agent-channel.ts"))) as {
    AgentChannelToolRefusal: typeof CellRefusal;
  };
  const { KeyUseRefusal } = (await import(contracts("key-use.ts"))) as {
    KeyUseRefusal: { options: string[] };
  };
  for (const code of KeyUseRefusal.options) {
    expect(PublicRefusal.safeParse(code).success).toBe(true);
    expect(CellRefusal.safeParse(code).success).toBe(true);
    const sentence = (REFUSAL_SENTENCE as Record<string, string>)[code];
    expect(sentence).toBeTruthy();
    expect(sentence).not.toMatch(/https?:|submit again|try again/i);
  }
  expect(CellRefusal.safeParse("key_use_authorized").success).toBe(false);
});
