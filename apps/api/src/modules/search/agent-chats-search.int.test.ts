import { randomUUID } from "node:crypto";
import { SNIPPET_MARK_END, SNIPPET_MARK_START } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestStack, TEST_SETUP_TOKEN, TestClient, type TestStack } from "../../testing";
import { snippetRanges } from "./service";

/**
 * 07.23-12 (D-05, R15, AGS-04): search over a person's agent chats. The per-agent search the chat list uses (titles and
 * message content, archived chats only on request, plain snippets with match ranges) and, Task 2, agent chats in the
 * global search and the ⌘K overview. Always within the resolver's readable set: nobody but the owner ever finds an
 * agent chat or one of its messages. Real PostgreSQL + Redis.
 *
 * Cast: Víctor (admin, W), Sam (U, owner of the personal agents Nova and Orion), Alex (V, another member with a personal
 * agent of her own), Eve (admin of another organization, tenant B).
 */

const CELL_TOKEN = "ocw-test-cell-token-agent-chats-search-0123456789";
const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let alex: TestClient;
let eve: TestClient;
let orgId: string;
let samId: string;
let nova: string;
let novaDm: string;
let orion: string;
let alexBot: string;
let teamBot: string;

/** Sam's chats with Nova ("Supplier contract", the archived "Q1 launch plan") and with Orion. */
let supplier: string;
let supplierLine: string;
let launch: string;
let launchLine: string;
let dmLine: string;
let orionChat: string;
let orionLine: string;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

const codeOf = (r: { body: Record<string, unknown> | null }) =>
  (r.body as { error?: { code?: string } } | null)?.error?.code;

async function joinAs(email: string, name: string) {
  const inv = await ok(admin.request("POST", "/api/v1/invitations", { email, role: "developer" }));
  const c = new TestClient(stack.baseUrl);
  const acc = await ok(
    c.request("POST", `/api/v1/invitations/${inv.id}/accept`, { name, password: "another-long-password" }),
  );
  return [c, acc.user.id as string] as const;
}

/** A personal agent of `as`, named `name`. */
async function personalAgent(as: TestClient, name: string): Promise<{ id: string; dmId: string }> {
  const created = await ok(as.request("POST", "/api/v1/agents/personal", {}));
  await ok(as.request("PATCH", `/api/v1/agents/${created.agent.id}`, { name }));
  return { id: created.agent.id as string, dmId: created.dmId as string };
}

/** Sam starts a chat with `agentId` by `body`, then names it `title`; answers the chat and its first message. */
async function chat(agentId: string, body: string, title: string): Promise<[string, string]> {
  await su.query("delete from app.agent_usage_daily");
  const res = await ok(sam.request("POST", `/api/v1/agents/${agentId}/chats`, { body }));
  await ok(sam.request("PATCH", `/api/v1/agent-chats/${res.chat.id}`, { title }));
  return [res.chat.id as string, res.message.id as string];
}

const qs = (params: Record<string, string>) => new URLSearchParams(params).toString();

const searchAgent = (as: TestClient, agentId: string, params: Record<string, string>) =>
  as.request("GET", `/api/v1/agents/${agentId}/chats/search?${qs(params)}`);

