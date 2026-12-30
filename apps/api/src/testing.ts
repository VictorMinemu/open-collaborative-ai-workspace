import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";
import type { RuntimeCompatibilityManifest } from "@ocw/contracts";
import {
  CreatePromptRequest,
  PRIVATE_BOT_CHAT_KINDS,
  UpdatePromptRequest,
  WorkSessionDetail,
} from "@ocw/contracts";
import { startAllOrNone, startTestDatabase, type TestDatabase } from "@ocw/db/testing";
import type { StartedRedisContainer } from "@testcontainers/redis";
import type pg from "pg";
import { getContainerRuntimeClient } from "testcontainers";
import { type BuiltApp, buildApp } from "./app";
import { type Env, loadEnv } from "./config/env";
import { createEnvFileSecretStore } from "./lib/secret-store";
import type { BrowserBudgets, SandboxBudgets } from "./modules/agent-channel";
import type { PickJudge, StartJudge } from "./modules/ai-chat";
import type { ConnectWorker } from "./modules/messaging";
import type { CloneLookup } from "./modules/work-session";
import { leaseTestRedis, newTestRedis, type TestRedis } from "./testing-redis";

export const TEST_SETUP_TOKEN = "test-setup-token-0123456789";
export const WEB_ORIGIN = "http://localhost:3999";

/**
 * Whether a fixture stack with the given options can safely reuse a pre-seeded PostgreSQL template database
 * and its pre-signed `http://localhost:3999` / `http://localhost:4999` session cookies. Any override that
 * changes auth signing, cookie security (`https://` URLs or non-test `NODE_ENV`), trusted origins, encryption
 * keys, setup token or model provider must seed fresh instead.
 */
export function canUseFixtureTemplate(
  opts: { env?: Record<string, string>; useListenerOrigin?: boolean } = {},
): boolean {
  if (opts.useListenerOrigin) return false;
  const env = opts.env;
  if (!env) return true;
  if (
    env.BETTER_AUTH_SECRET ||
    env.OCW_ENCRYPTION_KEY ||
    env.OCW_PUBLIC_API_URL ||
    env.OCW_PUBLIC_WEB_URL ||
    env.OCW_TRUSTED_ORIGINS ||
    env.OCW_SETUP_TOKEN
  ) {
    return false;
  }
  if (env.NODE_ENV && env.NODE_ENV !== "test") return false;
  if (env.OCW_MODEL_PROVIDER && env.OCW_MODEL_PROVIDER !== "mock") return false;
  return true;
}

export interface TestStack {
  db: TestDatabase;
  redis: TestRedis;
  env: Env;
  built: BuiltApp;
  baseUrl: string;
  stop(): Promise<void>;
}

export interface TestStackOptions {
  /** Pre-created database (e.g. cloned from a pre-seeded fixture template); `stop()` stops it as usual. */
  db?: TestDatabase;
  /** A real local runtime needs the issuer to equal the loopback origin before the API is built. */
  useListenerOrigin?: true;
  messagingWorker?: ConnectWorker;
  /** Extra/overridden env vars (e.g. OCW_CELL_TOKEN, OCW_MODEL_PROVIDER). */
  env?: Record<string, string>;
  /** Capture API log lines (enables the logger at LOG_LEVEL, default silent). */
  logStream?: { write(msg: string): void };
  /** A lower Device Link frame limit for this stack (06.1-02 frame guard tests). */
  deviceFrameMaxBytes?: number;
  /** A compatibility manifest other than the bundled one, e.g. with a broken range (07.11 PD-12 start tests). */
  runtimeManifest?: RuntimeCompatibilityManifest;
  /** A shorter wait for a live view's holder whose connection dropped (ADR-0153). */
  liveGraceMs?: number;
  /** Shorter bot browser call deadlines for this stack (CI p64/p66 deadline tests). */
  browserBudgetsMs?: BrowserBudgets;
  /** Shorter bot sandbox call budgets for this stack (CI p142/p164/p178 cold-start tests). */
  sandboxBudgetsMs?: SandboxBudgets;
  /** Shorter bot file transfer deadlines for this stack (07.17.1.1 timeout tests). */
  botFileDeadlineMs?: (bytes: number) => number;
  /** A shorter idle cut for a bot file transfer stream (07.17.1.1 review WR-01 tests). */
  botFileTransferIdleMs?: number;
  /** A fixed resolver for clone checks (07.22-12, D-18): no test resolves a real name. */
  cloneLookup?: CloneLookup;
  /** A fake separate judge (ADR-0181, ADR-0202): each test sets its answer. */
  startJudge?: StartJudge;
  /** A fake second question about a send (ADR-0202). */
  sendPick?: PickJudge;
}

