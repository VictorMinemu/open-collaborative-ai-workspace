import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app";
import { type AuthzMode, markDecided } from "./authz";
import { loadEnv } from "./config/env";
import { createEnvFileSecretStore } from "./lib/secret-store";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "./testing";
import { syntheticMcpEnv } from "./testing-external-mcp";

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
  // One scoped bootstrap grant and the approved key are checked by the route itself.
  "POST /api/v1/devices/pairings/complete",
  // Generate a fresh challenge without checking existence, then require a matching one-use proof.
  "POST /api/v1/devices/pairings/recover/challenge",
  "POST /api/v1/devices/pairings/recover",
  // Only a nonce is public. A signed proof and a current device.link decision are mandatory for issuance.
  "POST /api/v1/devices/challenge",
  // 07.12-06 (D-01, D-13): a server downloads the Local Runtime and its installer before any session exists.
  "GET /api/v1/runtime/version",
  "GET /api/v1/runtime/bundle",
  "GET /api/v1/runtime/bundle.sha256",
  "GET /api/v1/runtime/install.sh",
  // 07.17.1-03 (D-03, PD-16): a server's daemon fetches the served bundle's npm lockfile to update itself.
  "GET /api/v1/runtime/npm-shrinkwrap.json",
  // 07.4-10: the OAuth callback checks the member's session against the flow by hand; the CIMD document is public.
  // Hosted returns consume an opaque single-use state before checking the session and connected account.
  "GET /api/v1/connectors/advanced/callback",
  "GET /api/v1/connectors/oauth/callback",
  "GET /api/v1/connectors/oauth/client-metadata.json",
  // 07.6-10 (D-02, D-07): another app posts signed webhooks; the Standard Webhooks signature is the authentication.
  "POST /api/v1/hooks/:publicId",
  // Retire an exact installation with its one-use proof after logout. There is no inbox access here.
  "POST /api/v1/native-notices/retire",
  // 07.25-27 (D-14, D-35): the HTML preview frame fetch carries no session; its capability token is the credential.
  "GET /api/v1/files/preview",
  // ADR-0173: a mini app's page asks without a session. Its token, good for 120 s, is the credential.
  "GET /api/v1/apps/frame",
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
      expect.arrayContaining([
        "automation",
        "watched",
        "digest",
        "work-memory",
        "memory-growth",
        "chat",
        "work-session",
      ]),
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

  it("binds the complete Work Session surface to its intended principal", () => {
    const { routes, strict, undecided } = stack.built.authz;
    const base = "/api/v1/work-sessions";
    const item = `${base}/:id`;
    const admissions = "/api/v1/work-admissions";
    const users = [
      `GET ${admissions}`,
      `GET ${admissions}/:id`,
      `GET ${admissions}/by-operation/:operationId`,
      `DELETE ${admissions}/:id`,
      `POST ${admissions}/:id/decision`,
      `GET ${base}`,
      `POST ${base}`,
      `POST ${base}/launch-review`,
      `GET ${base}/origins/:messageId`,
      `POST ${base}/origins/:messageId/open`,
      `GET ${base}/history`,
      `GET ${item}`,
      "GET /api/v1/work-artifacts/redeem",
      "GET /api/v1/work-artifacts/validate",
      `GET ${item}/artifacts`,
      `GET ${item}/artifacts/transfers/:transferId`,
      `POST ${item}/artifacts/:artifactId/shares`,
      `POST ${item}/artifacts/:artifactId/links`,
      `POST ${item}/artifacts/:artifactId/result`,
      `DELETE ${item}/artifacts/:artifactId/shares`,
      `POST ${item}/artifacts`,
      `PATCH ${item}`,
      `DELETE ${item}/follow`,
      `DELETE ${item}/prompts/:pid`,
      `PATCH ${item}/prompts/:pid`,
      `PATCH ${item}/settings`,
      `PUT ${item}/follow`,
      `PUT ${item}/participants/:userId/template`,
      `PUT ${item}/runtime`,
      `PUT ${item}/visibility`,
      "GET /api/v1/work-zone-policy",
      "PUT /api/v1/work-zone-policy",
      "GET /api/v1/work-zone/controls",
      ...[
        "assign",
        "connector-calls",
        "controls",
        "diff",
        "memory",
        "skills",
        "transcript",
        "visibility",
        "visibility/people",
      ].map((action) => `GET ${item}/${action}`),
      ...[
        "approvals/:aid",
        "archive",
        "assign",
        "checkout",
        "commands",
        "comments",
        "continue",
        "convert",
        "files/lookup",
        "interrupt",
        "memory/propose",
        "prompts",
        "prompts/:pid/steer",
        "settle",
        "unsettle",
      ].map((action) => `POST ${item}/${action}`),
    ];
    const cells = ["download", "prompt", "read", "start", "stop", "upload"].map(
      (action) => `POST /agent-channel/v1/work-sessions/${action}`,
    );
    const devices = [
      "GET /api/v1/runtime/files/:transferId",
      "PUT /api/v1/runtime/files/:transferId",
      "POST /api/v1/runtime/artifacts/:transferId/claim",
      "POST /api/v1/runtime/artifacts/:transferId/complete",
      "POST /api/v1/runtime/artifacts/:transferId/upload",
    ];
    const scope =
      /^(?:\/api\/v1\/(?:work-sessions|work-admissions|work-artifacts|work-zone-policy|work-zone\/controls|runtime\/(?:files|artifacts))|\/agent-channel\/v1\/work-sessions)(?:\/|$)/u;
    const actual = [...routes.keys()].filter((key) => scope.test(key.slice(key.indexOf(" ") + 1)));
    expect(actual.sort()).toEqual([...users, ...cells, ...devices].sort());
    for (const route of users) expect(routes.get(route), route).toBe<AuthzMode>("user");
    for (const route of cells) expect(routes.get(route), route).toBe<AuthzMode>("cell");
    for (const route of devices) expect(routes.get(route), route).toBe<AuthzMode>("device");
    expect(strict).toBe(true);
    expect(undecided).toEqual([]);
  });

  it("the public routes equal the allowlist exactly", () => {
    const pub = [...stack.built.authz.routes]
      .filter(([key, mode]) => mode === "public" && !isDocs(key))
      .map(([key]) => key)
      .sort();
    expect(pub).toEqual(PUBLIC_ROUTES);
  });

  it("keeps challenge issuance public and token exchange under a device decision", () => {
    const modes = stack.built.authz.routes;
    expect(modes.get("POST /api/v1/devices/challenge")).toBe("public");
    expect(modes.get("POST /api/v1/devices/token")).toBe("device");
    expect(modes.get("POST /api/v1/devices/rotate/challenge")).toBe("device");
    expect(modes.get("POST /api/v1/devices/rotate")).toBe("device");
  });

  it("keeps native notification management with the member and permits only public retirement", () => {
    const modes = stack.built.authz.routes;
    expect(modes.get("POST /api/v1/native-notices/retire")).toBe("public");
    expect(modes.get("GET /api/v1/me/native-notices")).toBe("user");
    for (const action of ["register", "status", "rotate", "revoke"]) {
      expect(modes.get(`POST /api/v1/me/native-notices/${action}`)).toBe("user");
    }
  });

  it("authorizes the growth controls, history, generated files, examples and comparisons as people", () => {
    const modes = stack.built.authz.routes;
    const path = "/api/v1/me/agents/:agentId/memory-review";
    for (const route of [
      `GET ${path}`,
      `PATCH ${path}`,
      `DELETE ${path}`,
      `GET ${path}/runs`,
      `GET ${path}/runs/:runId`,
      "GET /api/v1/memory/scopes/:scopeId/index",
      "POST /api/v1/memory/files/:fileId/organize",
      "GET /api/v1/skills/:id/examples",
      "PUT /api/v1/skills/:id/examples",
      "GET /api/v1/skills/:id/improvements",
      "GET /api/v1/skills/:id/improvements/:suggestionId",
      "POST /api/v1/skills/:id/improvements/:suggestionId/decision",
    ])
      expect(modes.get(route), route).toBe<AuthzMode>("user");
    for (const action of ["list", "read", "write", "propose"])
      expect(modes.get(`POST /agent-channel/v1/memory/${action}`)).toBe<AuthzMode>("cell");
    expect([...modes.keys()].some((key) => key.includes("memory-review/test"))).toBe(false);
  });

  it("the three WebSocket routes declare their principal kind", () => {
    const modes = stack.built.authz.routes;
    expect(modes.get("GET /ws")).toBe<AuthzMode>("user");
    expect(modes.get("GET /runtime/ws")).toBe<AuthzMode>("device");
    expect(modes.get("GET /agent-channel/v1/ws")).toBe<AuthzMode>("cell");
  });

  it("keeps signed and legacy pairing decisions behind user authorization", () => {
    const modes = stack.built.authz.routes;
    for (const suffix of ["", "/token", "/complete", "/recover/challenge", "/recover"]) {
      expect(modes.get(`POST /api/v1/devices/pairings${suffix}`)).toBe<AuthzMode>("public");
    }
    for (const path of ["lookup", "approve", "own", "deny"]) {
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

it("registers one public metadata path on explicit enablement, authenticates client management and requires resolver decisions for MCP", async () => {
  const metadata = "GET /.well-known/oauth-protected-resource/api/v1/ocw-mcp";
  const resource = "POST /api/v1/ocw-mcp";
  const before = stack.built.authz.routes;
  expect(before.has(metadata) || before.has(resource)).toBe(false);
  for (const path of [
    "GET /api/v1/settings/external-mcp",
    "PUT /api/v1/settings/external-mcp",
    "GET /api/v1/me/external-mcp",
  ])
    expect(before.get(path)).toBe("user");
  const privateSettings = syntheticMcpEnv();
  const settings = loadEnv({
    NODE_ENV: "test",
    DATABASE_URL: stack.db.appUrl,
    AUTH_DATABASE_URL: stack.db.authUrl,
    REDIS_URL: stack.redis.getConnectionUrl(),
    OCW_SETUP_TOKEN: TEST_SETUP_TOKEN,
    BETTER_AUTH_SECRET: stack.env.BETTER_AUTH_SECRET,
    OCW_ENCRYPTION_KEY: stack.env.OCW_ENCRYPTION_KEY,
    ...privateSettings,
  });
  const enabled = await buildApp(settings, {
    logger: false,
    secretStore: createEnvFileSecretStore(privateSettings),
  });
  try {
    enabled.app.get("/api/v1/zz-mcp-undecided", { config: { authz: "mcp" } }, async () => ({ ok: true }));
    await enabled.app.ready();
    const routes = enabled.authz.routes;
    expect(
      [...routes]
        .filter(([key, mode]) => mode === "public" && !isDocs(key))
        .map(([k]) => k)
        .sort(),
    ).toEqual([...PUBLIC_ROUTES, metadata].sort());
    expect(routes.get(resource)).toBe<AuthzMode>("mcp");
    for (const path of [
      "GET /api/v1/me/external-mcp/callback",
      "POST /api/v1/me/external-mcp/link",
      "POST /api/v1/me/external-mcp/consent",
      "DELETE /api/v1/me/external-mcp/grants/:id",
      "DELETE /api/v1/me/external-mcp/pending/:id",
    ])
      expect(routes.get(path)).toBe("user");
    expect((await enabled.app.inject({ method: "GET", url: "/api/v1/zz-mcp-undecided" })).statusCode).toBe(
      500,
    );
    expect(enabled.authz.undecided).toEqual([]);
  } finally {
    await enabled.close();
  }
});

it.each([false, true])(
  "registers only the configured isolated Mini app routes (public links %s)",
  async (links) => {
    const viewer = "GET /api/v1/mini-apps/viewer/abi-1";
    const extra = ["GET /p", "POST /p/action"];
    for (const route of [viewer, ...extra]) expect(stack.built.authz.routes.has(route)).toBe(false);
    const settings = loadEnv({
      NODE_ENV: "test",
      DATABASE_URL: stack.db.appUrl,
      AUTH_DATABASE_URL: stack.db.authUrl,
      REDIS_URL: stack.redis.getConnectionUrl(),
      OCW_SETUP_TOKEN: TEST_SETUP_TOKEN,
      BETTER_AUTH_SECRET: stack.env.BETTER_AUTH_SECRET,
      OCW_ENCRYPTION_KEY: stack.env.OCW_ENCRYPTION_KEY,
      OCW_APP_VIEWER_ORIGIN: "https://viewer.test",
      ...(links ? { OCW_APP_PUBLIC_ENABLED: "on", OCW_APP_PUBLIC_ORIGIN: "https://public.test" } : {}),
    });
    const isolated = await buildApp(settings, { logger: false });
    try {
      await isolated.app.ready();
      const registered = [...isolated.authz.routes]
        .filter(([key, mode]) => mode === "public" && !isDocs(key))
        .map(([key]) => key)
        .sort();
      expect(registered).toEqual([...PUBLIC_ROUTES, viewer, ...(links ? extra : [])].sort());
      // A registered static renderer or public shell must never run on the member host.
      for (const url of ["/api/v1/mini-apps/viewer/abi-1", "/p"]) {
        const response = await isolated.app.inject({ method: "GET", url });
        expect(response.statusCode).toBe(404);
        expect(response.body).not.toContain("<html");
      }
      expect(isolated.authz.undecided).toEqual([]);
    } finally {
      await isolated.close();
    }
  },
);
