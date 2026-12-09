import type { UpstreamBehaviour } from "../../../infra/fake-model/server.mjs";
import { type AiStack, type FakeModel, startAiStack, startFakeModel } from "./testing-ai";

/**
 * Phase 07.18.1 test harness (Wave 0): an API stack whose model proxy upstreams are the in-process fake model. The
 * proxy's fixed hosts (`https://api.anthropic.com`, `https://api.openai.com/v1`) are replaced only through the
 * test-only overrides `OCW_MODEL_PROXY_ANTHROPIC_BASE_URL` / `OCW_MODEL_PROXY_OPENAI_BASE_URL` (refused in production),
 * reached through the egress guard as the test hosts `fake-anthropic` and `fake-openai`. No test ever reaches a real
 * provider: the fake enforces Anthropic's setup-token OAuth beta rule, reports raw-body hashes and fails per bearer on
 * demand (`upstream.setBehaviour`).
 */

export type UpstreamProvider = "anthropic" | "openai";

export interface ModelProxyStack extends AiStack {
  upstream: {
    /** The next `times` requests of `bearer` to `provider` (absent = until `reset`) get `behaviour`. */
    setBehaviour(
      provider: UpstreamProvider,
      bearer: string,
      behaviour: UpstreamBehaviour,
      times?: number,
    ): Promise<void>;
    /** Clears every per-bearer behaviour. */
    reset(): Promise<void>;
  };
}

/** The test host names the proxy upstreams use; the egress guard maps them to loopback. */
const TEST_HOSTS = ["fake-anthropic", "fake-openai"] as const;

/**
 * The env that points the proxy upstreams at the fake on `fakePort`, with both test hosts mapped to loopback and
 * merged into any caller `OCW_EGRESS_TEST_HOSTS` (the `testing-hr.ts` pattern). The caller's own `OCW_MODEL_PROXY_*`
 * win; the host names are fixed.
 */
export function modelProxyTestEnv(
  fakePort: string,
  env: Record<string, string> = {},
): Record<string, string> {
  const hosts = (env.OCW_EGRESS_TEST_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h && !TEST_HOSTS.some((name) => h.startsWith(`${name}=`)));
  hosts.push("fake-anthropic=127.0.0.1", "fake-openai=127.0.0.1");
  return {
    OCW_MODEL_PROXY_ANTHROPIC_BASE_URL: `http://fake-anthropic:${fakePort}`,
    OCW_MODEL_PROXY_OPENAI_BASE_URL: `http://fake-openai:${fakePort}/v1`,
    ...env,
    OCW_EGRESS_TEST_HOSTS: hosts.join(","),
  };
}

/** `startAiStack` with the model proxy upstreams on the in-process fake, plus the per-bearer behaviour helpers. */
export async function startModelProxyStack(
  opts: { env?: Record<string, string>; fake?: FakeModel } = {},
): Promise<ModelProxyStack> {
  const fake = opts.fake ?? (await startFakeModel());
  let stack: AiStack;
  try {
    stack = await startAiStack({ fake, env: modelProxyTestEnv(new URL(fake.baseUrl).port, opts.env) });
  } catch (err) {
    if (!opts.fake) await fake.stop().catch(() => {});
    throw err;
  }
  const started = stack;
  const control = async (method: "POST" | "DELETE", body?: unknown) => {
    const res = await fetch(`${fake.baseUrl}/__fake/upstream-behaviour`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    if (res.status !== 204)
      throw new Error(`fake upstream control failed: ${res.status} ${await res.text()}`);
  };
  return {
    ...started,
    upstream: {
      setBehaviour: (provider, bearer, behaviour, times) =>
        control("POST", { provider, bearer, behaviour, ...(times === undefined ? {} : { times }) }),
      reset: () => control("DELETE"),
    },
    async stop() {
      try {
        await started.stop();
      } finally {
        if (!opts.fake) await fake.stop();
      }
    },
  };
}
