import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { cellTopic, type DirectText } from "@ocw/contracts";
import { startFixtureTemplateDatabase } from "@ocw/db/testing";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";
import { WebSocket } from "ws";
import { canUseFixtureTemplate, startTestStack, TestClient, type TestStackOptions } from "../../testing";
import { setupAdmin } from "../../testing-dictation";
import { addMember } from "../../testing-hr";

interface MessagingTemplateMeta {
  authSecret: string;
  encryptionKey: string;
  org: string;
  adminUserId: string;
  memberUserId: string;
  adminCookies: [string, string][];
  memberCookies: [string, string][];
}

async function startMessaging(options: TestStackOptions) {
  const canUseTemplate = canUseFixtureTemplate(options);
  const templated = canUseTemplate
    ? await startFixtureTemplateDatabase<MessagingTemplateMeta>("messaging", async (tplDb) => {
        const seedStack = await startTestStack({
          db: tplDb,
          env: { OCW_MODEL_PROVIDER: "mock", LOG_LEVEL: "silent" },
        });
        try {
          const admin = await setupAdmin(seedStack, {
            name: "Test Manager",
            email: "manager@example.test",
            orgName: "Fixture",
          });
          const member = await addMember(seedStack, admin.client, "Test Reader");
          return {
            authSecret: seedStack.env.BETTER_AUTH_SECRET,
            encryptionKey: seedStack.env.OCW_ENCRYPTION_KEY,
            org: admin.organizationId,
            adminUserId: admin.userId,
            memberUserId: member.userId,
            adminCookies: [...admin.client.cookies.entries()],
            memberCookies: [...member.client.cookies.entries()],
          };
        } finally {
          await seedStack.stop();
        }
      })
    : undefined;

  if (templated) {
    const { db, meta } = templated;
    let stack: Awaited<ReturnType<typeof startTestStack>>;
    try {
      stack = await startTestStack({
        ...options,
        db,
        env: {
          BETTER_AUTH_SECRET: meta.authSecret,
          OCW_ENCRYPTION_KEY: meta.encryptionKey,
          OCW_MODEL_PROVIDER: "mock",
          OCW_MESSAGING_TARIFFS: JSON.stringify([testTariff]),
          ...options.env,
        },
      });
    } catch (error) {
      await db.stop().catch(() => {});
      throw error;
    }
    const su = new pg.Client({ connectionString: stack.db.superuserUrl });
    try {
      await su.connect();
      const admin = {
        client: new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL, meta.adminCookies),
        organizationId: meta.org,
        userId: meta.adminUserId,
      };
      const member = {
        client: new TestClient(stack.baseUrl, stack.env.OCW_PUBLIC_WEB_URL, meta.memberCookies),
        userId: meta.memberUserId,
      };
      const org = meta.org;
      const grant = async (userId: string, permissions: string[], effect = "allow") => {
        await su.query(
          `insert into app.permission_rules (organization_id, subject_kind, subject_id, permission, effect)
        select $1, 'user', $2, p, $4 from unnest($3::text[]) p`,
          [org, userId, permissions.map((p) => `messaging.${p}`), effect],
        );
      };
      return { stack, su, admin, member, org, grant, core: stack.built.core };
    } catch (error) {
      await su.end().catch(() => {});
      await stack.stop();
      throw error;
    }
  }

  const stack = await startTestStack({
    ...options,
    env: { OCW_MODEL_PROVIDER: "mock", OCW_MESSAGING_TARIFFS: JSON.stringify([testTariff]), ...options.env },
  });
  const su = new pg.Client({ connectionString: stack.db.superuserUrl });
  try {
    await su.connect();
    const admin = await setupAdmin(stack, {
      name: "Test Manager",
      email: "manager@example.test",
      orgName: "Fixture",
    });
    const member = await addMember(stack, admin.client, "Test Reader");
    const org = admin.organizationId;
    const grant = async (userId: string, permissions: string[], effect = "allow") => {
      await su.query(
        `insert into app.permission_rules (organization_id, subject_kind, subject_id, permission, effect)
        select $1, 'user', $2, p, $4 from unnest($3::text[]) p`,
        [org, userId, permissions.map((p) => `messaging.${p}`), effect],
      );
    };
    return { stack, su, admin, member, org, grant, core: stack.built.core };
  } catch (error) {
    await su.end();
    await stack.stop();
    throw error;
  }
}

export function messagingTest(options: TestStackOptions = {}) {
  let state: Awaited<ReturnType<typeof startMessaging>>;
  beforeAll(async () => {
    state = await startMessaging(options);
  });
  afterAll(async () => {
    await state?.su.end();
    await state?.stack.stop();
  });
  return () => state;
}

