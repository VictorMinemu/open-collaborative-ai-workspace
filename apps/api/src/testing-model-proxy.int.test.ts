import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { egressFor } from "./lib/egress";
import { type ModelProxyStack, modelProxyTestEnv, startModelProxyStack } from "./testing-model-proxy";

/**
 * The 07.18.1 harness itself: the stack's API takes the test-only upstream overrides, and its own egress guard reaches
 * the in-process fake by the test host names, where the per-bearer behaviours apply. Never a real provider.
 */
describe("startModelProxyStack (07.18.1-02)", () => {
  let stack: ModelProxyStack;
  const TOKEN = "sk-ant-oat01-harness-0000000000";

  beforeAll(async () => {
    stack = await startModelProxyStack({ env: { OCW_EGRESS_TEST_HOSTS: "fake-fx=127.0.0.1" } });
  });
  afterAll(async () => {
    await stack?.stop();
  });

  it("points both proxy upstreams at the fake by test host names, keeping the caller's test hosts", () => {
    const port = new URL(stack.fake.baseUrl).port;
    expect(stack.env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL).toBe(`http://fake-anthropic:${port}`);
    expect(stack.env.OCW_MODEL_PROXY_OPENAI_BASE_URL).toBe(`http://fake-openai:${port}/v1`);
    expect([...stack.env.OCW_EGRESS_TEST_HOSTS.entries()]).toEqual([
      ["fake-fx", "127.0.0.1"],
      ["fake-anthropic", "127.0.0.1"],
      ["fake-openai", "127.0.0.1"],
    ]);
  });

  it("the API's egress guard reaches the fake Anthropic upstream, where a per-bearer behaviour applies", async () => {
    const egress = egressFor(stack.env);
    const url = `${stack.env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL}/v1/messages/count_tokens`;
    const raw = JSON.stringify({ model: "claude-fake", messages: [{ role: "user", content: "hi" }] });
    const headers = {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
      authorization: `Bearer ${TOKEN}`,
    };
    stack.fake.reset();
    const ok = await egress.fetch(url, { method: "POST", headers, body: raw });
    expect(ok.status).toBe(200);
    expect((await ok.json()) as { input_tokens: number }).toMatchObject({ input_tokens: expect.any(Number) });
    expect(stack.fake.requests("anthropic_count_tokens")[0]?.rawBodySha256).toBe(
      createHash("sha256").update(raw).digest("hex"),
    );

    await stack.upstream.setBehaviour("anthropic", TOKEN, "limit_429", 1);
    const limited = await egress.fetch(url, { method: "POST", headers, body: raw });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("anthropic-ratelimit-unified-status")).toBe("rejected");
    await limited.body?.cancel();
    await stack.upstream.reset();
  });

  it("modelProxyTestEnv lets the caller's own overrides win but never their host mapping", () => {
    const env = modelProxyTestEnv("9", {
      OCW_MODEL_PROXY_OPENAI_BASE_URL: "http://fake-openai:1/v1",
      OCW_EGRESS_TEST_HOSTS: "fake-openai=127.0.0.2, other=127.0.0.1",
    });
    expect(env.OCW_MODEL_PROXY_OPENAI_BASE_URL).toBe("http://fake-openai:1/v1");
    expect(env.OCW_MODEL_PROXY_ANTHROPIC_BASE_URL).toBe("http://fake-anthropic:9");
    expect(env.OCW_EGRESS_TEST_HOSTS).toBe("other=127.0.0.1,fake-anthropic=127.0.0.1,fake-openai=127.0.0.1");
  });
});
