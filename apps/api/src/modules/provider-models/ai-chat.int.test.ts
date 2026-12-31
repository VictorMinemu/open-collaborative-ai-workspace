import { randomUUID } from "node:crypto";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planModel } from "../../../../../infra/fake-model/fake-models.mjs";
import { TEST_SETUP_TOKEN, TestClient } from "../../testing";
import { type AiStack, seedPlan, startAiStack, withoutTitles } from "../../testing-ai";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { invite } from "../../testing-workzone";
import { modelCheckPorts } from "../agent";
import { checkOrganization } from "./check";

/**
 * ADR-0187 in AI chats: a model nobody here has heard of is offered and receives the picture itself, on the company's
 * key and on a member's own ChatGPT plan; one that says it reads none is refused before anything is sent.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;
type Answer = Promise<{ status: number; body: Record<string, unknown> | null }>;

let storage: TestStorage;
let stack: AiStack;
let su: pg.Client;
let sam: TestClient;

async function ok(res: Answer, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}
const orgKey = (provider: string, modelId: string) => ({ backend: "org_key", provider, modelId });
const plan = (modelId: string) => ({ backend: "chatgpt_plan", provider: "openai", modelId });

async function sendPicture(model: Json) {
  const chat = await ok(sam.request("POST", "/api/v1/ai-chats/drafts", {}), 201);
  const bytes = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#2878c8" } })
    .png()
    .toBuffer();
  const id = await uploadAttachment(sam, chat.id, { name: "photo.png", type: "image/png", bytes });
  stack.fake.reset();
  const body = { clientMessageId: `cm-${randomUUID()}`, body: "what is this?", model, attachmentIds: [id] };
  return sam.request("POST", `/api/v1/ai-chats/${chat.id}/messages`, body);
}

async function answered(res: { status: number; body: Record<string, unknown> | null }) {
  const { generation } = await ok(Promise.resolve(res), 201);
  for (const until = Date.now() + 15_000; Date.now() < until; await new Promise((r) => setTimeout(r, 50))) {
    const [g] = (
      await su.query("select status, error_code from app.ai_generations where id = $1", [generation.id])
    ).rows;
    if (g.status !== "running") return g;
  }
  throw new Error("still running");
}

beforeAll(async () => {
  storage = await startTestStorage();
  stack = await startAiStack({
    env: { ...storage.env, OCW_EGRESS_TEST_HOSTS: "fake-models=127.0.0.1", OCW_MODEL_CATALOG_URL: "off" },
  });
  su = new pg.Client({ connectionString: stack.db.superuserUrl });
  await su.connect();
  const admin = new TestClient(stack.baseUrl);
  const setup = await ok(
    admin.request("POST", "/api/v1/setup", {
      token: TEST_SETUP_TOKEN,
      name: "Admin",
      email: "admin@example.test",
      password: "correct-horse-battery",
      orgName: "Example",
    }),
  );
  ({ client: sam } = await invite(stack, admin, "sam@example.test", "Sam Rivera", "standard"));
  await fetch(`${stack.fake.baseUrl}/__fake/model-lists`, {
    method: "POST",
    body: JSON.stringify({
      key: "plan",
      body: { models: [planModel("gpt-7-astra"), planModel("gpt-7-blind", { input_modalities: ["text"] })] },
    }),
  });
  await seedPlan(sam);
  const port = new URL(stack.fake.baseUrl).port;
  for (const [provider, path, allowedModels] of [
    ["anthropic", "", ["claude-sonnet-5-5", "claude-opus-5-5"]],
    ["openai", "/v1", ["gpt-5", "gpt-6.2-sol"]],
  ] as const) {
    await ok(
      admin.request("POST", "/api/v1/model-providers", {
        provider,
        apiKey: `test-${provider}-future-models`,
        baseUrl: `http://fake-models:${port}${path}`,
        allowedModels,
      }),
    );
  }
  await checkOrganization(stack.built.core, modelCheckPorts, setup.organization.id);
  // The check goes through the egress guard, by a test name; the gateway calls loopback itself.
  await su.query("update app.model_providers set base_url = replace(base_url, 'fake-models', '127.0.0.1')");
}, 240_000);

afterAll(async () => {
  try {
    await su?.end();
    await stack?.stop();
  } finally {
    await storage?.stop();
  }
});

describe("a model released today, in an AI chat", () => {
  it("is offered, and says it reads images, with no catalogue to ask", async () => {
    const { models } = await ok(sam.request("GET", "/api/v1/ai-chat/models"));
    const caps = (id: string) => models.find((m: Json) => m.ref.modelId === id)?.caps;
    for (const id of ["claude-opus-6", "gpt-7.1-sol", "gpt-7-astra"])
      expect(caps(id), id).toMatchObject({ vision: true });
    for (const id of ["claude-textonly-1", "gpt-7-blind"])
      expect(caps(id), id).toMatchObject({ vision: false });
  });

  it.each([
    ["Claude on the company's key", orgKey("anthropic", "claude-opus-6"), "anthropic", '"type":"image"'],
    ["GPT on the company's key", orgKey("openai", "gpt-7.1-sol"), "responses", '"type":"input_image"'],
    ["GPT on the member's plan", plan("gpt-7-astra"), "responses", '"type":"input_image"'],
  ] as const)("%s receives the picture", async (_, model, kind, part) => {
    expect(await answered(await sendPicture(model))).toMatchObject({ status: "completed", error_code: null });
    const calls = withoutTitles(stack.fake.requests(kind));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body?.model).toBe(model.modelId);
    expect(JSON.stringify(calls[0]?.body)).toContain(part);
  });

  it.each([orgKey("anthropic", "claude-textonly-1"), plan("gpt-7-blind")])(
    "one that says it reads none is refused with the reason, and nothing is sent ($modelId)",
    async (model) => {
      const res = await sendPicture(model);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toMatch(/attachment_not_supported.*can't read images/u);
      expect(withoutTitles(stack.fake.requests("responses"))).toEqual([]);
      expect(stack.fake.requests("anthropic")).toEqual([]);
    },
  );
});