// Testcontainers 12.1 inspects host port bindings for 10 s *before* applying
// the readiness timeout. An engine stall there leaves no StartedTestContainer
// to stop. Retire only our own disposable attempt before trying one fresh one.
const ATTEMPT = "org.ocw.test-start";
const PORT_TIMEOUT = "Timed out after 10000ms while waiting for container ports to be bound to the host";

// The Redis ready log covers the container only. Check the published endpoint before
// handing it to the API's reconnecting client. Never repeat any application work.
// A loaded engine (parallel integration files) can publish the port a few seconds late.
async function publishedRedisPort(redis: StartedRedisContainer): Promise<boolean> {
  const deadline = Date.now() + PUBLISH_GRACE_MS;
  for (;;) {
    if (await connects(redis)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const PUBLISH_GRACE_MS = 10_000;

async function connects(redis: StartedRedisContainer): Promise<boolean> {
  const socket = createConnection({ host: redis.getHost(), port: redis.getPort(), timeout: 2_000 });
  try {
    return await new Promise<boolean>((resolve, reject) => {
      socket.once("connect", () => resolve(true));
      socket.once("timeout", () => resolve(false));
      socket.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED" || error.code === "ETIMEDOUT") resolve(false);
        else reject(error);
      });
    });
  } finally {
    socket.destroy();
  }
}

async function startWithPorts<T extends { stop(): Promise<unknown> }>(
  create: () => Promise<{ withLabels(labels: Record<string, string>): { start(): Promise<T> } }>,
  reachable?: (container: T) => Promise<boolean>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const nonce = randomUUID();
    const candidate = (await create()).withLabels({ [ATTEMPT]: nonce });
    let started: T;
    try {
      started = await candidate.start();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== PORT_TIMEOUT) throw error;
      const { container } = await getContainerRuntimeClient();
      const owned = await container.fetchByLabel(ATTEMPT, nonce, { status: ["running"] });
      if (!owned) throw error;
      const { Config, State } = await container.inspect(owned);
      if (
        !State.Running ||
        Config.Labels[ATTEMPT] !== nonce ||
        Config.Labels["org.testcontainers"] !== "true"
      )
        throw error;
      await container.stop(owned);
      await container.remove(owned, { removeVolumes: true });
      if (attempt !== 0) throw error;
      continue;
    }
    if (!reachable) return started;
    let ready = false;
    try {
      ready = await reachable(started);
    } finally {
      if (!ready) await started.stop();
    }
    if (ready) return started;
    if (attempt !== 0) throw new Error("The published Redis port is unreachable");
  }
}

/** The worker slot's shared Redis, emptied; a container of its own outside the integration run's global setup. */
async function startTestRedis(): Promise<TestRedis> {
  return (await leaseTestRedis()) ?? startWithPorts(newTestRedis, publishedRedisPort);
}

/** Real PostgreSQL 18 + Redis 8 (testcontainers) and the full API listening on a random port. */
export async function startTestStack(opts: TestStackOptions = {}): Promise<TestStack> {
  // Both containers or neither (WINDOWS #213): a failed start stops the one that came up.
  const [db, redis] = await startAllOrNone([
    opts.db ? Promise.resolve(opts.db) : startTestDatabase(startWithPorts),
    startTestRedis(),
  ]);
  const stopContainers = () => Promise.allSettled([db.stop(), redis.stop()]);
  try {
    return await buildStack(db, redis, opts, stopContainers);
  } catch (err) {
    await stopContainers();
    throw err;
  }
}