export type MessagingFixture = Awaited<ReturnType<typeof startMessaging>>;
export async function seedLink(
  s: MessagingFixture,
  provider: "whatsapp" | "telegram" = "whatsapp",
  mode: "public" | "shared" = "shared",
) {
  const result = await s.su.query(
    `insert into app.messaging_links(organization_id,created_by,provider,mode,label,retention_days,retention_by,retention_revision,retention_at,risk_by,risk_at,epoch,writer,lease_until,status,enabled,claimed,fingerprint,drained,verified_at)
 values ($1,$2,$3,$4,'Test',7,$2,1,now(),$2,now(),1,uuidv7(),now()+interval '10 minutes','connected',true,true,uuidv7()::text,true,now()) returning id,writer`,
    [s.org, s.admin.userId, provider, mode],
  );
  const row = result.rows[0] as { id: string; writer: string };
  await s.su.query(
    `insert into app.messaging_acl(organization_id,link_id,user_id,operator,dispatcher,inbox) values ($1,$2,$3,true,true,true),($1,$2,$4,false,false,true)`,
    [s.org, row.id, s.admin.userId, s.member.userId],
  );
  return { organizationId: s.org, linkId: row.id, epoch: 1, writer: row.writer };
}

export function incoming(text: string, at = Date.now(), more: Partial<DirectText> = {}): DirectText {
  return { id: randomUUID(), peer: "111111@s.whatsapp.net", source: "live", text, at, ...more };
}
export const publicScope = {
  name: "Service",
  purpose: "Ticket information",
  instructions: "Only discuss tickets. Tickets are available.",
  languages: ["en", "es"],
  topics: ["ticket", "tickets"],
  model: { provider: "mock", backend: "mock", modelId: "mock-1" },
  zone: "UTC",
  windows: Array.from({ length: 7 }, (_, day) => ({ day, start: "00:00", end: "24:00" })),
  contactLimit: 2,
  accountLimit: 4,
  contactMicroEur: 1000,
  accountMicroEur: 2000,
};
export async function seedBot(s: MessagingFixture, ownerId: string | null = null) {
  const id = randomUUID();
  await s.su.query(
    "insert into app.agents(id,organization_id,name,username,instructions,model_provider,model_id,status,scope,owner_user_id) values($1,$2,'Service',$3,'PRIVATE_CANARY','mock','mock-1','ready',$4,$5)",
    [id, s.org, `fixture-${id.slice(0, 6)}`, ownerId ? "personal" : "team", ownerId],
  );
  return id;
}

export const testTariff = {
  revision: 1,
  model: publicScope.model,
  providerRevision: "fixture-1",
  from: "2020-01-01T00:00:00Z",
  until: "2099-01-01T00:00:00Z",
  maxInput: 8192,
  maxOutput: 512,
  maxReasoning: 0,
  overhead: 2,
  inputPerMillion: 5000,
  outputPerMillion: 15000,
  reasoningPerMillion: 0,
  conversionNumerator: 3,
  conversionDenominator: 2,
  selfHosted: false,
};
export async function publish(
  s: MessagingFixture,
  linkId: string,
  scope = publicScope,
  agentId?: string,
  expectedRevision = 1,
) {
  const id = agentId ?? (await seedBot(s));
  const result = await s.admin.client.request("POST", `/api/v1/messaging/accounts/${linkId}/profiles`, {
    agentId: id,
    expectedRevision,
    scope,
  });
  if (result.status !== 201) throw new Error(`Cannot publish fixture (${result.status})`);
  return result.body as { id: string; agentId: string };
}

export const inboxPath = "/api/v1/messaging/threads";
export async function threadState(s: MessagingFixture, linkId: string) {
  const data = await s.su.query(
    "select id,revision,assignee,person,waiting,fresh,profile_id from app.messaging_threads where link_id=$1 order by id",
    [linkId],
  );
  const row = data.rows[0] as
    | {
        id: string;
        revision: number;
        assignee: string | null;
        person: boolean;
        waiting: boolean;
        fresh: boolean;
        profile_id: string | null;
      }
    | undefined;
  if (!row) throw new Error("Missing fixture thread");
  return row;
}
export function command(expectedRevision: number, action = "claim", extra: Record<string, string> = {}) {
  return { expectedRevision, commandId: randomUUID(), action, ...extra };
}

export async function automated(
  s: MessagingFixture,
  scope = publicScope,
  provider: "whatsapp" | "telegram" = "whatsapp",
) {
  const lease = await seedLink(s, provider, "public");
  const profile = await publish(s, lease.linkId, scope);
  const path = `/api/v1/messaging/accounts/${lease.linkId}`;
  const enabled = await s.admin.client.request("PATCH", path + "/automatic", {
    expectedRevision: 2,
    automatic: true,
  });
  if (enabled.status !== 200) throw new Error(`Automation fixture unavailable (${enabled.status})`);
  return { lease, profile };
}
export async function reservation(s: MessagingFixture, linkId: string) {
  const { rows } = await s.su.query(
    "select id,event_id,thread_id,agent_id,state,maximum,stopped_at from app.messaging_generations where link_id=$1 order by id",
    [linkId],
  );
  const row = rows[0] as
    | {
        id: string;
        event_id: string;
        agent_id: string;
        thread_id: string;
        state: string;
        maximum: string;
        stopped_at: string | null;
      }
    | undefined;
  if (!row) throw new Error("No reservation");
  return row;
}

