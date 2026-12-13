import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type FakeModel, startFakeModel, withoutTitles } from "../../testing-ai";
import {
  type CanarySkills,
  canaryTokenOf,
  type Json,
  ok,
  type SkillsStack,
  seedCanarySkills,
  startSkillsStack,
} from "../../testing-skills";

/**
 * 07.27-30 (D-21, D-25, D-31; SKL-07, SKL-05): a person's `/name` in an AI chat, end to end on real PostgreSQL, Redis and
 * Garage with the in-process fake model. With the chat's Skills on, "/canary-personal write it" in Ana's private chat
 * adds one labelled `invoked_skill` block after the `available_skills` block, stores `{ state: "used" }` on her message
 * and records one `skill_uses` row (surface `ai_chat`); the turn's tools stay as they were. With Skills off the text is
 * plain: no block, no `invokedSkill`, the instructions byte for byte those of a plain send. A chat shared with Mia refuses
 * Ana's personal skill and uses the company one (ADR-0019, the audience rule). `GET /conversations/:id/skills` answers
 * an AI chat with the skills that chat applies when Skills are on, none when off.
 *
 * Cast (testing-skills): organization A: Sam (admin), Ana and Mia (standard, Sales). Canaries: canary-personal (Ana's),
 * canary-team (Sales, required for Sales), canary-company (company, required for everyone).
 */

const MOCK = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;

let fake: FakeModel;
let s: SkillsStack;
let canaries: CanarySkills;

