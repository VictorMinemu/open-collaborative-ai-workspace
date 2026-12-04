import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";

const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};
const COOKIE = "ocw.session_token";

let stack: TestStack;
let su: pg.Client;
const logs: string[] = [];

/** A fresh signed-in session of the admin: its own cookie jar and the raw session token it carries. */
async function signIn(): Promise<{ client: TestClient; token: string }> {
  const client = new TestClient(stack.baseUrl);
  const res = await client.request("POST", "/api/auth/sign-in/email", {
    email: ADMIN.email,
    password: ADMIN.password,
  });
  expect(res.status).toBe(200);
  const signed = decodeURIComponent(client.cookies.get(COOKIE) ?? "");
  const token = signed.slice(0, signed.lastIndexOf("."));
  expect(token).not.toBe("");
  return { client, token };
}

const me = (client: TestClient) => client.request("GET", "/api/v1/me");
const meWithCookie = (cookie: string) =>
  new TestClient(stack.baseUrl).request("GET", "/api/v1/me", undefined, { headers: { cookie } });

/** Runs `fn` while `table` cannot be read (renamed away), then puts it back whatever happened. */
async function whileMissing<T>(table: string, fn: () => Promise<T>): Promise<T> {
  const [schema, name] = table.split(".");
  await su.query(`alter table ${schema}.${name} rename to ${name}_unavailable`);
  try {
    return await fn();
  } finally {
    await su.query(`alter table ${schema}.${name}_unavailable rename to ${name}`);
  }
}

beforeAll(async () => {
  stack = await startTestStack({
    env: { LOG_LEVEL: "warn" },
    logStream: { write: (line: string) => void logs.push(line) },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const setup = await new TestClient(stack.baseUrl).request("POST", "/api/v1/setup", {
    token: TEST_SETUP_TOKEN,
    ...ADMIN,
  });
  expect(setup.status).toBe(200);
});

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("invalid, forged, expired or ended sessions stay 'Sign in required' (401)", () => {
  it("a cookie that is not a signed session token → 401 unauthorized", async () => {
    const res = await meWithCookie(`${COOKIE}=garbage`);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: { code: "unauthorized", message: "Sign in required" } });
  });

  it("a real token with a forged signature → 401", async () => {
    const { token } = await signIn();
    const res = await meWithCookie(`${COOKIE}=${encodeURIComponent(`${token}.forged-signature`)}`);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("an expired session (better-auth answers null) → 401", async () => {
    const { client, token } = await signIn();
    expect((await me(client)).status).toBe(200);
    await su.query("update auth.session set expires_at = now() - interval '1 minute' where token = $1", [
      token,
    ]);
    const res = await me(client);
    expect(res.status).toBe(401);
    expect(res.body).toMatchObject({ error: { code: "unauthorized" } });
  });

  it("a session deleted elsewhere → 401", async () => {
    const { client, token } = await signIn();
    expect((await me(client)).status).toBe(200);
    await su.query("delete from auth.session where token = $1", [token]);
    expect((await me(client)).status).toBe(401);
  });
});

describe("a failure while checking the session is a retryable 503, never 'Sign in required'", () => {
  it("the session read fails (better-auth's own database error) → 503 auth_unavailable, logged without the token", async () => {
    const { client, token } = await signIn();
    logs.length = 0;
    const res = await whileMissing("auth.session", () => me(client));
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: { code: "auth_unavailable", message: "The server could not check your session. Try again." },
    });
    const line = logs.find((l) => l.includes("session check failed"));
    expect(line).toBeDefined();
    expect(line).toContain('"stage":"session"');
    expect(logs.join("\n")).not.toContain(token);
    // Once the database answers again the same cookie works: the session was never ended.
    expect((await me(client)).status).toBe(200);
  });

  it("the membership lookup fails → 503 auth_unavailable", async () => {
    const { client, token } = await signIn();
    logs.length = 0;
    const res = await whileMissing("auth.member", () => me(client));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: { code: "auth_unavailable" } });
    const line = logs.find((l) => l.includes("session check failed"));
    expect(line).toContain('"stage":"membership"');
    expect(logs.join("\n")).not.toContain(token);
    expect((await me(client)).status).toBe(200);
  });

  it("the deactivation projection lookup fails → 503 auth_unavailable", async () => {
    const { client } = await signIn();
    const res = await whileMissing("app.org_members", () => me(client));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: { code: "auth_unavailable" } });
    expect((await me(client)).status).toBe(200);
  });
});