export const testCellToken = "synthetic-cell-fixture-for-external-tests-only";
export function cellRequest(s: MessagingFixture, path: string, body: unknown) {
  return s.admin.client.request("POST", "/agent-channel/v1" + path, body, {
    noCookies: true,
    headers: { authorization: "Bearer " + testCellToken },
  });
}
export async function openCell(s: MessagingFixture) {
  const connectionId = randomUUID();
  const socket = new WebSocket(s.stack.baseUrl.replace(/^http/u, "ws") + "/agent-channel/v1/ws", {
    headers: { authorization: "Bearer " + testCellToken },
  });
  await once(socket, "open");
  const subscribed = once(socket, "message");
  socket.send(JSON.stringify({ op: "sub", topic: cellTopic(s.org), external: { version: 1, connectionId } }));
  const [frame] = await subscribed;
  if (JSON.parse(String(frame)).op !== "subscribed") {
    socket.close();
    throw new Error("External cell did not subscribe");
  }
  return {
    connectionId,
    close: async () => {
      const closed = once(socket, "close");
      socket.close();
      await closed;
    },
  };
}
export async function claimRequest(s: MessagingFixture, linkId: string, connectionId: string) {
  const g = await reservation(s, linkId);
  return { eventId: g.event_id, agentId: g.agent_id, generationId: g.id, version: 1, connectionId };
}

export function boundedModel() {
  const calls: string[] = [];
  let response = "Tickets are available.";
  let lose = false;
  let beforeResponse: () => Promise<void> = async () => {};
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += String(chunk);
    // This server receives generated test strings only. Assertions never dump a request.
    calls.push(raw);
    await beforeResponse();
    if (lose) {
      res.destroy();
      return;
    }
    const model = JSON.parse(raw).model;
    res.setHeader("content-type", "application/json");
    res.setHeader("x-ocw-model-revision", "fixture-1");
    res.end(
      JSON.stringify({
        id: "fixture",
        created: 1700000000,
        object: "chat.completion",
        model,
        choices: [{ index: 0, message: { role: "assistant", content: response }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 50,
          completion_tokens: 20,
          total_tokens: 70,
          completion_tokens_details: { reasoning_tokens: 0 },
        },
      }),
    );
  });
  const env: Record<string, string> = {
    OCW_CELL_TOKEN: testCellToken,
    OCW_EGRESS_TEST_HOSTS: "fake-external=127.0.0.1",
  };
  beforeAll(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No fixture server");
    env.OCW_AI_MOCK_BASE_URL = `http://fake-external:${address.port}/v1`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const get = messagingTest({ env });
  return {
    calls,
    get,
    env,
    setText: (text: string) => {
      response = text;
    },
    drop: () => {
      lose = true;
    },
    pause: (fn: () => Promise<void>) => {
      beforeResponse = fn;
    },
  };
}
export async function withOperation(
  s: MessagingFixture,
  linkId: string,
  run: (generate: (patch?: Record<string, unknown>) => ReturnType<typeof cellRequest>) => Promise<void>,
) {
  const cell = await openCell(s);
  try {
    const claim = await cellRequest(s, "/external/claim", await claimRequest(s, linkId, cell.connectionId));
    if (claim.body?.state !== "claimed") throw new Error(`Operation refused (${claim.status})`);
    const body = { version: 1, connectionId: cell.connectionId, operationId: claim.body.operationId };
    await run((patch = {}) => cellRequest(s, "/external/generate", { ...body, ...patch }));
  } finally {
    await cell.close();
  }
}

export async function queueHuman(
  s: MessagingFixture,
  lease: Awaited<ReturnType<typeof seedLink>>,
  item = incoming("Ticket"),
) {
  const { acceptDirectBatch } = await import("./ingress");
  await s.grant(s.member.userId, ["read", "reply"]);
  await acceptDirectBatch(s.core, lease, [item]);
  const t = await threadState(s, lease.linkId);
  const url = inboxPath + "/" + t.id;
  const claim = await s.member.client.request("POST", url + "/transfer", command(t.revision));
  if (claim.status !== 200) throw new Error("No assignment");
  const reply = await s.member.client.request("POST", url + "/replies", {
    commandId: randomUUID(),
    text: "Fixture reply",
    expectedRevision: t.revision + 1,
  });
  if (reply.status !== 200) throw new Error("No staged reply");
  return { organizationId: s.org, outboxId: String(reply.body?.id) };
}