async function loopbackPort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a loopback port");
    return address.port;
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function buildStack(
  db: TestDatabase,
  redis: TestRedis,
  opts: TestStackOptions,
  stopContainers: () => Promise<unknown>,
): Promise<TestStack> {
  const listenPort = opts.useListenerOrigin ? await loopbackPort() : 0;
  const source = {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    DATABASE_URL: db.appUrl,
    AUTH_DATABASE_URL: db.authUrl,
    REDIS_URL: redis.getConnectionUrl(),
    BETTER_AUTH_SECRET: randomBytes(32).toString("hex"),
    OCW_SETUP_TOKEN: TEST_SETUP_TOKEN,
    OCW_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    OCW_PUBLIC_WEB_URL: WEB_ORIGIN,
    OCW_PUBLIC_API_URL: listenPort ? `http://127.0.0.1:${listenPort}` : "http://localhost:4999",
    ...opts.env,
  };
  const env = loadEnv(source);
  // SecretReferences (env provider) resolve against the same values, e.g. OCW_S3_SECRET_ACCESS_KEY.
  const secretStore = createEnvFileSecretStore({ ...process.env, ...source });
  const built = await buildApp(env, {
    ...(opts.logStream ? { logger: true, logStream: opts.logStream } : { logger: false }),
    secretStore,
    ...(opts.messagingWorker ? { messagingWorker: opts.messagingWorker } : {}),
    ...(opts.deviceFrameMaxBytes ? { deviceFrameMaxBytes: opts.deviceFrameMaxBytes } : {}),
    ...(opts.runtimeManifest ? { runtimeManifest: opts.runtimeManifest } : {}),
    ...(opts.liveGraceMs ? { liveGraceMs: opts.liveGraceMs } : {}),
    ...(opts.browserBudgetsMs ? { browserBudgetsMs: opts.browserBudgetsMs } : {}),
    ...(opts.sandboxBudgetsMs ? { sandboxBudgetsMs: opts.sandboxBudgetsMs } : {}),
    ...(opts.botFileDeadlineMs ? { botFileDeadlineMs: opts.botFileDeadlineMs } : {}),
    ...(opts.botFileTransferIdleMs ? { botFileTransferIdleMs: opts.botFileTransferIdleMs } : {}),
    ...(opts.cloneLookup ? { cloneLookup: opts.cloneLookup } : {}),
    ...(opts.startJudge ? { startJudge: opts.startJudge } : {}),
    ...(opts.sendPick ? { sendPick: opts.sendPick } : {}),
  });
  try {
    await built.app.listen({ host: "127.0.0.1", port: listenPort });
  } catch (err) {
    await built.close().catch(() => {});
    throw err;
  }
  const addr = built.app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    db,
    redis,
    env,
    built,
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      // The containers stop whatever the app's close does (WINDOWS #213); its failure is still reported.
      // Close idle/lingering test HTTP keep-alive or SSE sockets so Fastify's server.close() never stalls 72 s.
      built.app.server.closeAllConnections();
      try {
        await built.close();
      } finally {
        await stopContainers();
      }
    },
  };
}

/** Minimal cookie-jar fetch for tests. */
export class TestClient {
  cookies = new Map<string, string>();
  constructor(
    private readonly baseUrl: string,
    private readonly origin: string = WEB_ORIGIN,
    initialCookies?: readonly (readonly [string, string])[],
  ) {
    if (initialCookies) {
      for (const [k, v] of initialCookies) this.cookies.set(k, v);
    }
  }

  get cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  // Reusing a request object means retrying one intent. Store its original read as
  // well as its key, so retries and concurrent sends cannot pick up a newer row.
  private readonly prompts = new WeakMap<object, { scope: string; body: Promise<unknown> }>();

