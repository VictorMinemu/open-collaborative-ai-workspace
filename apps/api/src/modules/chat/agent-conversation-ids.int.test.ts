import { randomUUID } from "node:crypto";
import type { Tx } from "@ocw/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { agentConversationIds, createConversationAccess } from "./index";

/**
 * 07.25 D-22 (Files › Uploads): `agentConversationIds` answers the viewer's conversations with one personal agent, the
 * DM and every agent chat they can read (archived included), with their titles. Another member's chats with any agent
 * never, a team bot nothing, another organization nothing. Real PostgreSQL + Redis.
 *
 * Cast: Víctor (admin), Sam (owner of Nova), Ana (another member, owner of her own personal agent), Mia (Globex).
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let ana: TestClient;
let orgId: string;
let globex: string;
let samId: string;
let anaId: string;
let miaId: string;
let novaId: string;
let novaDm: string;
let anaBotId: string;
let teamBotId: string;
let chatA: string;
let chatB: string;
let anaChat: string;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

async function joinAs(email: string, name: string) {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role: "developer" }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

const inTenant = <T>(organizationId: string, userId: string, fn: (tx: Tx) => Promise<T>) =>
  stack.built.core.db.withTenant({ organizationId, userId }, fn);

/** `agentConversationIds` as `viewerId` in their tenant, for `ownerUserId`'s chats with `agentId`. */
const idsAs = (viewerId: string, p: { agentId: string; ownerUserId: string }, organizationId = orgId) =>
  inTenant(organizationId, viewerId, (tx) =>
    agentConversationIds(tx, createConversationAccess(stack.built.core), p),
  );

const sorted = (rows: Array<{ conversationId: string; title: string }>) =>
  [...rows].sort((a, b) => a.conversationId.localeCompare(b.conversationId));

beforeAll(async () => {
  stack = await startTestStack({ env: { OCW_MODEL_PROVIDER: "mock" } });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Víctor Ruiz",
      email: "victor@example.test",
      password: "correct-horse-battery",
      orgName: "Autofy Labs",
    }),
  );
  orgId = setup.organization.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee");
  [ana, anaId] = await joinAs("ana@example.test", "Ana Gil");
  const nova = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  novaId = nova.agent.id;
  novaDm = nova.dmId;
  anaBotId = (await ok(ana.request("POST", "/api/v1/agents/personal", {}))).agent.id;
  teamBotId = (
    await ok(
      admin.request("POST", "/api/v1/agents", {
        name: "Helper",
        username: "helper",
        instructions: "You are Helper.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    )
  ).id;

  chatA = (await ok(sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "plan the launch" }))).chat
    .id;
  chatB = (await ok(sam.request("POST", `/api/v1/agents/${novaId}/chats`, { body: "old notes" }))).chat.id;
  await ok(sam.request("PATCH", `/api/v1/agent-chats/${chatB}`, { archived: true }));
  anaChat = (await ok(ana.request("POST", `/api/v1/agents/${anaBotId}/chats`, { body: "my own" }))).chat.id;

  // Mia: a member of Globex (joined org A, moved by the superuser, as in agent-chats.int.test.ts).
  [, miaId] = await joinAs("mia@example.test", "Mia Ito");
  globex = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Globex', $2)", [
    globex,
    `globex-${globex}`,
  ]);
  await su.query("update auth.member set organization_id = $1 where user_id = $2", [globex, miaId]);
  await su.query("update app.org_members set organization_id = $1 where user_id = $2", [globex, miaId]);
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("agentConversationIds (07.25 D-22)", () => {
  it("the DM and every agent chat the viewer can read, archived included, with their titles", async () => {
    const rows = await idsAs(samId, { agentId: novaId, ownerUserId: samId });
    expect(rows.map((r) => r.conversationId).sort()).toEqual([novaDm, chatA, chatB].sort());
    const { rows: titles } = await su.query(
      'select conversation_id as "conversationId", title from app.agent_chats where owner_user_id = $1 and agent_id = $2',
      [samId, novaId],
    );
    expect(sorted(rows)).toEqual(sorted(titles));
    for (const r of rows) expect(r.title.length).toBeGreaterThan(0);
  });

  it("another member's agent chats with the same agent never, and the other way round", async () => {
    // Ana asking for Sam's agent as herself: nothing. A forged call naming Sam as the owner from Ana's transaction:
    // nothing either (the owner backstop on agent_chats hides Sam's rows from Ana's transaction).
    expect(await idsAs(anaId, { agentId: novaId, ownerUserId: anaId })).toEqual([]);
    expect(await idsAs(anaId, { agentId: novaId, ownerUserId: samId })).toEqual([]);
    // Ana's own chats with her own bot come back, never Sam's; Sam gets nothing of Ana's bot, forged or not.
    const anaOwn = await idsAs(anaId, { agentId: anaBotId, ownerUserId: anaId });
    expect(anaOwn.map((r) => r.conversationId)).toContain(anaChat);
    expect(anaOwn.map((r) => r.conversationId)).not.toContain(chatA);
    expect(await idsAs(samId, { agentId: anaBotId, ownerUserId: samId })).toEqual([]);
    expect(await idsAs(samId, { agentId: anaBotId, ownerUserId: anaId })).toEqual([]);
  });

  it("a team bot gives nothing", async () => {
    expect(await idsAs(samId, { agentId: teamBotId, ownerUserId: samId })).toEqual([]);
  });

  it("another organization gives nothing, inside its own tenant transaction", async () => {
    expect(await idsAs(miaId, { agentId: novaId, ownerUserId: miaId }, globex)).toEqual([]);
    expect(await idsAs(miaId, { agentId: novaId, ownerUserId: samId }, globex)).toEqual([]);
  });
});
