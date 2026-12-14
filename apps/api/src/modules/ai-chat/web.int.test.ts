import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { type AiStack, seedPlan, startAiStack, withoutTitles } from "../../testing-ai";
import { type Json, ok, type Res } from "../../testing-sandbox";
import { useTestWeb } from "../../testing-web";
import { invite } from "../../testing-workzone";

let stack: AiStack, who: TestClient, db: pg.Client, uid: string;
const site = useTestWeb();
beforeAll(async () => {
  stack = await startAiStack({ env: site.env() });
  db = new pg.Client({ connectionString: stack.db.superuserUrl });
  await db.connect();
  const admin = new TestClient(stack.baseUrl);
  await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Alba",
      email: "alba@test.example",
      password: "another-long-password",
      orgName: "Research Lab",
    }) as Promise<Res>,
  );
  ({ client: who, userId: uid } = await invite(stack, admin, "member@example.test", "Clara", "standard"));
  await seedPlan(who);
}, 180_000);
afterAll(async () => {
  await db?.end();
  await stack?.stop();
});

async function chat(body: string, plan = false) {
  const model = plan
    ? { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" }
    : { backend: "mock", provider: "mock", modelId: "mock-1" };
  const created = await ok(
    who.request("POST", "/api/v1/ai-chats", {
      body,
      model,
      clientMessageId: randomUUID(),
      tools: { web: true },
    }) as Promise<Res>,
    201,
  );
  const id = created.generation.id as string;
  await expect
    .poll(
      async () => (await db.query("select status from app.ai_generations where id=$1", [id])).rows[0]?.status,
      { timeout: 20_000 },
    )
    .toBe("completed");
  const snapshot = await ok(who.request("GET", `/api/v1/ai-chats/${created.chat.id}`) as Promise<Res>);
  const answer = (snapshot.messages as Json[]).find((m) => m.id === created.assistantMessage.id)!;
  const records = (
    await db.query(
      "select requester_user_id from app.ai_usage_records where generation_id=$1 and kind='chat'",
      [id],
    )
  ).rows;
  expect(records).toEqual([{ requester_user_id: uid }]);
  const audit = await db.query(
    "select metadata from app.audit_events where action='ai_generation.web_used' and metadata->>'generationId'=$1",
    [id],
  );
  expect(JSON.stringify(audit.rows)).not.toMatch(/Clara|\.html|doc\.md|\/pages|zqcanary/iu);
  return answer.generation as Json;
}
it("a mock chat reuses ids in its own generation, with the shared search and reader", async () => {
  const generation = await chat(
    '[[call web_search {"queries":["Clara Campoamor zqcanary","Clara Campoamor"],"kind":"quick_fact"}]] [[call web_read {"targets":["S1"]}]]',
  );
  expect(generation).toMatchObject({
    webUsed: true,
    sourceDomains: ["127.0.0.1"],
    readSources: [{ domain: "127.0.0.1", outcome: "read" }],
  });
  expect(generation.readSources[0].href).toContain("clara-campoamor.html");
  const other = await chat('[[call web_read {"targets":["S1"]}]]');
  expect(other.readSources ?? []).toEqual([]);
}, 60_000);
it("keeps hosted search and the workspace reader together on a plan, with no AI chat browser fallback", async () => {
  const targets = [
    site.page(),
    new URL("js-only.html", site.page()).href,
    new URL("blocked-403", site.page()).href,
  ];
  const generation = await chat(`[[web ocw release]] [[call web_read ${JSON.stringify({ targets })}]]`, true);
  expect(generation.sourceDomains).toContain("example.com");
  expect(generation.readSources.map((r: Json) => r.outcome)).toEqual(["read", "needs_browser", "archived"]);
  const req = withoutTitles(stack.fake.requests("responses"))[0]?.body as Json;
  expect(req.tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "web_search" }),
      expect.objectContaining({ type: "function", name: "web_read" }),
    ]),
  );
}, 60_000);
it("the server switch also disables both plan tools and the new-chat button", async () => {
  stack.env.OCW_WEB_RESEARCH = "off";
  try {
    const list = await ok(who.request("GET", "/api/v1/ai-chat/models") as Promise<Res>);
    expect(list.tools.find((t: Json) => t.key === "web")).toMatchObject({
      available: false,
      reason: "web_research_off",
    });
    expect(list.models.every((m: Json) => m.caps.webSearch === "none")).toBe(true);
    const generation = await chat(
      `[[web ocw release]] [[call web_read ${JSON.stringify({ targets: [site.page()] })}]]`,
      true,
    );
    expect(generation.webUsed).toBe(false);
  } finally {
    stack.env.OCW_WEB_RESEARCH = "on";
  }
}, 60_000);