  async request(
    method: string,
    path: string,
    body?: unknown,
    opts: { headers?: Record<string, string>; noCookies?: boolean } = {},
  ) {
    const raw = () => this.rawRequest(method, path, body, opts);
    if (
      !this.cookies.size ||
      opts.noCookies ||
      Object.keys(opts.headers ?? {}).some((k) => /^(authorization|cookie|origin|content-type)$/i.test(k))
    )
      return raw();
    const route = /^\/api\/v1\/work-sessions\/([\da-f-]{36})\/prompts(?:\/([\da-f-]{36})(\/steer)?)?$/i.exec(
      path,
    );
    if (!route) return raw();
    const [, sessionId, promptId, steer] = route;
    const input = body && typeof body === "object" && !Array.isArray(body) ? body : undefined;
    if (
      input &&
      ["operationId", "expectedVersion", "expectedQueueRevision"].some((key) => Object.hasOwn(input, key))
    )
      return raw();
    const create = !promptId && method === "POST" && CreatePromptRequest.safeParse(body).success;
    const edit = promptId && !steer && method === "PATCH" && UpdatePromptRequest.safeParse(body).success;
    const action =
      promptId &&
      (steer ? method === "POST" : method === "DELETE") &&
      (body === undefined ||
        (input && Object.getPrototypeOf(input) === Object.prototype && !Object.keys(input).length));
    if (!create && !edit && !action) return raw();
    const scope = JSON.stringify([method, path, this.cookieHeader, body]);
    const existing = input && this.prompts.get(input);
    if (existing?.scope === scope) return this.rawRequest(method, path, await existing.body, opts);
    const prepare = async () => {
      const operationId = randomUUID();
      if (create) return { ...input, operationId };
      const detail = await this.rawRequest("GET", `/api/v1/work-sessions/${sessionId}`, undefined, opts);
      const parsed = WorkSessionDetail.safeParse(detail.body);
      if (!parsed.success || parsed.data.session.id !== sessionId?.toLowerCase()) return body;
      const prompt = parsed.data.prompts.find((p) => p.id === promptId?.toLowerCase());
      const expectedQueueRevision = parsed.data.session.queueRevision;
      if (!prompt?.version || !expectedQueueRevision) return body;
      return { ...input, operationId, expectedVersion: prompt.version, expectedQueueRevision };
    };
    const prepared = prepare();
    if (input) this.prompts.set(input, { scope, body: prepared });
    return this.rawRequest(method, path, await prepared, opts);
  }

  /**
   * Extra `opts.headers` are merged last (e.g. `authorization: Bearer <jwt>`); `noCookies` sends the request
   * without the cookie jar and leaves the jar untouched.
   */
  async rawRequest(
    method: string,
    path: string,
    body?: unknown,
    opts: { headers?: Record<string, string>; noCookies?: boolean } = {},
  ) {
    const headers: Record<string, string> = { origin: this.origin };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.cookies.size && !opts.noCookies) headers.cookie = this.cookieHeader;
    Object.assign(headers, opts.headers);
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!opts.noCookies) {
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";");
        const idx = pair!.indexOf("=");
        const k = pair!.slice(0, idx);
        const v = pair!.slice(idx + 1);
        if (v === "" || /max-age=0/i.test(c)) this.cookies.delete(k);
        else this.cookies.set(k, v);
      }
    }
    const text = await res.text();
    return {
      status: res.status,
      headers: res.headers,
      body: text ? (JSON.parse(text) as Record<string, unknown>) : null,
    };
  }

  /** A fresh 10-minute access JWT for the signed-in session (GET /api/auth/token with the cookie jar). */
  async token(): Promise<string> {
    const res = await this.request("GET", "/api/auth/token");
    const token = res.body?.token;
    if (res.status !== 200 || typeof token !== "string")
      throw new Error(`token request failed: ${res.status}`);
    return token;
  }
}

/** In legacy fixtures one prompt represents one finished example. Give the next one a real turn boundary. */
export async function finishFixtureTurns(
  stack: TestStack,
  su: pg.Client,
  conversationId: string,
  agentId?: string,
) {
  const turns = await su.query<{ event_id: string; agent_id: string }>(
    `select event_id,agent_id from app.agent_turns
     where conversation_id=$1 and conversation_kind=any($2::text[]) and ($3::uuid is null or agent_id=$3)
       and done_at is null and stopped_at is null and private_kind is null
     order by created_at`,
    [conversationId, [...PRIVATE_BOT_CHAT_KINDS], agentId ?? null],
  );
  for (const t of turns.rows) {
    const res = await fetch(`${stack.baseUrl}/agent-channel/v1/turns/${t.event_id}/done`, {
      method: "POST",
      headers: { authorization: `Bearer ${stack.env.OCW_CELL_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ agentId: t.agent_id, outcome: "replied" }),
    });
    if (!res.ok) throw new Error(`Could not close the previous fixture turn (${res.status})`);
    await res.text();
  }
}
