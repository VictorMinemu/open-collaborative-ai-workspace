import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app";
import { type AuthzMode, markDecided } from "./authz";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";

/**
 * SC3 / ORG-03 (02-15): no ad-hoc authorization check can be merged. Every route declares how it is
 * authorized, the public surface is an explicit allowlist, and in tests a non-public route that answers 2xx
 * without a resolver decision fails with a 500 (strict mode).
 */

/** The only routes that answer without a principal. Adding one is a reviewed change to this list. */
const PUBLIC_ROUTES = [
  "GET /health",
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-out",
  "GET /api/auth/get-session",
  "GET /api/auth/token",
  "GET /api/auth/jwks",
  "GET /api/v1/setup/status",
  "POST /api/v1/setup",
  "GET /api/v1/invitations/:id",
  "POST /api/v1/invitations/:id/accept",
  "GET /api/v1/auth/capabilities",
  "POST /api/v1/password-reset/request",
  "POST /api/v1/password-reset",
  "POST /api/v1/devices/enroll",
  // 07.12-02 (D-03): a server starts a device-code pairing and polls for its token before any session exists.
  "POST /api/v1/devices/pairings",
  "POST /api/v1/devices/pairings/token",
  // 07.12-06 (D-01, D-13): a server downloads the Local Runtime and its installer before any session exists.
  "GET /api/v1/runtime/version",
  "GET /api/v1/runtime/bundle",
  "GET /api/v1/runtime/bundle.sha256",
  "GET /api/v1/runtime/install.sh",
  // 07.17.1-03 (D-03, PD-16): a server's daemon fetches the served bundle's npm lockfile to update itself.
  "GET /api/v1/runtime/npm-shrinkwrap.json",
  // 07.4-10: the OAuth callback checks the member's session against the flow by hand; the CIMD document is public.
  "GET /api/v1/connectors/oauth/callback",
  "GET /api/v1/connectors/oauth/client-metadata.json",
  // 07.6-10 (D-02, D-07): another app posts signed webhooks; the Standard Webhooks signature is the authentication.
  "POST /api/v1/hooks/:publicId",
  // 07.25-27 (D-14, D-35): the HTML preview frame fetch carries no session; its capability token is the credential.
  "GET /api/v1/files/preview",
].sort();

/** Framework documentation routes (Scalar / Swagger) carry no data and are excluded by prefix. */
const isDocs = (key: string) => / \/docs(\/|$)/.test(key);

let stack: TestStack;

beforeAll(async () => {
  stack = await startTestStack();
});
afterAll(async () => {
  await stack?.stop();
});

describe("module wiring (07.6-03)", () => {
  it("wires the 07.6 modules once, next to the existing ones, with the job runtime on core", () => {
    expect(stack.built.moduleNames).toEqual(
      expect.arrayContaining(["automation", "watched", "digest", "work-memory", "chat", "work-session"]),
    );
    expect(new Set(stack.built.moduleNames).size).toBe(stack.built.moduleNames.length);
    expect(typeof stack.built.core.jobs.sendInTx).toBe("function");
  });
});

describe("route authorization coverage (strict in tests)", () => {
  it("runs in strict mode under NODE_ENV=test", () => {
    expect(stack.env.NODE_ENV).toBe("test");
    expect(stack.built.authz.strict).toBe(true);
  });

  it("every route declares config.authz", () => {
    const routes = [...stack.built.authz.routes].filter(([key]) => !isDocs(key));
    expect(routes.length).toBeGreaterThan(80);
    const undeclared = routes.filter(([, mode]) => mode === undefined).map(([key]) => key);
    expect(undeclared).toEqual([]);
  });

  it("the public routes equal the allowlist exactly", () => {
    const pub = [...stack.built.authz.routes]
      .filter(([key, mode]) => mode === "public" && !isDocs(key))
      .map(([key]) => key)
      .sort();
    expect(pub).toEqual(PUBLIC_ROUTES);
  });

  it("the three WebSocket routes declare their principal kind", () => {
    const modes = stack.built.authz.routes;
    expect(modes.get("GET /ws")).toBe<AuthzMode>("user");
    expect(modes.get("GET /runtime/ws")).toBe<AuthzMode>("device");
    expect(modes.get("GET /agent-channel/v1/ws")).toBe<AuthzMode>("cell");
  });

  it("the device-code pairing decisions (07.12-02) are user routes", () => {
    const modes = stack.built.authz.routes;
    for (const path of ["lookup", "approve", "deny"]) {
      expect(modes.get(`POST /api/v1/devices/pairings/${path}`)).toBe<AuthzMode>("user");
    }
  });

  it("the Work Zone proposal routes (07.5-08) are cell routes", () => {
    const modes = stack.built.authz.routes;
    expect(modes.get("POST /agent-channel/v1/work-zone/projects")).toBe<AuthzMode>("cell");
    expect(modes.get("POST /agent-channel/v1/work-zone/proposals")).toBe<AuthzMode>("cell");
  });

  it("a route that answers 2xx without a resolver decision fails with 500", async () => {
    const built = await buildApp(stack.env, { logger: false });
    try {
      built.app.get("/api/v1/zz-undecided", { config: { authz: "user" } }, async () => ({ ok: true }));
      built.app.get("/api/v1/zz-decided", { config: { authz: "user" } }, async (req) => {
        markDecided(req);
        return { ok: true };
      });
      await built.app.ready();
      expect((await built.app.inject({ method: "GET", url: "/api/v1/zz-undecided" })).statusCode).toBe(500);
      expect((await built.app.inject({ method: "GET", url: "/api/v1/zz-decided" })).statusCode).toBe(200);
      expect(built.authz.undecided).toEqual([]);
    } finally {
      await built.close();
    }
  });

  it("GET /api/v1/me still reports the organization role, read from org_members", async () => {
    const c = new TestClient(stack.baseUrl);
    const setup = await c.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    });
    expect(setup.status).toBe(200);
    // Cookie and Bearer JWT principals carry no role; both read it from the projection.
    expect((await c.request("GET", "/api/v1/me")).body).toMatchObject({ organization: { role: "admin" } });
    const jwt = await c.token();
    const bearer = await c.request("GET", "/api/v1/me", undefined, {
      noCookies: true,
      headers: { authorization: `Bearer ${jwt}` },
    });
    expect(bearer.status).toBe(200);
    expect(bearer.body).toMatchObject({ organization: { role: "admin" } });
    expect(stack.built.authz.undecided).toEqual([]);
  });
});
