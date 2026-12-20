import { expect, it } from "vitest";
import { buildApp } from "../../app";
import { loadEnv } from "../../config/env";
import { createEnvFileSecretStore } from "../../lib/secret-store";
import { adminPath, identityAccess, syntheticMcpEnv } from "../../testing-external-mcp";
import { keysFixture } from "../../testing-keys";
import { reviewedMcp } from "../../testing-mcp-profile";
import { fenceMcpInstallation, readMcpOAuthPolicy } from "./oauth-policy";

const setup = keysFixture();
it("disabled by default, no issuer or outbound client is consulted and no setting can enable it", async () => {
  const f = setup();
  const res = await f.victor.request("GET", adminPath);
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ status: "off" });
  expect((await f.victor.request("PUT", adminPath, identityAccess())).status).toBe(409);
});
it("requires monotonic transitions, serializes duplicate boot and fences stale processes even after a configuration-less disable", async () => {
  const { stack, su } = setup();
  const initial = syntheticMcpEnv();
  const boot = (source: Record<string, string>) =>
    fenceMcpInstallation(stack.built.core.db, readMcpOAuthPolicy(source));
  const off = await boot({});
  expect(off.generation).toBe(1);
  const [first, second] = await Promise.all([boot(initial), boot(initial)]);
  expect(first).toEqual(second);
  expect(first.generation).toBe(2);
  const different = reviewedMcp("https://second.ocw.test/realms/changed").env;
  await expect(boot(different)).rejects.toThrow(/generation/i);
  expect(await boot(initial)).toEqual(first);
  const rotated = await boot({ ...different, OCW_MCP_GENERATION: "2" });
  expect(rotated.generation).toBe(3);
  await expect(boot(initial)).rejects.toThrow(/generation/i);
  const disabled = await boot({});
  expect(disabled.generation).toBe(4);
  expect(await boot({})).toEqual(disabled);
  await expect(boot({ ...different, OCW_MCP_GENERATION: "2" })).rejects.toThrow(/generation/i);
  const renewed = await boot({ ...initial, OCW_MCP_GENERATION: "3" });
  expect(renewed.generation).toBe(5);
  const state = await su.query(
    "select enabled,generation,operator_generation from app.mcp_installation_state",
  );
  expect(state.rows).toEqual([{ enabled: true, generation: 5, operator_generation: 3 }]);
  const env = loadEnv({
    NODE_ENV: "test",
    DATABASE_URL: stack.db.appUrl,
    AUTH_DATABASE_URL: stack.db.authUrl,
    REDIS_URL: stack.redis.getConnectionUrl(),
    BETTER_AUTH_SECRET: "a".repeat(36),
    OCW_SETUP_TOKEN: "b".repeat(32),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
    ...initial,
    OCW_MCP_GENERATION: "3",
  });
  const worker = await buildApp(env, { logger: false, secretStore: createEnvFileSecretStore(initial) });
  try {
    await worker.app.ready();
    expect(await boot({ ...initial, OCW_MCP_GENERATION: "3" })).toEqual(renewed);
  } finally {
    await worker.close();
  }
});
