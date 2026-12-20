import { expect, it } from "vitest";
import { miniAppTlsEdge, productionProbeEnv } from "./mini-app-tls";

it("confines the optional TLS probe to the isolated database and loopback service", () => {
  expect(() => productionProbeEnv({ DATABASE_URL: "postgres://localhost/production" }, 6795, 6794)).toThrow();
  const env = productionProbeEnv(
    {
      DATABASE_URL: "postgres://127.0.0.1:6732/ocw_e2e",
      AUTH_DATABASE_URL: "postgres://127.0.0.1:6732/ocw_e2e",
      REDIS_URL: "redis://127.0.0.1:6779/9",
      OCW_CHATGPT_API_BASE_URL: "http://provider.invalid",
      OCW_EGRESS_TEST_HOSTS: "bogus",
      BETTER_AUTH_SECRET: "other",
    },
    6795,
    6794,
  );
  expect(env.NODE_ENV).toBe("production");
  expect(env.OCW_TRUST_PROXY).toBe("127.0.0.1");
  expect(env.BETTER_AUTH_SECRET).not.toBe("other");
  expect(env.OCW_CHATGPT_API_BASE_URL).toBeUndefined();
  expect(env.OCW_EGRESS_TEST_HOSTS).toBeUndefined();
});

it("accepts only the proof certificate on its named hosts and rejects a sibling", async () => {
  const edge = await miniAppTlsEdge();
  try {
    expect((await edge.get("workspace.test", "/check")).status).toBe(200);
    await expect(edge.get("sibling.test", "/check")).rejects.toMatchObject({
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    await expect(edge.get("viewer.test", "/check", false)).rejects.toThrow();
  } finally {
    await edge.close();
  }
});