const cid = () => `cm-${randomUUID()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const createChat = (as: TestClient, body: string, extra: Json = {}) =>
  ok(as.request("POST", "/api/v1/ai-chats", { clientMessageId: cid(), body, model: MOCK, ...extra }), 201);
const send = (as: TestClient, chatId: string, body: string) =>
  as.request("POST", `/api/v1/ai-chats/${chatId}/messages`, { clientMessageId: cid(), body, model: MOCK });
const patch = (as: TestClient, chatId: string, body: Json) =>
  ok(as.request("PATCH", `/api/v1/ai-chats/${chatId}`, body));
const snapshot = (as: TestClient, chatId: string) => ok(as.request("GET", `/api/v1/ai-chats/${chatId}`));
const menu = (as: TestClient, conversationId: string) =>
  ok(as.request("GET", `/api/v1/conversations/${conversationId}/skills`));
const menuPreview = (as: TestClient, conversationId: string) =>
  ok(as.request("GET", `/api/v1/conversations/${conversationId}/skills?skills=on`));

async function idle(chatId: string, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  await sleep(50);
  for (;;) {
    const { rows } = await s.su.query(
      "select count(*)::int as n from app.ai_generations where conversation_id = $1 and status = 'running'",
      [chatId],
    );
    if (rows[0].n === 0) return;
    if (Date.now() > until) throw new Error(`chat ${chatId} still generating`);
    await sleep(50);
  }
}

const count = () => withoutTitles(fake.requests("openai")).length;
const requestsSince = (from: number) =>
  withoutTitles(fake.requests("openai"))
    .slice(from)
    .map((r) => r.body as Json);

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Json[]).map((p) => (typeof p.text === "string" ? p.text : JSON.stringify(p))).join("")
      : JSON.stringify(content ?? "");
const instructionsOf = (body: Json): string =>
  (body.messages as Json[])
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => textOf(m.content))
    .join("\n");
const toolNames = (body: Json): string[] =>
  ((body.tools ?? []) as Json[]).map((t) => t.function?.name ?? t.name ?? t.type);

/** One turn of `as` in `chatId`: the request the chat's model got and the person's stored message. */
async function turn(as: TestClient, chatId: string, body: string): Promise<{ request: Json; message: Json }> {
  const before = count();
  const sent = await ok(send(as, chatId, body), 201);
  await idle(chatId);
  const requests = requestsSince(before);
  expect(requests).toHaveLength(1);
  const { rows } = await s.su.query("select id, body, invoked_skill from app.messages where id = $1", [
    sent.userMessage.id,
  ]);
  return { request: requests[0] as Json, message: rows[0] as Json };
}

const invokedBlocks = (instructions: string) => [
  ...instructions.matchAll(/<invoked_skill>\n([\s\S]*?)\n<\/invoked_skill>/gu),
];

const usesOf = async (conversationId: string) =>
  (await s.su.query("select * from app.skill_uses where conversation_id = $1", [conversationId]))
    .rows as Json[];

const updatedFrames = async (conversationId: string, messageId: string) =>
  (
    await s.su.query(
      `select payload from app.stream_events
        where stream_id = $1 and type = 'message.updated' and payload->'message'->>'id' = $2`,
      [`conv:${conversationId}`, messageId],
    )
  ).rows as Json[];

beforeAll(async () => {
  fake = await startFakeModel();
  s = await startSkillsStack({
    storage: true,
    env: {
      OCW_CHATGPT_API_BASE_URL: `${fake.baseUrl}/v1`,
      OCW_CHATGPT_AUTH_BASE_URL: `${fake.baseUrl}/siwc`,
      OCW_AI_MOCK_BASE_URL: `${fake.baseUrl}/v1`,
      OCW_AI_SEARXNG_URL: fake.baseUrl,
      OCW_AI_SEND_RATE_LIMIT_PER_MINUTE: "600",
    },
  });
  canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
}, 240_000);

afterAll(async () => {
  await s?.stop();
  await fake?.stop();
});

describe("/name in a private AI chat (D-25, D-31)", () => {
  it("with Skills on, '/name' in a private chat adds the invoked block; with Skills off it is plain text", async () => {
    // Skills off: the slash is plain text, the prompt is byte for byte a plain send's.
    const created = await createChat(s.ana, "Hello there");
    const offChat = created.chat.id as string;
    await idle(offChat);
    const plain = await turn(s.ana, offChat, "write it");
    const slashed = await turn(s.ana, offChat, "/canary-personal write it");
    expect(instructionsOf(slashed.request)).toBe(instructionsOf(plain.request));
    expect(invokedBlocks(instructionsOf(slashed.request))).toHaveLength(0);
    expect(slashed.message.body).toBe("/canary-personal write it");
    expect(slashed.message.invoked_skill).toBeNull();
    expect(await usesOf(offChat)).toEqual([]);
    expect(await menu(s.ana, offChat)).toEqual({ skills: [] });

    // Skills on: one invoked block with the delivered SKILL.md, after the skills block; tools unchanged.
    const onChat = (
      await createChat(s.ana, "Hello again", { settings: { tools: { web: false, skills: true } } })
    ).chat.id as string;
    await idle(onChat);
    const base = await turn(s.ana, onChat, "write it");
    const used = await turn(s.ana, onChat, "/canary-personal write it");
    const instructions = instructionsOf(used.request);
    const blocks = invokedBlocks(instructions);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.[1]).toContain(canaryTokenOf("canary-personal"));
    expect(blocks[0]?.[1]).not.toMatch(/^allowed-tools:/mu);
    expect(instructions).toContain("Skill /canary-personal the person invoked (version ");
    expect(instructions.indexOf("<invoked_skill>")).toBeGreaterThan(
      instructions.indexOf("</available_skills>"),
    );
    expect(toolNames(used.request)).toEqual(toolNames(base.request));
    expect(toolNames(used.request)).toEqual(["read_skill"]);
    // The person's text is never rewritten; the invocation is stored once, raw (no title), and announced.
    expect(used.message.body).toBe("/canary-personal write it");
    expect(used.message.invoked_skill).toMatchObject({
      skillId: canaries.personal.skillId,
      name: "canary-personal",
      state: "used",
    });
    expect(used.message.invoked_skill.title).toBeUndefined();
    expect(used.message.invoked_skill.version).toBe(canaries.personal.manifestSha256);
    const frames = await updatedFrames(onChat, used.message.id as string);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.payload.message.invokedSkill).toEqual(used.message.invoked_skill);
    const uses = await usesOf(onChat);
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      skill_id: canaries.personal.skillId,
      surface: "ai_chat",
      user_id: s.anaId,
    });
    // The block is for that turn only: the next plain send carries none.
    const after = await turn(s.ana, onChat, "and now?");
    expect(invokedBlocks(instructionsOf(after.request))).toHaveLength(0);
    expect(after.message.invoked_skill).toBeNull();
    // On REST the snapshot carries the stored value on her message.
    const snap = await snapshot(s.ana, onChat);
    const mine = (snap.messages as Json[]).find((m) => m.id === used.message.id) as Json;
    expect(mine.invokedSkill).toMatchObject({ name: "canary-personal", state: "used" });

    // A name she does not have is unknown, no block, no use.
    const unknown = await turn(s.ana, onChat, "/nothing-like-it please");
    expect(invokedBlocks(instructionsOf(unknown.request))).toHaveLength(0);
    expect(unknown.message.invoked_skill).toEqual({
      skillId: null,
      name: "nothing-like-it",
      state: "unknown",
    });
    expect(await usesOf(onChat)).toHaveLength(1);

    // The menu: the chat's skills (the personal one too: the chat is private).
    const options = (await menu(s.ana, onChat)).skills as Json[];
    expect(options.map((o) => o.name).sort()).toEqual(["canary-company", "canary-personal", "canary-team"]);
    expect(options.find((o) => o.name === "canary-personal")).toMatchObject({
      scope: "personal",
      required: false,
    });
    expect(options.find((o) => o.name === "canary-company")).toMatchObject({
      scope: "company",
      required: true,
    });
    expect(options.find((o) => o.name === "canary-personal")?.lastUsedAt).not.toBeNull();
    // Mia cannot read Ana's chat: 404, never its menu.
    const hidden = await s.mia.request("GET", `/api/v1/conversations/${onChat}/skills`);
    expect(hidden.status).toBe(404);
  });
});

describe("a shared AI chat (ADR-0019, D-21)", () => {
  it("a shared chat refuses a personal skill", async () => {
    const chatId = (
      await createChat(s.ana, "Plan the week", { settings: { tools: { web: false, skills: true } } })
    ).chat.id as string;
    await idle(chatId);
    await ok(
      s.ana.request("POST", `/api/v1/ai-chats/${chatId}/grants`, {
        subject: { kind: "user", id: s.miaId },
        level: "chat",
      }),
      201,
    );
    const refused = await turn(s.ana, chatId, "/canary-personal");
    expect(invokedBlocks(instructionsOf(refused.request))).toHaveLength(0);
    expect(instructionsOf(refused.request)).not.toContain(canaryTokenOf("canary-personal"));
    expect(refused.message.invoked_skill).toEqual({
      skillId: null,
      name: "canary-personal",
      state: "refused",
    });

    const used = await turn(s.ana, chatId, "/canary-company");
    const blocks = invokedBlocks(instructionsOf(used.request));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.[1]).toContain(canaryTokenOf("canary-company"));
    expect(used.message.invoked_skill).toMatchObject({
      skillId: canaries.company.skillId,
      name: "canary-company",
      state: "used",
    });
    const uses = await usesOf(chatId);
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({ skill_id: canaries.company.skillId, surface: "ai_chat" });

    // The menu in the shared chat: company and the team skill required for everyone here, never the personal one.
    const options = ((await menu(s.ana, chatId)).skills as Json[]).map((o) => o.name).sort();
    expect(options).toEqual(["canary-company", "canary-team"]);
    // Mia reads the chat (a grant): she gets the menu as it applies to her turns.
    const hers = ((await menu(s.mia, chatId)).skills as Json[]).map((o) => o.name).sort();
    expect(hers).toEqual(["canary-company", "canary-team"]);

    // Skills off: none.
    await patch(s.ana, chatId, { settings: { tools: { web: false, skills: false } } });
    expect(await menu(s.ana, chatId)).toEqual({ skills: [] });
    // 07.27-40: the person turned Skills on in the composer but has not sent yet (the switch is saved with the next
    // message): `?skills=on` answers the menu as it will apply then, under the same shared-chat rule.
    const previewed = ((await menuPreview(s.ana, chatId)).skills as Json[]).map((o) => o.name).sort();
    expect(previewed).toEqual(["canary-company", "canary-team"]);
  });
});

describe("the menu of a chat whose Skills switch is not saved yet (07.27-40)", () => {
  it("`?skills=on` lists what the chat applies once Skills is on, for readers of the chat only", async () => {
    const chatId = (await createChat(s.ana, "Draft the brief")).chat.id as string;
    await idle(chatId);
    // Skills is off (the default): the plain menu is empty, the preview lists her own skills (the chat is private).
    expect(await menu(s.ana, chatId)).toEqual({ skills: [] });
    const previewed = ((await menuPreview(s.ana, chatId)).skills as Json[]).map((o) => o.name).sort();
    expect(previewed).toEqual(["canary-company", "canary-personal", "canary-team"]);
    // Nothing was saved by asking.
    expect(await menu(s.ana, chatId)).toEqual({ skills: [] });
    // Someone who cannot read the chat gets the same 404 as without the flag; another value is refused.
    const hidden = await s.mia.request("GET", `/api/v1/conversations/${chatId}/skills?skills=on`);
    expect(hidden.status).toBe(404);
    const bad = await s.ana.request("GET", `/api/v1/conversations/${chatId}/skills?skills=yes`);
    expect(bad.status).toBe(400);
  });
});
