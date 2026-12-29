import { MEMORY_LIMITS } from "@ocw/contracts";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  finishFixtureTurns,
  startTestStack,
  TEST_SETUP_TOKEN,
  TestClient,
  type TestStack,
} from "../../testing";
import { useTestWeb } from "../../testing-web";
import { createPermissionService } from "../organization";
import { clearMemories, listMemories, saveMemory } from "./index";

/**
 * 03.1-07 (BOT-04, SC5, D-10): a bot's memory of one human. Saved only through the cell's gated tool in that
 * human's DM (`POST /agent-channel/v1/memories`, owner taken from the stored delivery), injected only into
 * that human's DM turns, listed and cleared only by that human. Real PostgreSQL + Redis.
 *
 * 07.2-11 (D-02, D-08, MEM-07): the same contract, stored as bullets of the human's private `MEMORY.md` with the bot
 * (the personal memory scope of (bot, human)); storage checks read that file. `app.agent_memories` is not used.
 */

const CELL_TOKEN = "ocw-test-cell-token-memories-0123456789abcdef";
const ADMIN = {
  name: "Víctor Ruiz",
  email: "victor@example.test",
  password: "correct-horse-battery",
  orgName: "Autofy Labs",
};

let stack: TestStack;
let su: pg.Client;
let admin: TestClient;
let sam: TestClient;
let alex: TestClient;
let orgId: string;
let samId: string;
let alexId: string;
let samBotId: string;
let samDmId: string;

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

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

async function cell(path: string, body: unknown): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${stack.baseUrl}/agent-channel/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${CELL_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

/** The `agent.mention.v1` event delivered to `agentId` for `messageId`. */
async function mentionOf(agentId: string, messageId: string): Promise<Json> {
  const rows = (
    await su.query(
      `select payload from app.stream_events where stream_id = $1 and type = 'agent.mention.v1'
        and payload->'agent'->>'id' = $2 and payload->'message'->>'id' = $3`,
      [`cell:${orgId}`, agentId, messageId],
    )
  ).rows;
  expect(rows).toHaveLength(1);
  return rows[0].payload as Json;
}

/** `c` writes `text` in `conversationId`; returns the event delivered to `agentId`. */
async function say(
  c: TestClient,
  conversationId: string,
  agentId: string,
  text: string,
  mentions: Json[] = [],
): Promise<Json> {
  await finishFixtureTurns(stack, su, conversationId);
  const msg = await ok(
    c.request("POST", `/api/v1/conversations/${conversationId}/messages`, { body: text, mentions }),
  );
  return mentionOf(agentId, msg.id as string);
}

const save = (eventId: string, text: string, agentId = samBotId, extra: Json = {}) =>
  cell("/memories", { eventId, agentId, text, ...extra });

const audits = async (action: string) =>
  (
    await su.query(
      "select actor_kind, actor_id, agent_id, user_id, resource_type, resource_id, result, metadata from app.audit_events where action = $1 and organization_id = $2 order by occurred_at",
      [action, orgId],
    )
  ).rows as Json[];

/** The private `MEMORY.md` of (bot, human), read as the superuser; null when the scope or the file does not exist. */
async function notesFile(agentId: string, userId: string): Promise<Json | null> {
  const rows = (
    await su.query(
      `select f.id, f.version, f.content, s.owner_user_id, s.personal_owner_user_id from app.memory_files f
         join app.memory_scopes s on s.id = f.scope_id
        where s.kind = 'personal' and s.agent_id = $1 and s.owner_user_id = $2 and f.path = 'MEMORY.md'
          and f.deleted_at is null`,
      [agentId, userId],
    )
  ).rows as Json[];
  return rows[0] ?? null;
}

/** The notes (bullets) of that file, oldest first, each with the file it lives in. */
const rowsOf = async (agentId: string, userId: string) => {
  const f = await notesFile(agentId, userId);
  if (!f) return [] as Json[];
  return (f.content as string)
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => ({ fileId: f.id, user_id: f.owner_user_id, text: l.slice(2) }));
};

const revisionsOf = async (fileId: string) =>
  (await su.query("select count(*)::int as n from app.memory_file_revisions where file_id = $1", [fileId]))
    .rows[0].n as number;

const webFixture = useTestWeb();