beforeAll(async () => {
  stack = await startTestStack({
    env: { OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock", OCW_SEARCH_RATE_LIMIT_PER_MINUTE: "1000" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  orgId = (await ok(admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN })))
    .organization.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee");
  [alex] = await joinAs("alex@example.test", "Alex Kim");
  ({ id: nova, dmId: novaDm } = await personalAgent(sam, "Nova"));
  ({ id: orion } = await personalAgent(sam, "Orion"));
  ({ id: alexBot } = await personalAgent(alex, "Vega"));
  teamBot = (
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

  // Eve: an admin of another organization with a real session there.
  const [, eveId] = await joinAs("eve@example.test", "Eve Other");
  const orgB = randomUUID();
  await su.query("insert into auth.organization (id, name, slug) values ($1, 'Other Org', $2)", [
    orgB,
    `other-${orgB}`,
  ]);
  await su.query("update auth.member set organization_id = $1, role = 'admin' where user_id = $2", [
    orgB,
    eveId,
  ]);
  await su.query("update app.org_members set organization_id = $1, role = 'admin' where user_id = $2", [
    orgB,
    eveId,
  ]);
  await su.query("delete from auth.session where user_id = $1", [eveId]);
  eve = new TestClient(stack.baseUrl);
  await ok(
    eve.request("POST", "/api/auth/sign-in/email", {
      email: "eve@example.test",
      password: "another-long-password",
    }),
  );
  expect((await ok(eve.request("GET", "/api/v1/me"))).organization.id).toBe(orgB);

  [supplier, supplierLine] = await chat(nova, "the invoice from Acme is late", "Supplier contract");
  [launch, launchLine] = await chat(nova, "Acme kickoff", "Q1 launch plan");
  await ok(sam.request("PATCH", `/api/v1/agent-chats/${launch}`, { archived: true }));
  await su.query("delete from app.agent_usage_daily");
  // Named by Sam: otherwise the first message below also names it (ADR-0156), whenever that job runs.
  await ok(sam.request("PATCH", `/api/v1/agent-chats/${novaDm}`, { title: "Day to day" }));
  dmLine = (
    await ok(sam.request("POST", `/api/v1/conversations/${novaDm}/messages`, { body: "Acme called again" }))
  ).id;
  [orionChat, orionLine] = await chat(orion, "Acme launch budget with Orion", "Launch budget");
}, 240_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

describe("Task 1: the owner finds a chat with one agent by its title or by something said in it (D-05, R15)", () => {
  it("finds a message by its content: a plain snippet whose ranges cover the match; archived chats stay out", async () => {
    const res = await ok(searchAgent(sam, nova, { q: "acme" }));
    expect(res.chats).toEqual([]);
    const hits = res.messages as Json[];
    expect(hits.map((h) => h.messageId).sort()).toEqual([supplierLine, dmLine].sort());
    const hit = hits.find((h) => h.messageId === supplierLine) as Json;
    expect(hit.chatId).toBe(supplier);
    expect(hit.snippet).toBe("the invoice from Acme is late");
    expect(hit.snippet).not.toContain("<");
    // Plain text: no highlight markers, only the ranges.
    expect(hit.snippet).not.toContain(SNIPPET_MARK_START);
    expect(hit.snippet).not.toContain(SNIPPET_MARK_END);
    expect(hit.ranges.length).toBeGreaterThan(0);
    expect(hit.ranges.map(([s, e]: [number, number]) => hit.snippet.slice(s, e).toLowerCase())).toContain(
      "acme",
    );
    expect(Date.parse(hit.createdAt)).not.toBeNaN();
    // The DM is the agent's first chat: its messages are found too, under the DM's id.
    expect(hits.find((h) => h.messageId === dmLine)?.chatId).toBe(novaDm);
    // Newest first.
    const times = hits.map((h) => Date.parse(h.createdAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });

  it("archived=true adds the archived chat's message", async () => {
    const res = await ok(searchAgent(sam, nova, { q: "acme", archived: "true" }));
    const hits = res.messages as Json[];
    expect(hits.map((h) => h.messageId).sort()).toEqual([supplierLine, launchLine, dmLine].sort());
    expect(hits.find((h) => h.messageId === launchLine)?.chatId).toBe(launch);
  });

  it("finds a chat by its title: the archived one only with archived=true, as its list row", async () => {
    const without = await ok(searchAgent(sam, nova, { q: "launch" }));
    expect(without).toEqual({ chats: [], messages: [] });
    const withArchived = await ok(searchAgent(sam, nova, { q: "launch", archived: "true" }));
    expect((withArchived.chats as Json[]).map((c) => c.id)).toEqual([launch]);
    expect((withArchived.chats as Json[])[0]).toMatchObject({
      id: launch,
      agentId: nova,
      title: "Q1 launch plan",
      titleSource: "user",
      archived: true,
      isFirstChat: false,
    });
    const supplierRow = (await ok(searchAgent(sam, nova, { q: "supplier" }))).chats as Json[];
    expect(supplierRow.map((c) => c.id)).toEqual([supplier]);
    expect(supplierRow[0]).toMatchObject({ archived: false, title: "Supplier contract" });
  });

  it("another agent's chats never show in Nova's results, and Orion's search has only Orion's", async () => {
    for (const q of ["acme", "launch", "budget", "orion"]) {
      const res = await ok(searchAgent(sam, nova, { q, archived: "true" }));
      const text = JSON.stringify(res);
      expect(text).not.toContain(orionChat);
      expect(text).not.toContain(orionLine);
    }
    const res = await ok(searchAgent(sam, orion, { q: "launch", archived: "true" }));
    expect((res.chats as Json[]).map((c) => c.id)).toEqual([orionChat]);
    expect((res.messages as Json[]).map((h) => h.messageId)).toEqual([orionLine]);
  });

  it("an empty query or one over 200 characters is 400", async () => {
    expect((await searchAgent(sam, nova, { q: "" })).status).toBe(400);
    expect((await searchAgent(sam, nova, { q: "   " })).status).toBe(400);
    expect((await searchAgent(sam, nova, { q: "a".repeat(201) })).status).toBe(400);
    expect((await searchAgent(sam, nova, { q: "a".repeat(200) })).status).toBe(200);
  });

  it("another member, the admin and another organization get 404; Sam gets 404 on Alex's agent", async () => {
    for (const [, as] of [
      ["another member", alex],
      ["the admin", admin],
      ["another organization", eve],
    ] as const) {
      const res = await searchAgent(as, nova, { q: "acme", archived: "true" });
      expect(res.status).toBe(404);
      expect(codeOf(res)).toBe("agent_not_found");
      expect(JSON.stringify(res.body)).not.toContain("Acme");
    }
    const others = await searchAgent(sam, alexBot, { q: "acme" });
    expect(others.status).toBe(404);
    expect(codeOf(others)).toBe("agent_not_found");
    const missing = await searchAgent(sam, randomUUID(), { q: "acme" });
    expect(missing.status).toBe(404);
    expect(codeOf(missing)).toBe("agent_not_found");
    const team = await searchAgent(sam, teamBot, { q: "acme" });
    expect(team.status).toBe(400);
    expect(codeOf(team)).toBe("agent_not_personal");
  });
});

describe("snippetRanges: marked snippets become plain text and UTF-16 ranges (R15)", () => {
  const S = SNIPPET_MARK_START;
  const E = SNIPPET_MARK_END;

  it("one range per balanced pair, in UTF-16 code units (an emoji before the match counts 2)", () => {
    const { snippet, ranges } = snippetRanges(`🚀 ${S}Acme${E} and ${S}acme${E}`);
    expect(snippet).toBe("🚀 Acme and acme");
    expect(ranges).toEqual([
      [3, 7],
      [12, 16],
    ]);
    for (const [s, e] of ranges) expect(snippet.slice(s, e).toLowerCase()).toBe("acme");
  });

  it("an unbalanced marker (a fragment cut inside a match) gives no range and never shows", () => {
    expect(snippetRanges(`late ${S}Acm…`)).toEqual({ snippet: "late Acm…", ranges: [] });
    expect(snippetRanges(`Acme${E} is late`)).toEqual({ snippet: "Acme is late", ranges: [] });
    expect(snippetRanges(`${S}${E}empty`)).toEqual({ snippet: "empty", ranges: [] });
  });

  it("at most 20 ranges", () => {
    const { ranges } = snippetRanges(Array.from({ length: 25 }, () => `${S}a${E}`).join(" "));
    expect(ranges).toHaveLength(20);
  });
});

describe("Task 2: agent chats in the global search and the ⌘K overview, for their owner only (D-05, UI-SPEC § 9.3)", () => {
  const searchMessages = (as: TestClient, params: Record<string, string>) =>
    ok(as.request("GET", `/api/v1/search/messages?${qs(params)}`));
  const overview = (as: TestClient, q: string) => ok(as.request("GET", `/api/v1/search?${qs({ q })}`));

  it("the owner's message results include agent chat hits, kind agent_chat, labelled with the chat title", async () => {
    const res = await searchMessages(sam, { q: "acme" });
    const hits = res.hits as Json[];
    const byId = new Map(hits.map((h) => [h.messageId as string, h]));
    expect(byId.get(supplierLine)?.conversation).toMatchObject({
      id: supplier,
      kind: "agent_chat",
      label: "Supplier contract",
      archived: false,
    });
    // The owner's archive is flagged, as the conversation's own archive is.
    expect(byId.get(launchLine)?.conversation).toMatchObject({
      id: launch,
      kind: "agent_chat",
      label: "Q1 launch plan",
      archived: true,
    });
    expect(byId.get(orionLine)?.conversation).toMatchObject({ kind: "agent_chat", label: "Launch budget" });
    // The DM keeps the DM's kind and name.
    expect(byId.get(dmLine)?.conversation).toMatchObject({ id: novaDm, kind: "dm", label: "Nova" });
    // Scoped to one chat with `in`.
    const scoped = await searchMessages(sam, { q: "acme", in: supplier });
    expect((scoped.hits as Json[]).map((h) => h.messageId)).toEqual([supplierLine]);
    // The overview carries them too.
    const top = await overview(sam, "acme");
    expect((top.messages as Json[]).map((h) => h.messageId)).toContain(supplierLine);
  });

  it("the overview lists the owner's agent chats whose title matches, with the agent's name", async () => {
    const res = await overview(sam, "supplier");
    expect(res.agentChats).toEqual([
      {
        chat: expect.objectContaining({
          id: supplier,
          agentId: nova,
          title: "Supplier contract",
          archived: false,
        }),
        agentName: "Nova",
      },
    ]);
  });

  it("archived chats are included and flagged, across all the owner's agents, newest activity first", async () => {
    const res = await overview(sam, "launch");
    const rows = res.agentChats as Json[];
    expect(rows.map((r) => r.chat.id)).toEqual([orionChat, launch]);
    expect(rows.map((r) => r.agentName)).toEqual(["Orion", "Nova"]);
    expect(rows[1]?.chat.archived).toBe(true);
  });

  it("at most 5, newest activity first", async () => {
    for (let i = 0; i < 7; i++) {
      const id = randomUUID();
      await su.query(
        `insert into app.conversations (id, organization_id, kind, visibility, layout, created_by)
         values ($1, $2, 'agent_chat', 'private', 'text', $3)`,
        [id, orgId, samId],
      );
      await su.query(
        `insert into app.agent_chats (conversation_id, organization_id, agent_id, owner_user_id, title, title_source,
           emoji, origin_kind, last_activity_at)
         values ($1, $2, $3, $4, $5, 'auto', 'chat', 'human', now() - make_interval(mins => $6))`,
        [id, orgId, nova, samId, `Retro notes ${i}`, i],
      );
      await su.query(
        `insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id, role, created_at)
         values ($1, $2, 'user', $3, 'owner', now()), ($1, $2, 'agent', $4, 'member', now() + interval '1 microsecond')`,
        [id, orgId, samId, nova],
      );
    }
    const rows = (await overview(sam, "retro")).agentChats as Json[];
    expect(rows.map((r) => r.chat.title)).toEqual([0, 1, 2, 3, 4].map((i) => `Retro notes ${i}`));
  });

  it("another member, the admin and another organization never get an agent chat or its message", async () => {
    for (const as of [alex, admin, eve]) {
      for (const q of ["acme", "supplier", "launch", "retro"]) {
        const top = await overview(as, q);
        expect(top.agentChats ?? []).toEqual([]);
        const list = await searchMessages(as, { q });
        const text = JSON.stringify([top, list]);
        for (const id of [supplier, launch, orionChat, novaDm, supplierLine, launchLine, orionLine, dmLine]) {
          expect(text).not.toContain(id);
        }
        expect(text).not.toContain("Supplier contract");
      }
      const scoped = await searchMessages(as, { q: "acme", in: supplier });
      expect(scoped.hits).toEqual([]);
    }
  });
});
