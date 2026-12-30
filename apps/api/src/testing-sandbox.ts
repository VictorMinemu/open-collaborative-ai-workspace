import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { startFixtureTemplateDatabase } from "@ocw/db/testing";
import pg from "pg";
import { expect } from "vitest";
import {
  createFakeSandboxd,
  type FakeSandboxd,
  type FakeSandboxdStats,
} from "../../../infra/fake-model/fake-sandboxd.mjs";
import type { BrowserBudgets, SandboxBudgets } from "./modules/agent-channel";
import type { PickJudge, StartJudge } from "./modules/ai-chat";
import { type PassResult, pushPolicy } from "./modules/sandbox";
import {
  canUseFixtureTemplate,
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "./testing";

/**
 * Shared fixture of the bot sandbox integration tests (07.8-05; later 10, 11, 14, 18): the full API on real PostgreSQL
 * and Redis, the in-memory sandboxd (`infra/fake-model/fake-sandboxd.mjs`) in-process on loopback as
 * `OCW_SANDBOX_URL`, and two organizations. Organization A: Víctor (admin), Sam Lee and Alex Kim (standard), the team
 * bot Scout (sandbox switch on) and Sam's DM with it. Organization B: Eve (admin). Turns are real deliveries: a person
 * writes, the mention handler runs `turnPolicy`, and the test reads the `agent.mention.v1` event.
 *
 * Everything started here is stopped in `stop()` whatever fails (P-17 testcontainers hygiene, WINDOWS #213/#225): the
 * database clients, the stack (app, Redis, PostgreSQL) and the fake server.
 */

export const SANDBOX_CELL_TOKEN = "ocw-test-cell-token-sandbox-0123456789abcdef";
export const FAKE_SANDBOXD_TOKEN = "ocw-test-sandboxd-token-0123456789abcdef";

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
export type Json = Record<string, any>;
export type Res = { status: number; body: Json | null };

export interface FakeSandboxdServer {
  /** `http://127.0.0.1:<port>`: what the API is configured with. */
  url: string;
  token: string;
  fake: FakeSandboxd;
  /** Call counts per op (and per organization), never bodies. */
  stats(): FakeSandboxdStats;
  stop(): Promise<void>;
}

/** The in-memory sandboxd on a random loopback port. */
export async function startFakeSandboxd(token = FAKE_SANDBOXD_TOKEN): Promise<FakeSandboxdServer> {
  const fake = createFakeSandboxd({ token, namespace: `ocw-test-${randomUUID().slice(0, 8)}` });
  const server: Server = createServer((req, res) => {
    void fake.handle(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    token,
    fake,
    stats: () => fake.stats(),
    async stop() {
      // Release any long poll first, then every connection.
      fake.reset();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** What `turnOf`'s message carries besides its default body (07.15-03). */
export interface TurnOpts {
  body?: string;
  attachmentIds?: string[];
}

export interface SandboxStack {
  stack: TestStack;
  sandboxd: FakeSandboxdServer;
  su: pg.Client;
  orgA: string;
  orgB: string;
  victor: TestClient;
  sam: TestClient;
  alex: TestClient;
  eve: TestClient;
  victorId: string;
  samId: string;
  alexId: string;
  eveId: string;
  /** The team bot Scout (organization A), sandbox switch on. */
  scoutId: string;
  /** Sam's one-person DM with Scout. */
  samDm: string;
  logs: string[];
  /** POST to the Agent Channel with a cell token (organization A's by default). */
  cell(path: string, body: unknown, token?: string, headers?: Record<string, string>): Promise<Res>;
  /**
   * `who` writes in `conversationId` (`opts.body`, else a fresh sentence; `opts.attachmentIds` sent with the message);
   * returns `agentId`'s delivered `agent.mention.v1` payload (its turn).
   */
  turnOf(who: TestClient, conversationId: string, agentId?: string, opts?: TurnOpts): Promise<Json>;
  /** Organization A's sandbox policy row (the switch, the cap, the kill state), written directly. */
  setPolicy(p: { enabled?: boolean; maxSandboxes?: number; killed?: boolean }): Promise<void>;
  /** A bot's own sandbox switch (`capabilities.sandbox`), written directly (the PATCH route is 07.8-15's). */
  setBotSandbox(agentId: string, on: boolean): Promise<void>;
  /** A new team bot in organization A, its sandbox switch on, and Sam's DM with it. */
  newBot(name: string): Promise<{ id: string; dm: string }>;
  stop(): Promise<void>;
}

export async function ok(res: Promise<Res> | Res, status = 200): Promise<Json> {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

export const codeOf = (r: Res): unknown => (r.body?.error as Json | undefined)?.code;

/**
 * One pass of the app's own sandbox events consumer (07.17.1.1.2-11), with every handler the app registered (the
 * browser's, the long tasks' `process`): the app starts no consumer loop under NODE_ENV=test, so suites pump it.
 */
export async function pumpSandboxEvents(s: SandboxStack): Promise<PassResult> {
  const events = s.stack.built.sandbox.events;
  if (!events) throw new Error("the sandbox events consumer is not configured");
  return events.runOnce({ waitMs: 0 });
}

interface SandboxTemplateMeta {
  authSecret: string;
  encryptionKey: string;
  orgA: string;
  orgB: string;
  victorId: string;
  samId: string;
  alexId: string;
  eveId: string;
  scoutId: string;
  samDm: string;
  cookies: Record<"victor" | "sam" | "alex" | "eve", [string, string][]>;
}

function buildSandboxHandle(
  stack: TestStack,
  sandboxd: FakeSandboxdServer,
  su: pg.Client,
  logs: string[],
  ids: {
    orgA: string;
    orgB: string;
    victor: TestClient;
    sam: TestClient;
    alex: TestClient;
    eve: TestClient;
    victorId: string;
    samId: string;
    alexId: string;
    eveId: string;
    scoutId: string;
    samDm: string;
  },
): SandboxStack {
  const { orgA, victor, sam, victorId, scoutId, samDm } = ids;
  const setBotSandbox = async (agentId: string, on: boolean) => {
    await su.query(
      "update app.agents set capabilities = capabilities || jsonb_build_object('sandbox', $2::boolean) where id = $1",
      [agentId, on],
    );
  };
  const newBot = async (name: string) => {
    const username = name.toLowerCase().replace(/[^a-z0-9]/gu, "");
    const id = (
      await ok(
        victor.request("POST", "/api/v1/agents", {
          name,
          username,
          instructions: `You are ${name}.`,
          modelProvider: "mock",
          modelId: "mock-1",
        }) as Promise<Res>,
      )
    ).id as string;
    await setBotSandbox(id, true);
    const dm = (
      await ok(sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id }] }) as Promise<Res>)
    ).id as string;
    return { id, dm };
  };
  const cell = async (
    path: string,
    body: unknown,
    token = SANDBOX_CELL_TOKEN,
    headers: Record<string, string> = {},
  ): Promise<Res> => {
    const res = await fetch(`${stack.baseUrl}/agent-channel/v1${path}`, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as Json) : null };
  };
  const turnOf = async (
    who: TestClient,
    conversationId: string,
    agentId = scoutId,
    opts: TurnOpts = {},
  ): Promise<Json> => {
    await finishFixtureTurns(stack, su, conversationId, agentId);
    const msg = await ok(
      who.request("POST", `/api/v1/conversations/${conversationId}/messages`, {
        body: opts.body ?? `please run it ${randomUUID().slice(0, 6)}`,
        ...(opts.attachmentIds ? { attachmentIds: opts.attachmentIds } : {}),
      }) as Promise<Res>,
    );
    const rows = (
      await su.query(
        "select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1' and payload->'message'->>'id' = $2 and payload->'agent'->>'id' = $3",
        [`cell:${orgA}`, msg.id, agentId],
      )
    ).rows;
    expect(rows).toHaveLength(1);
    return rows[0].payload as Json;
  };
  const setPolicy = async (p: { enabled?: boolean; maxSandboxes?: number; killed?: boolean }) => {
    await su.query(
      `insert into app.sandbox_policies (organization_id) values ($1) on conflict (organization_id) do nothing`,
      [orgA],
    );
    if (p.enabled !== undefined) {
      await su.query("update app.sandbox_policies set enabled = $2 where organization_id = $1", [
        orgA,
        p.enabled,
      ]);
    }
    if (p.maxSandboxes !== undefined) {
      await su.query("update app.sandbox_policies set max_sandboxes = $2 where organization_id = $1", [
        orgA,
        p.maxSandboxes,
      ]);
    }
    if (p.killed !== undefined) {
      await su.query(
        "update app.sandbox_policies set killed_at = $2, killed_by = $3 where organization_id = $1",
        [orgA, p.killed ? new Date().toISOString() : null, p.killed ? victorId : null],
      );
    }
  };
  return {
    stack,
    sandboxd,
    su,
    orgA: ids.orgA,
    orgB: ids.orgB,
    victor: ids.victor,
    sam: ids.sam,
    alex: ids.alex,
    eve: ids.eve,
    victorId: ids.victorId,
    samId: ids.samId,
    alexId: ids.alexId,
    eveId: ids.eveId,
    scoutId,
    samDm,
    logs,
    cell,
    turnOf,
    setPolicy,
    setBotSandbox,
    newBot,
    async stop() {
      await su.end().catch(() => {});
      try {
        await stack.stop();
      } finally {
        await sandboxd.stop();
      }
    },
  };
}

export async function startSandboxStack(
  opts: {
    env?: Record<string, string>;
    logLevel?: string;
    browserBudgetsMs?: BrowserBudgets;
    sandboxBudgetsMs?: SandboxBudgets;
    startJudge?: StartJudge;
    sendPick?: PickJudge;
  } = {},
): Promise<SandboxStack> {
  const sandboxd = await startFakeSandboxd();
  const logs: string[] = [];
  const canUseTemplate = canUseFixtureTemplate({ env: opts.env });
  const templated = canUseTemplate
    ? await startFixtureTemplateDatabase<SandboxTemplateMeta>("sandbox", async (tplDb) => {
        const seedStack = await startTestStack({
          db: tplDb,
          env: {
            OCW_MODEL_PROVIDER: "mock",
            OCW_CELL_TOKEN: SANDBOX_CELL_TOKEN,
            LOG_LEVEL: "silent",
          },
        });
        const su = new pg.Client({ connectionString: seedStack.db.superuserUrl });
        await su.connect();
        try {
          const seeded = await seedSandboxData(seedStack, su);
          return {
            authSecret: seedStack.env.BETTER_AUTH_SECRET,
            encryptionKey: seedStack.env.OCW_ENCRYPTION_KEY,
            orgA: seeded.orgA,
            orgB: seeded.orgB,
            victorId: seeded.victorId,
            samId: seeded.samId,
            alexId: seeded.alexId,
            eveId: seeded.eveId,
            scoutId: seeded.scoutId,
            samDm: seeded.samDm,
            cookies: {
              victor: [...seeded.victor.cookies.entries()],
              sam: [...seeded.sam.cookies.entries()],
              alex: [...seeded.alex.cookies.entries()],
              eve: [...seeded.eve.cookies.entries()],
            },
          };
        } finally {
          await su.end();
          await seedStack.stop();
        }
      })
    : undefined;

  if (templated) {
    const { db, meta } = templated;
    let stack: TestStack;
    try {
      stack = await startTestStack({
        db,
        env: {
          BETTER_AUTH_SECRET: meta.authSecret,
          OCW_ENCRYPTION_KEY: meta.encryptionKey,
          OCW_MODEL_PROVIDER: "mock",
          OCW_CELL_TOKEN: SANDBOX_CELL_TOKEN,
          OCW_SANDBOX_URL: sandboxd.url,
          OCW_SANDBOX_TOKEN: sandboxd.token,
          LOG_LEVEL: opts.logLevel ?? "info",
          ...opts.env,
        },
        logStream: { write: (line: string) => void logs.push(line) },
        ...(opts.browserBudgetsMs ? { browserBudgetsMs: opts.browserBudgetsMs } : {}),
        ...(opts.sandboxBudgetsMs ? { sandboxBudgetsMs: opts.sandboxBudgetsMs } : {}),
        ...(opts.startJudge ? { startJudge: opts.startJudge } : {}),
        ...(opts.sendPick ? { sendPick: opts.sendPick } : {}),
      });
    } catch (err) {
      await db.stop().catch(() => {});
      await sandboxd.stop();
      throw err;
    }
    const su = new pg.Client({ connectionString: stack.db.superuserUrl });
    try {
      await su.connect();
      for (const orgId of [meta.orgA, meta.orgB]) {
        await pushPolicy(stack.built.core, stack.built.sandbox.client, orgId);
      }
      const client = (key: keyof SandboxTemplateMeta["cookies"]) =>
        new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL, meta.cookies[key]);
      return buildSandboxHandle(stack, sandboxd, su, logs, {
        orgA: meta.orgA,
        orgB: meta.orgB,
        victor: client("victor"),
        sam: client("sam"),
        alex: client("alex"),
        eve: client("eve"),
        victorId: meta.victorId,
        samId: meta.samId,
        alexId: meta.alexId,
        eveId: meta.eveId,
        scoutId: meta.scoutId,
        samDm: meta.samDm,
      });
    } catch (err) {
      await su.end().catch(() => {});
      try {
        await stack.stop();
      } finally {
        await sandboxd.stop();
      }
      throw err;
    }
  }

  let stack: TestStack;
  try {
    stack = await startTestStack({
      env: {
        OCW_MODEL_PROVIDER: "mock",
        OCW_CELL_TOKEN: SANDBOX_CELL_TOKEN,
        OCW_SANDBOX_URL: sandboxd.url,
        OCW_SANDBOX_TOKEN: sandboxd.token,
        LOG_LEVEL: opts.logLevel ?? "info",
        ...opts.env,
      },
      logStream: { write: (line: string) => void logs.push(line) },
      ...(opts.browserBudgetsMs ? { browserBudgetsMs: opts.browserBudgetsMs } : {}),
      ...(opts.sandboxBudgetsMs ? { sandboxBudgetsMs: opts.sandboxBudgetsMs } : {}),
      ...(opts.startJudge ? { startJudge: opts.startJudge } : {}),
      ...(opts.sendPick ? { sendPick: opts.sendPick } : {}),
    });
  } catch (err) {
    await sandboxd.stop();
    throw err;
  }
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  try {
    await su.connect();
    const seeded = await seedSandboxData(stack, su);
    for (const orgId of [seeded.orgA, seeded.orgB]) {
      await pushPolicy(stack.built.core, stack.built.sandbox.client, orgId);
    }
    return buildSandboxHandle(stack, sandboxd, su, logs, seeded);
  } catch (err) {
    await su.end().catch(() => {});
    try {
      await stack.stop();
    } finally {
      await sandboxd.stop();
    }
    throw err;
  }
}

async function seedSandboxData(stack: TestStack, su: pg.Client) {
  const victor = new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL);
  const setup = await ok(
    victor.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }) as Promise<Res>,
  );
  const orgA = setup.organization.id as string;
  const victorId = setup.user.id as string;
  const joinAs = async (email: string, name: string) => {
    const inv = await ok(
      victor.request("POST", "/api/v1/invitations", { email, role: "standard" }) as Promise<Res>,
    );
    const c = new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL);
    const acc = await ok(
      c.request("POST", `/api/v1/invitations/${inv.id}/accept`, {
        name,
        password: "another-long-password",
      }) as Promise<Res>,
    );
    return [c, acc.user.id as string] as const;
  };
  const [sam, samId] = await joinAs("sam@example.test", "Sam Lee");
  const [alex, alexId] = await joinAs("alex@example.test", "Alex Kim");
  const [eve, eveId] = await joinAs("eve@example.test", "Eve Black");

  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil', $2)", [
    orgB,
    `evil-${orgB}`,
  ]);
  await su.query("delete from auth.member where user_id = $1", [eveId]);
  await su.query("delete from app.org_members where user_id = $1", [eveId]);
  await su.query("insert into auth.member (organization_id, user_id, role) values ($1, $2, 'owner')", [
    orgB,
    eveId,
  ]);
  await su.query(
    "insert into app.org_members (organization_id, user_id, display_name, role) values ($1, $2, 'Eve', 'admin')",
    [orgB, eveId],
  );
  await su.query("update auth.session set active_organization_id = $1 where user_id = $2", [orgB, eveId]);
  expect((await ok(eve.request("GET", "/api/v1/me/permissions") as Promise<Res>)).role).toBe("admin");

  const scoutId = (
    await ok(
      victor.request("POST", "/api/v1/agents", {
        name: "Scout",
        username: "scout",
        instructions: "You are Scout.",
        modelProvider: "mock",
        modelId: "mock-1",
      }) as Promise<Res>,
    )
  ).id as string;
  await su.query(
    "update app.agents set capabilities = capabilities || jsonb_build_object('sandbox', true) where id = $1",
    [scoutId],
  );
  const samDm = (
    await ok(
      sam.request("POST", "/api/v1/dms", { participants: [{ kind: "agent", id: scoutId }] }) as Promise<Res>,
    )
  ).id as string;
  return { orgA, orgB, victor, sam, alex, eve, victorId, samId, alexId, eveId, scoutId, samDm };
}
