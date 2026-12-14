import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadEnv } from "../../config/env";
import { OCW_WEB_USER_AGENT, providerFetch } from "./http";

const core = {
  env: loadEnv({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://app:x@localhost:5432/ocw",
    AUTH_DATABASE_URL: "postgres://auth:x@localhost:5432/ocw",
    REDIS_URL: "redis://localhost:6379",
    BETTER_AUTH_SECRET: "b".repeat(32),
    OCW_SETUP_TOKEN: "s".repeat(16),
    OCW_ENCRYPTION_KEY: "a".repeat(64),
    OCW_EGRESS_TEST_HOSTS: "web-fixture.test=127.0.0.1",
  }),
};
const calls: string[] = [];
const server = createServer((req, res) => {
  calls.push(req.url ?? "");
  if (req.url === "/never") return;
  if (req.url === "/redirect") {
    res.writeHead(302, { location: "/bad" });
    res.end();
    return;
  }
  if (req.url === "/big") {
    res.end("x".repeat(51));
    return;
  }
  if (req.url === "/blocked") {
    res.writeHead(429, { "retry-after": "12" });
    res.end();
    return;
  }
  res.setHeader("set-cookie", "test=secret");
  res.end(JSON.stringify(req.headers));
});
let origin: string;
const opts = { maxBytes: 1024, timeoutMs: 2000, accept: "application/json" };
beforeAll(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://web-fixture.test:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
it("identifies the client through egress without forwarding cookies or following redirects", async () => {
  for (let i = 0; i < 2; i++) {
    const res = await providerFetch(core, origin, opts);
    if (!res.ok) throw new Error(res.outcome);
    const headers = JSON.parse(res.text);
    expect(headers["user-agent"]).toBe(OCW_WEB_USER_AGENT);
    expect(headers.accept).toBe("application/json");
    expect(headers.cookie).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
  }
  expect(await providerFetch(core, `${origin}/redirect`, opts)).toMatchObject({
    ok: false,
    outcome: "error",
  });
  expect(calls).not.toContain("/bad");
});
it("stops at the body cap and reports truncation", async () => {
  const res = await providerFetch(core, `${origin}/big`, { ...opts, maxBytes: 50 });
  expect(res).toMatchObject({ ok: false, outcome: "error", truncated: true });
});
it("distinguishes timeouts, blocked providers with a reset, and private destinations", async () => {
  expect(await providerFetch(core, `${origin}/never`, { ...opts, timeoutMs: 100 })).toMatchObject({
    ok: false,
    outcome: "timeout",
  });
  expect(await providerFetch(core, `${origin}/blocked`, opts)).toMatchObject({
    ok: false,
    outcome: "blocked",
    retryAfterMs: 12_000,
  });
  expect(await providerFetch(core, origin.replace("web-fixture.test", "127.0.0.1"), opts)).toMatchObject({
    ok: false,
    outcome: "error",
  });
});