beforeAll(async () => {
  stack = await startTestStack({
    env: { ...webFixture.env(), OCW_CELL_TOKEN: CELL_TOKEN, OCW_MODEL_PROVIDER: "mock" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  admin = new TestClient(stack.baseUrl);
  const setup = await ok(admin.request("POST", "/api/v1/setup", { token: TEST_SETUP_TOKEN, ...ADMIN }));
  orgId = setup.organization.id;
  [sam, samId] = await joinAs("sam@example.test", "Sam Lee");
  [alex, alexId] = await joinAs("alex@example.test", "Alex Kim");
  const personal = await ok(sam.request("POST", "/api/v1/agents/personal", {}));
  samBotId = personal.agent.id;
  samDmId = personal.dmId;
  // Room for every turn of this file under the daily limit (03.1-05 meters each delivery).
  await ok(sam.request("PATCH", `/api/v1/agents/${samBotId}/capabilities`, { dailyLimit: 100 }));
}, 180_000);

afterAll(async () => {
  await su?.end();
  await stack?.stop();
});

// ---------------------------------------------------------------- Task 1: save, inject, list, clear

describe("a note the human asks the bot to remember (D-10)", () => {
  it("is saved through the cell route, bound to the human of the delivery, audited without its text", async () => {
    const ev = await say(sam, samDmId, samBotId, "Remember that I prefer metric units");
    expect(ev.turn.tools).toContain("ocw_memory_save");
    expect(ev.turn.memory).toEqual([]);

    const r = await save(ev.eventId, "Prefers metric units");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ memoryId: expect.any(String), created: true });

    const rows = await rowsOf(samBotId, samId);
    expect(rows).toEqual([{ fileId: r.body.memoryId, user_id: samId, text: "Prefers metric units" }]);
    // The bullet is a revision by the bot on behalf of Sam, owner-only in the database.
    const file = await notesFile(samBotId, samId);
    expect(file?.personal_owner_user_id).toBe(samId);
    const rev = (
      await su.query(
        "select author_kind, author_id, on_behalf_of_user_id, op from app.memory_file_revisions where file_id = $1 order by version desc limit 1",
        [r.body.memoryId],
      )
    ).rows[0];
    expect(rev).toEqual({
      author_kind: "agent",
      author_id: samBotId,
      on_behalf_of_user_id: samId,
      op: "append",
    });
    const audit = (await audits("agent.memory_saved")).at(-1);
    expect(audit).toMatchObject({
      actor_kind: "agent",
      actor_id: samBotId,
      agent_id: samBotId,
      user_id: samId,
      result: "success",
    });
    expect(audit?.metadata).toMatchObject({ chars: "Prefers metric units".length });
    expect(JSON.stringify(audit)).not.toContain("metric");

    // The same text again is not stored twice (no new revision either).
    const revisions = await revisionsOf(r.body.memoryId);
    const again = await save(ev.eventId, "Prefers metric units");
    expect(again.body).toEqual({ memoryId: r.body.memoryId, created: false });
    expect(await rowsOf(samBotId, samId)).toHaveLength(1);
    expect(await revisionsOf(r.body.memoryId)).toBe(revisions);
  });

  it("comes back in the human's next DM turn as turn.memory, with the private MEMORY.md as a memory file", async () => {
    const ev = await say(sam, samDmId, samBotId, "What units do I like?");
    expect(ev.turn.memory).toEqual([
      { id: expect.any(String), text: "Prefers metric units", createdAt: expect.any(String) },
    ]);
    const file = await notesFile(samBotId, samId);
    expect(ev.turn.memoryFiles).toEqual([
      {
        scopeKind: "personal",
        scopeId: expect.any(String),
        path: "MEMORY.md",
        version: file?.version,
        content: file?.content,
        truncated: false,
      },
    ]);
    // The item id is the one the owner sees in the DM panel.
    const listed = await ok(sam.request("GET", `/api/v1/agents/${samBotId}/memories`));
    expect(listed.items.map((i: Json) => i.id)).toEqual([ev.turn.memory[0].id]);
  });

  it("the owner lists it, deletes one, then clears all; each clear is audited with the count only", async () => {
    const listed = await ok(sam.request("GET", `/api/v1/agents/${samBotId}/memories`));
    expect(listed.items.map((i: Json) => i.text)).toEqual(["Prefers metric units"]);

    const ev = await say(sam, samDmId, samBotId, "Also remember two more things");
    await save(ev.eventId, "Has a cat named Miso");
    await save(ev.eventId, "Works from Madrid");
    const all = await ok(sam.request("GET", `/api/v1/agents/${samBotId}/memories`));
    expect(all.items.map((i: Json) => i.text)).toEqual([
      "Works from Madrid",
      "Has a cat named Miso",
      "Prefers metric units",
    ]);
    // 07.2-11: a save answers the file's id; a note's own id is its bullet's, as listed.
    const a = { body: { memoryId: all.items[1].id as string } };
    const ids = all.items.map((i: Json) => i.id as string);
    expect(new Set(ids).size).toBe(3);

    await ok(sam.request("DELETE", `/api/v1/agents/${samBotId}/memories/${a.body.memoryId}`));
    const after = await ok(sam.request("GET", `/api/v1/agents/${samBotId}/memories`));
    expect(after.items.map((i: Json) => i.text)).toEqual(["Works from Madrid", "Prefers metric units"]);
    // The other notes keep their ids; the deletion is a new revision of the file by Sam.
    expect(after.items.map((i: Json) => i.id)).toEqual([ids[0], ids[2]]);
    const file = await notesFile(samBotId, samId);
    expect(
      (
        await su.query(
          "select author_kind, author_id, op from app.memory_file_revisions where file_id = $1 and version = $2",
          [file?.id, file?.version],
        )
      ).rows[0],
    ).toEqual({ author_kind: "user", author_id: samId, op: "update" });
    const one = (await audits("agent.memory_cleared")).at(-1);
    expect(one).toMatchObject({ actor_kind: "user", actor_id: samId, agent_id: samBotId, user_id: samId });
    expect(one?.metadata).toEqual({ count: 1, scope: "one" });

    // A note that is gone (or never was) is a 404.
    const missing = await sam.request("DELETE", `/api/v1/agents/${samBotId}/memories/${a.body.memoryId}`);
    expect(missing.status).toBe(404);

    await ok(sam.request("DELETE", `/api/v1/agents/${samBotId}/memories`));
    expect((await ok(sam.request("GET", `/api/v1/agents/${samBotId}/memories`))).items).toEqual([]);
    expect((await audits("agent.memory_cleared")).at(-1)?.metadata).toEqual({ count: 2, scope: "all" });
    // Clear all forgets the private scope (files and revisions) and starts a fresh MEMORY.md.
    const fresh = await notesFile(samBotId, samId);
    expect(fresh).toMatchObject({ version: 1, content: "# Memory\n" });
    expect(await revisionsOf(fresh?.id as string)).toBe(1);
    expect((await audits("memory.scope_forgotten")).at(-1)).toMatchObject({
      actor_kind: "user",
      actor_id: samId,
    });
    expect(JSON.stringify(await audits("agent.memory_cleared"))).not.toContain("Madrid");

    const next = await say(sam, samDmId, samBotId, "Anything about me?");
    expect(next.turn.memory).toEqual([]);
  });

  it("an unknown event or another bot's event is 404 unknown_turn; text over 500 chars is refused", async () => {
    const ev = await say(sam, samDmId, samBotId, "remember this");
    const unknown = await save("0199a6f0-0000-7000-8000-00000000ffff", "Nope");
    expect(unknown.status).toBe(404);
    expect(codeOf(unknown)).toBe("unknown_turn");
    const foreign = await save(ev.eventId, "Nope", "0199a6f0-0000-7000-8000-00000000aaaa");
    expect(foreign.status).toBe(404);
    expect(codeOf(foreign)).toBe("unknown_turn");
    expect((await save(ev.eventId, "x".repeat(501))).status).toBe(400);
    expect(await rowsOf(samBotId, samId)).toEqual([]);
  });

  it("a note holding a secret is never stored: 400 secret_detected, audited without the text (ADR-0023)", async () => {
    const ev = await say(sam, samDmId, samBotId, "remember my key");
    const key = ["sk", "ant", "api03", "Zq7Lm2Np9Rt4Vx8Bc1Df6Gh3Jk5"].join("-");
    const r = await save(ev.eventId, `My key is ${key}`);
    expect(r.status).toBe(400);
    expect(codeOf(r)).toBe("secret_detected");
    expect((await rowsOf(samBotId, samId)).map((x) => x.text).join("\n")).not.toContain(key);
    const denied = (await audits("agent.memory_saved")).at(-1);
    expect(denied).toMatchObject({ result: "denied", agent_id: samBotId, user_id: samId });
    expect(denied?.metadata).toEqual({ reason: "secret_detected", chars: `My key is ${key}`.length });
  });
});

// ---------------------------------------------------------------- Task 3: nobody else, nothing untrusted

describe("memory is private by construction (D-10, T-03.1-07-01/03/04)", () => {
  let teamBotId: string;
  let samTeamDm: string;
  let alexTeamDm: string;
  let channelId: string;

  beforeAll(async () => {
    const team = await ok(
      admin.request("POST", "/api/v1/agents", {
        name: "Archie",
        instructions: "You are Archie.",
        modelProvider: "mock",
        modelId: "mock-1",
      }),
    );
    teamBotId = team.id;
    await ok(admin.request("PATCH", `/api/v1/agents/${teamBotId}/capabilities`, { memory: true }));
    samTeamDm = (await ok(sam.request("POST", `/api/v1/agents/${teamBotId}/dm`))).dmId;
    alexTeamDm = (await ok(alex.request("POST", `/api/v1/agents/${teamBotId}/dm`))).dmId;
    channelId = (await ok(admin.request("POST", "/api/v1/channels", { name: "research" }))).id;
    await ok(sam.request("POST", `/api/v1/channels/${channelId}/join`));
  });

  it("an admin never reads someone's personal-bot notes; a member lists only their own notes of a team bot", async () => {
    const samTurn = await say(sam, samDmId, samBotId, "remember my team");
    await ok(save(samTurn.eventId, "On the platform team"));
    expect((await admin.request("GET", `/api/v1/agents/${samBotId}/memories`)).status).toBe(404);
    expect((await admin.request("DELETE", `/api/v1/agents/${samBotId}/memories`)).status).toBe(404);
    expect(await rowsOf(samBotId, samId)).toHaveLength(1);

    const samTeam = await say(sam, samTeamDm, teamBotId, "remember: I review on Fridays");
    const alexTeam = await say(alex, alexTeamDm, teamBotId, "remember: I prefer short answers");
    await ok(save(samTeam.eventId, "Reviews on Fridays", teamBotId));
    await ok(save(alexTeam.eventId, "Prefers short answers", teamBotId));
    const alexList = await ok(alex.request("GET", `/api/v1/agents/${teamBotId}/memories`));
    expect(alexList.items.map((i: Json) => i.text)).toEqual(["Prefers short answers"]);
    const samList = await ok(sam.request("GET", `/api/v1/agents/${teamBotId}/memories`));
    expect(samList.items.map((i: Json) => i.text)).toEqual(["Reviews on Fridays"]);
    // Alex's next DM turn carries only Alex's note; clearing all clears only Alex's.
    const next = await say(alex, alexTeamDm, teamBotId, "what do you know about me?");
    expect(next.turn.memory.map((i: Json) => i.text)).toEqual(["Prefers short answers"]);
    // Alex cannot delete Sam's note by id either.
    const samNoteId = samList.items[0].id as string;
    expect((await alex.request("DELETE", `/api/v1/agents/${teamBotId}/memories/${samNoteId}`)).status).toBe(
      404,
    );
    await ok(alex.request("DELETE", `/api/v1/agents/${teamBotId}/memories`));
    expect(await rowsOf(teamBotId, alexId)).toEqual([]);
    expect(await rowsOf(teamBotId, samId)).toHaveLength(1);
  });

  it("cross-tenant: another organization sees, clears and writes none of it", async () => {
    const { db } = stack.built.core;
    const orgB = "0199a6f0-0000-7000-8000-0000000b0001";
    const userB = "0199a6f0-0000-7000-8000-0000000b0002";
    await su.query("insert into auth.organization (id, name, slug) values ($1, 'Evil', 'evil-memories')", [
      orgB,
    ]);
    await su.query("insert into auth.user (id, name, email) values ($1, 'Eve', 'eve@evil.test')", [userB]);
    const perms = createPermissionService(stack.built.core);
    const memory = stack.built.memory;
    // Org B acting as Sam himself (his id as the tenant user): org A's private scope is still invisible.
    for (const ctxB of [
      { organizationId: orgB, userId: userB },
      { organizationId: orgB, userId: samId },
    ]) {
      expect(await db.withTenant(ctxB, (tx) => listMemories(tx, memory, samBotId, samId))).toEqual([]);
      expect(await db.withTenant(ctxB, (tx) => clearMemories(tx, memory, samBotId, samId))).toBe(0);
    }
    const ctxB = { organizationId: orgB, userId: userB };
    const turn = await say(sam, samDmId, samBotId, "remember nothing");
    expect(
      await db.withTenant(ctxB, (tx) =>
        saveMemory(tx, stack.built.core, perms, memory, {
          eventId: turn.eventId,
          agentId: samBotId,
          text: "planted",
        }),
      ),
    ).toEqual({ refused: "unknown_turn" });
    // Same reads in the right tenant do find Sam's note (the test is not vacuous).
    const ctxA = { organizationId: orgId, userId: samId };
    expect(await db.withTenant(ctxA, (tx) => listMemories(tx, memory, samBotId, samId))).toHaveLength(1);
    expect((await rowsOf(samBotId, samId)).map((r) => r.text)).not.toContain("planted");
  });

  it("channel turns never offer memory nor carry notes; a save with a channel turn is 409 dm_only", async () => {
    const ev = await say(sam, channelId, teamBotId, "@archie remember this", [
      { kind: "agent", id: teamBotId },
    ]);
    expect(ev.conversation.kind).toBe("channel");
    expect(ev.turn.tools).not.toContain("ocw_memory_save");
    expect(ev.turn.memory).toEqual([]);
    // No private memory file either (Archie has no notebook, which would be the only file a channel could carry).
    expect(ev.turn.memoryFiles).toBeUndefined();
    const r = await save(ev.eventId, "Planted from a channel", teamBotId);
    expect(r.status).toBe(409);
    expect(codeOf(r)).toBe("dm_only");
    expect((await rowsOf(teamBotId, samId)).map((x) => x.text)).not.toContain("Planted from a channel");
    const denied = (await audits("agent.memory_saved")).at(-1);
    expect(denied).toMatchObject({ result: "denied", agent_id: teamBotId, user_id: samId });
    expect(denied?.metadata).toEqual({ reason: "dm_only", chars: "Planted from a channel".length });
  });

  it("a group DM with two humans and the bot: no memory offered, carried or saved (dm_only); the one-human DM still has it", async () => {
    const group = await ok(
      sam.request("POST", "/api/v1/dms", {
        participants: [
          { kind: "user", id: alexId },
          { kind: "agent", id: teamBotId },
        ],
      }),
    );
    const ev = await say(sam, group.id, teamBotId, "@archie remember that I review on Fridays", [
      { kind: "agent", id: teamBotId },
    ]);
    expect(ev.conversation.kind).toBe("group");
    expect(ev.turn.tools).not.toContain("ocw_memory_save");
    expect(ev.turn.memory).toEqual([]);
    expect(ev.turn.memoryFiles).toBeUndefined();
    const r = await save(ev.eventId, "Planted from a group", teamBotId);
    expect(r.status).toBe(409);
    expect(codeOf(r)).toBe("dm_only");
    expect((await rowsOf(teamBotId, samId)).map((x) => x.text)).not.toContain("Planted from a group");

    // The same bot in Sam's own DM still remembers him.
    const own = await say(sam, samTeamDm, teamBotId, "what do you know about me?");
    expect(own.turn.tools).toContain("ocw_memory_save");
    expect(own.turn.memory.map((i: Json) => i.text)).toContain("Reviews on Fridays");
  });

  it("a 1:1 DM that somehow holds a second human (tampered) carries no memory: exactly one human is required", async () => {
    const human = await ok(
      sam.request("POST", "/api/v1/dms", { participants: [{ kind: "user", id: alexId }] }),
    );
    await su.query(
      "insert into app.conversation_members (conversation_id, organization_id, member_kind, member_id) values ($1, $2, 'agent', $3)",
      [human.id, orgId, teamBotId],
    );
    const ev = await say(sam, human.id, teamBotId, "remember my desk number");
    expect(ev.conversation.kind).toBe("dm");
    expect(ev.turn.tools).not.toContain("ocw_memory_save");
    expect(ev.turn.memory).toEqual([]);
    expect(ev.turn.memoryFiles).toBeUndefined();
  });

  it("after untrusted web output on a DM turn, saving is 409 tainted", async () => {
    await ok(sam.request("PATCH", `/api/v1/agents/${samBotId}/capabilities`, { internet: true }));
    try {
      const ev = await say(sam, samDmId, samBotId, "look it up and remember it");
      expect(ev.turn.tools).toEqual(expect.arrayContaining(["ocw_web_read", "ocw_memory_save"]));
      const web = await cell("/web/read", {
        eventId: ev.eventId,
        agentId: samBotId,
        targets: [webFixture.page()],
      });
      expect(web.body).toMatchObject({ pages: [{ outcome: "read" }] });
      const r = await save(ev.eventId, "Bank pin is 1234");
      expect(r.status).toBe(409);
      expect(codeOf(r)).toBe("tainted");
      expect((await rowsOf(samBotId, samId)).map((x) => x.text)).not.toContain("Bank pin is 1234");
    } finally {
      await ok(sam.request("PATCH", `/api/v1/agents/${samBotId}/capabilities`, { internet: false }));
    }
  });

  it("the owner is the human of the delivery: a body naming Alex still lands on Sam (extra fields ignored)", async () => {
    const ev = await say(sam, samDmId, samBotId, "remember my shoe size");
    const r = await save(ev.eventId, "Shoe size 44", samBotId, { userId: alexId, ownerUserId: alexId });
    expect(r.status).toBe(200);
    expect((await notesFile(samBotId, samId))?.id).toBe(r.body.memoryId);
    expect((await rowsOf(samBotId, samId)).map((x) => x.text)).toContain("Shoe size 44");
    expect(await rowsOf(samBotId, alexId)).toEqual([]);
    expect(await notesFile(samBotId, alexId)).toBeNull();
  });

  it("memory switched off by the owner: the next save is 409 memory_off, notes stay listable and clearable, turns carry none", async () => {
    const delivered = await say(sam, samDmId, samBotId, "remember one more thing");
    expect(delivered.turn.tools).toContain("ocw_memory_save");
    await ok(sam.request("PATCH", `/api/v1/agents/${samBotId}/capabilities`, { memory: false }));
    try {
      const r = await save(delivered.eventId, "Too late");
      expect(r.status).toBe(409);
      expect(codeOf(r)).toBe("memory_off");

      const listed = await ok(sam.request("GET", `/api/v1/agents/${samBotId}/memories`));
      expect(listed.items.length).toBeGreaterThan(0);
      const next = await say(sam, samDmId, samBotId, "what do you remember?");
      expect(next.turn.tools).not.toContain("ocw_memory_save");
      expect(next.turn.memory).toEqual([]);
      // A turn delivered while memory is off offers no tool: a save on it is not_in_turn.
      expect(codeOf(await save(next.eventId, "Still too late"))).toBe("not_in_turn");

      await ok(sam.request("DELETE", `/api/v1/agents/${samBotId}/memories`));
      expect((await ok(sam.request("GET", `/api/v1/agents/${samBotId}/memories`))).items).toEqual([]);
    } finally {
      await ok(sam.request("PATCH", `/api/v1/agents/${samBotId}/capabilities`, { memory: true }));
    }
  });

  it("a turn carries the newest 50 notes and MEMORY.md cut to 8 KiB; past 256 KiB a save is cap_reached", async () => {
    // 204 notes written into the file directly (oldest first), then a turn.
    const file = await notesFile(samBotId, samId);
    const notes = Array.from({ length: 204 }, (_, i) => `- old note ${i + 1}`).join("\n");
    const original = `# Memory\n\n${notes}\n${"x".repeat(9_000)}\n`;
    await su.query("update app.memory_files set content = $2, bytes = octet_length($2) where id = $1", [
      file?.id,
      original,
    ]);
    const ev = await say(sam, samDmId, samBotId, "and remember the newest");
    expect(ev.turn.memory).toHaveLength(50);
    expect(ev.turn.memory.at(-1).text).toBe("old note 204");
    expect(ev.turn.memory[0].text).toBe("old note 155");
    const carried = (ev.turn.memoryFiles as Json[])[0] as Json;
    expect(carried.truncated).toBe(true);
    expect(Buffer.byteLength(carried.content as string, "utf8")).toBeLessThanOrEqual(8_192);
    expect((carried.content as string).startsWith("# Memory\n\n- old note 1\n")).toBe(true);
    const saved = await ok(save(ev.eventId, "Newest note"));
    expect(saved).toMatchObject({ memoryId: file?.id, created: true });
    // ADR-0065 stores the overflow in a linked topic. Check the owner's actual read path, including the suffix.
    const after = await say(sam, samDmId, samBotId, "find the note I just saved");
    const head = after.turn.memoryFiles[0];
    expect(head.truncated).toBe(false);
    const ref = head.references[0];
    expect(ref.kind).toBe("continuation");
    const topic = await ok(
      cell("/memory/read", {
        eventId: after.eventId,
        agentId: samBotId,
        scope: "personal",
        path: ref.path,
      }),
    );
    expect(head.content + topic.file.content).toBe(original + "- Newest note\n");
    const revisions = await revisionsOf(saved.memoryId);
    expect(await ok(save(after.eventId, "Newest note"))).toEqual({
      memoryId: saved.memoryId,
      created: false,
    });
    expect(await revisionsOf(saved.memoryId)).toBe(revisions);

    // A file at the size limit: the next note does not fit.
    await su.query("update app.memory_files set content = $2, bytes = octet_length($2) where id = $1", [
      file?.id,
      `# Memory\n${"y".repeat(262_144 - 12)}\n`,
    ]);
    const full = await say(sam, samDmId, samBotId, "one more?");
    const r = await save(full.eventId, "Does not fit");
    expect(r.status).toBe(409);
    expect(codeOf(r)).toBe("cap_reached");
    expect((await notesFile(samBotId, samId))?.content).not.toContain("Does not fit");
  });
});

// ---------------------------------------------------------------- 07.26-10 Task 3: the profile rides first (D-08, D-49)

describe("07.26 (D-08, D-49, D-53): a turn of Nova for its owner carries PROFILE.md first", () => {
  let novaId: string;
  let novaDm: string;
  let personalScope: string;
  let notebookScope: string;
  let profileId: string;
  let rootId: string;
  let tessId: string;
  const PROFILE = "## Who you are\nAlex, platform engineer.\n\n## How to talk to you\nShort answers.\n";

  const fileRow = async (id: string) =>
    (await su.query("select id, version, content from app.memory_files where id = $1", [id])).rows[0] as Json;
  const turnFiles = (ev: Json) => (ev.turn.memoryFiles ?? []) as Json[];

  beforeAll(async () => {
    const nova = await ok(alex.request("POST", "/api/v1/agents/personal", { name: "Nova" }));
    novaId = nova.agent.id;
    novaDm = nova.dmId;
    await ok(alex.request("PATCH", `/api/v1/agents/${novaId}/capabilities`, { dailyLimit: 100 }));
    personalScope = (
      await ok(alex.request("POST", "/api/v1/memory/scopes", { kind: "personal", agentId: novaId }))
    ).id;
    const root = await ok(alex.request("GET", `/api/v1/memory/scopes/${personalScope}/file?path=MEMORY.md`));
    rootId = root.id;
    await ok(
      alex.request("PUT", `/api/v1/memory/files/${rootId}`, {
        content: "# Memory\n\n- Likes green tea\n",
        expectedVersion: root.version,
      }),
    );
    profileId = (
      await ok(
        alex.request("POST", `/api/v1/memory/scopes/${personalScope}/files`, {
          path: "PROFILE.md",
          content: PROFILE,
        }),
      )
    ).id;
    notebookScope = (
      await ok(alex.request("POST", "/api/v1/memory/scopes", { kind: "agent", agentId: novaId }))
    ).id;
    const nb = await alex.request("GET", `/api/v1/memory/scopes/${notebookScope}/file?path=MEMORY.md`);
    if (nb.status === 404) {
      await ok(
        alex.request("POST", `/api/v1/memory/scopes/${notebookScope}/files`, {
          path: "MEMORY.md",
          content: "# Notebook\n",
        }),
      );
    } else expect(nb.status).toBe(200);

    tessId = (
      await ok(
        admin.request("POST", "/api/v1/agents", {
          name: "Tess",
          instructions: "You are Tess.",
          modelProvider: "mock",
          modelId: "mock-1",
        }),
      )
    ).id;
    await ok(admin.request("PATCH", `/api/v1/agents/${tessId}/capabilities`, { memory: true }));
  });

  it("carries PROFILE.md first with role 'profile', then MEMORY.md, then the notebook: at most three files", async () => {
    const ev = await say(alex, novaDm, novaId, "what do you know about me?");
    const files = turnFiles(ev);
    expect(files).toHaveLength(3);
    expect(files[0]).toEqual({
      scopeKind: "personal",
      scopeId: personalScope,
      path: "PROFILE.md",
      version: 1,
      content: PROFILE,
      truncated: false,
      role: "profile",
    });
    expect(files[1]).toMatchObject({ scopeKind: "personal", scopeId: personalScope, path: "MEMORY.md" });
    expect(files[1]).not.toHaveProperty("role");
    expect(files[2]).toMatchObject({ scopeKind: "agent", scopeId: notebookScope, path: "MEMORY.md" });
    expect(files[2]).not.toHaveProperty("role");
    expect(ev.turn.memory.map((i: Json) => i.text)).toEqual(["Likes green tea"]);
  });

  it("a flagged PROFILE.md is skipped, and a flagged MEMORY.md too (no notes from it either)", async () => {
    await su.query("update app.memory_files set outside_content = true where id = $1", [profileId]);
    try {
      const ev = await say(alex, novaDm, novaId, "and now?");
      expect(turnFiles(ev).map((f) => [f.scopeKind, f.path, f.role])).toEqual([
        ["personal", "MEMORY.md", undefined],
        ["agent", "MEMORY.md", undefined],
      ]);
      await su.query("update app.memory_files set outside_content = true where id = $1", [rootId]);
      const next = await say(alex, novaDm, novaId, "and after the import?");
      expect(turnFiles(next).map((f) => [f.scopeKind, f.path])).toEqual([["agent", "MEMORY.md"]]);
      expect(next.turn.memory).toEqual([]);
    } finally {
      await su.query("update app.memory_files set outside_content = false where id in ($1, $2)", [
        profileId,
        rootId,
      ]);
    }
  });

  it("Phase 33 (D-03): a PROFILE.md of exactly MEMORY_LIMITS.profileBytes comes first, whole, with role 'profile'", async () => {
    const head = "## Who you are\n";
    const body = "Alex runs the platform team and reviews every release. ";
    const fill = MEMORY_LIMITS.profileBytes - head.length - 1;
    const full = `${head}${body.repeat(Math.ceil(fill / body.length)).slice(0, fill)}\n`;
    expect(Buffer.byteLength(full, "utf8")).toBe(MEMORY_LIMITS.profileBytes);
    await su.query("update app.memory_files set content = $2, bytes = octet_length($2) where id = $1", [
      profileId,
      full,
    ]);
    try {
      const ev = await say(alex, novaDm, novaId, "do you have all of it?");
      const [first] = turnFiles(ev);
      expect(first).toMatchObject({
        scopeKind: "personal",
        scopeId: personalScope,
        path: "PROFILE.md",
        role: "profile",
        truncated: false,
      });
      expect(first?.content).toBe(full);
    } finally {
      await su.query("update app.memory_files set content = $2, bytes = octet_length($2) where id = $1", [
        profileId,
        PROFILE,
      ]);
    }
  });

  it("a PROFILE.md over the turn budget is cut with truncated", async () => {
    const big = `## Who you are\n${"é".repeat(5_000)}\n`;
    await su.query("update app.memory_files set content = $2, bytes = octet_length($2) where id = $1", [
      profileId,
      big,
    ]);
    const ev = await say(alex, novaDm, novaId, "still there?");
    const [first] = turnFiles(ev);
    expect(first).toMatchObject({ path: "PROFILE.md", role: "profile", truncated: true });
    expect(Buffer.byteLength(first?.content as string, "utf8")).toBeLessThanOrEqual(8_192);
    expect(big.startsWith(first?.content as string)).toBe(true);
    await su.query("update app.memory_files set content = $2, bytes = octet_length($2) where id = $1", [
      profileId,
      PROFILE,
    ]);
  });

  it("a group conversation and a team bot's turn carry none of it; after a delete MEMORY.md comes first", async () => {
    const group = await ok(
      alex.request("POST", "/api/v1/dms", {
        participants: [
          { kind: "user", id: samId },
          { kind: "agent", id: tessId },
        ],
      }),
    );
    const inGroup = await say(alex, group.id, tessId, "@tess what about me?", [
      { kind: "agent", id: tessId },
    ]);
    expect(inGroup.conversation.kind).toBe("group");
    expect(turnFiles(inGroup).map((f) => f.path)).not.toContain("PROFILE.md");
    const tessDm = (await ok(alex.request("POST", `/api/v1/agents/${tessId}/dm`))).dmId;
    const inTess = await say(alex, tessDm, tessId, "what do you know about me?");
    expect(turnFiles(inTess).map((f) => f.path)).not.toContain("PROFILE.md");
    expect(JSON.stringify(inTess.turn)).not.toContain("platform engineer");

    const { version } = await fileRow(profileId);
    expect(
      (await alex.request("DELETE", `/api/v1/memory/files/${profileId}?expectedVersion=${version}`)).status,
    ).toBe(200);
    const ev = await say(alex, novaDm, novaId, "and without a profile?");
    expect(turnFiles(ev).map((f) => [f.scopeKind, f.path, f.role])).toEqual([
      ["personal", "MEMORY.md", undefined],
      ["agent", "MEMORY.md", undefined],
    ]);
  });
});
