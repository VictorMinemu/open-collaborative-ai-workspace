import { describe, expect, it } from "vitest";

// 07.18.1-17: `model-gateway/index.ts` → `agent` → `account-pool` → `chatgpt-server-sign-in.ts`, which imports from
// `model-gateway` again. When a module graph enters through `model-gateway` (ai-chat, digest, work-memory, the
// multiplayer eval…), `account-pool` evaluates while `model-gateway` is still loading, so nothing in `account-pool` may
// read a `model-gateway` value at load time; only inside functions.
describe("account-pool load order", () => {
  it("loads when model-gateway is imported first", async () => {
    const gateway = await import("../model-gateway");
    const pool = await import("./index");
    expect(gateway.CHATGPT_SCOPES).toContain("chatgpt.tokens.use.direct");
    expect(typeof pool.createAccountPoolModule).toBe("function");
  });
});
