import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { loadEnv } from "../../config/env";
import { telegramClient } from "./telegram-client";

const base = {
  DATABASE_URL: "postgres://app:x@db.internal:6543/ocw",
  AUTH_DATABASE_URL: "postgres://auth:x@db.internal:6543/ocw",
  REDIS_URL: "redis://cache.internal:6380",
  BETTER_AUTH_SECRET: "b".repeat(32),
  OCW_SETUP_TOKEN: "s".repeat(16),
  OCW_ENCRYPTION_KEY: "a".repeat(64),
  OCW_MODEL_PROVIDER: "mock",
  OCW_TEST_ROUTES: "on",
  OCW_EGRESS_TEST_HOSTS: "fake-messaging=127.0.0.1",
  OCW_MESSAGING_TELEGRAM: "on",
};
it("requires test mode, explicit loopback mapping and a fixed fixture origin", () => {
  for (const patch of [
    { NODE_ENV: "production" },
    { OCW_TEST_ROUTES: "off" },
    { OCW_EGRESS_TEST_HOSTS: "" },
    { OCW_MESSAGING_TEST_URL: "http://unapproved.test" },
  ]) {
    expect(() =>
      loadEnv({ ...base, OCW_MESSAGING_TEST_URL: "http://fake-messaging:4444", ...patch }),
    ).toThrow();
  }
});
it("validates identity and webhook state, refuses redirects, huge replies and unsafe errors", async () => {
  const token = `12345678:${randomBytes(25).toString("base64url")}`;
  let calls = 0;
  let mode = "normal";
  const server = createServer((req, res) => {
    calls++;
    if (mode === "redirect") return res.writeHead(302, { location: "http://fake-messaging:1" }).end();
    if (mode === "large") return res.end("x".repeat(1100000));
    const who = { id: 4503599627370494, is_bot: mode !== "human" };
    res.end(
      JSON.stringify(
        mode === "bad"
          ? { ok: false, error_code: 401, description: token }
          : {
              ok: true,
              result: req.url?.endsWith("/getMe")
                ? who
                : { url: mode === "hook" ? "https://example.invalid" : "" },
            },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture unavailable");
    const client = telegramClient(
      loadEnv({ ...base, OCW_MESSAGING_TEST_URL: `http://fake-messaging:${address.port}` }),
      token,
    );
    expect(await client.verify()).toEqual({ identity: "4503599627370494" });
    for (mode of ["hook", "bad", "large", "human", "redirect"]) {
      const result = await client.verify();
      expect(result).toHaveProperty("reason");
      expect(JSON.stringify(result).includes(token)).toBe(false);
    }
    expect(calls).toBe(8);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
