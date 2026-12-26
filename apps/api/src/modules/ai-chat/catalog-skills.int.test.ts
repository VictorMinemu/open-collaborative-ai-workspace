import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "../../testing";
import { type FakeModel, startFakeModel, withoutTitles } from "../../testing-ai";
import { type Json, ok, type SkillsStack, startSkillsStack, syncCatalogFor } from "../../testing-skills";
import { type Catalog, catalogSkills } from "../skills";

/**
 * Phase 07.45-07 Task 3 (D-15, D-30; SKP-06): an installed catalog skill reaches an AI chat with Skills on like any
 * released company skill: listed in the `available_skills` block with its description as written, readable through
 * `read_skill` (its synced `SKILL.md`, rewritten as every store skill is), one `skill_uses` row with the synced version.
 * A person who did not install it does not get it in her own chat, and organization B's chats never carry organization
 * A's catalog rows (each organization has its own). Real PostgreSQL, Redis and Garage with the in-process fake model.
 *
 * Cast (testing-skills): organization A: Ana (installs meeting-notes), Mia (installs nothing); organization B: Leo (installs
 * his own organization's meeting-notes).
 */

const MOCK = { backend: "mock", provider: "mock", modelId: "mock-1" } as const;
const NAME = "meeting-notes";

let fake: FakeModel;
let s: SkillsStack;
let catalog: Catalog;
/** meeting-notes in each organization: its row and its synced stable version. */
const rowOf: Record<"orgA" | "orgB", { id: string; versionId: string; sha: string }> = {
  orgA: { id: "", versionId: "", sha: "" },
  orgB: { id: "", versionId: "", sha: "" },
};

const cid = () => `cm-${randomUUID()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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
const toolOutputs = (body: Json): string[] =>
  (body.messages as Json[]).filter((m) => m.role === "tool").map((m) => textOf(m.content));
function blockLines(body: Json): string[] {
  const match = /<available_skills>\n([\s\S]*?)\n<\/available_skills>/u.exec(instructionsOf(body));
  return match ? (match[1] ?? "").split("\n") : [];
}
const call = (args: Json) => `[[call read_skill ${JSON.stringify(args)}]]`;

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

/** A private chat of `as` with Skills on (one first turn), then one turn sending `body`; its model requests. */
async function chatTurn(as: TestClient, body: string): Promise<{ chatId: string; requests: Json[] }> {
  const created = await ok(
    as.request("POST", "/api/v1/ai-chats", {
      clientMessageId: cid(),
      body: "Hello",
      model: MOCK,
      settings: { tools: { web: false, skills: true } },
    }),
    201,
  );
  const chatId = created.chat.id as string;
  await idle(chatId);
  const before = count();
  await ok(
    as.request("POST", `/api/v1/ai-chats/${chatId}/messages`, { clientMessageId: cid(), body, model: MOCK }),
    201,
  );
  await idle(chatId);
  return { chatId, requests: requestsSince(before) };
}

const usesIn = async (conversationId: string) =>
  (await s.su.query("select * from app.skill_uses where conversation_id = $1 order by at", [conversationId]))
    .rows as Json[];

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
  catalog = await catalogSkills();
  for (const [key, org] of [
    ["orgA", s.orgA],
    ["orgB", s.orgB],
  ] as const) {
    await syncCatalogFor(s, org);
    const row = (
      await s.su.query(
        `select k.id, v.id as version_id, v.manifest_sha256 from app.skills k
           join app.skill_versions v on v.id = k.stable_version_id
          where k.organization_id = $1 and k.catalog_key = $2`,
        [org, NAME],
      )
    ).rows[0] as Json;
    rowOf[key] = { id: row.id, versionId: row.version_id, sha: row.manifest_sha256 };
  }
  await ok(s.ana.request("POST", `/api/v1/skills/${rowOf.orgA.id}/install`, {}));
  await ok(s.leo.request("POST", `/api/v1/skills/${rowOf.orgB.id}/install`, {}));
}, 240_000);

afterAll(async () => {
  await s?.stop();
  await fake?.stop();
});

describe("an installed catalog skill in an AI chat with Skills on (D-15)", () => {
  it("Ana's chat lists it as written and read_skill returns its synced SKILL.md, recording one use", async () => {
    const shipped = catalog.skills.get(NAME);
    expect(shipped).toBeDefined();
    expect(rowOf.orgA.sha).toBe(shipped?.manifestSha256);
    const { chatId, requests } = await chatTurn(s.ana, `Take notes ${call({ name: NAME })}`);
    const lines = blockLines(requests[0] as Json);
    const line = lines.find((l) => l.startsWith(`${NAME} — `));
    expect(line).toBeDefined();
    expect(line).toContain(shipped!.description.slice(0, 80));
    const outputs = toolOutputs(requests.at(-1) as Json);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toContain(`name: ${NAME}`);
    expect(outputs[0]).toContain("# Meeting notes");
    expect(await usesIn(chatId)).toEqual([
      expect.objectContaining({
        organization_id: s.orgA,
        skill_id: rowOf.orgA.id,
        version_id: rowOf.orgA.versionId,
        surface: "ai_chat",
        user_id: s.anaId,
      }),
    ]);
  });

  it("Mia, who did not install it, does not get it in her own chat", async () => {
    const { chatId, requests } = await chatTurn(s.mia, `Take notes ${call({ name: NAME })}`);
    expect(blockLines(requests[0] as Json).some((l) => l.startsWith(`${NAME} — `))).toBe(false);
    const outputs = toolOutputs(requests.at(-1) as Json);
    for (const out of outputs) expect(out).not.toContain("# Meeting notes");
    expect(await usesIn(chatId)).toEqual([]);
  });

  it("orgB: Leo's chat reads his own organization's catalog row, never organization A's", async () => {
    expect(rowOf.orgB.id).not.toBe(rowOf.orgA.id);
    const { chatId, requests } = await chatTurn(s.leo, `Take notes ${call({ name: NAME })}`);
    expect(blockLines(requests[0] as Json).some((l) => l.startsWith(`${NAME} — `))).toBe(true);
    const recorded = await usesIn(chatId);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      organization_id: s.orgB,
      skill_id: rowOf.orgB.id,
      version_id: rowOf.orgB.versionId,
    });
    const crossed = await s.su.query(
      "select count(*)::int as n from app.skill_uses where organization_id = $1 and skill_id = $2",
      [s.orgB, rowOf.orgA.id],
    );
    expect(crossed.rows[0].n).toBe(0);
  });
});
