import type { LanguageModel } from "ai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_SETUP_TOKEN, TestClient } from "../../../testing";
import { type AiStack, startAiStack, withoutTitles } from "../../../testing-ai";
import { invite } from "../../../testing-workzone";
import { createModelGateway } from "..";

/**
 * 07.27-07 (D-56, C-15): does a function tool round-trip on the ChatGPT-plan backend? The AI chat Skills block offers
 * one server-side `read_skill` tool; this proves, against the fake ChatGPT Responses backend, that the plan model the
 * gateway builds (the member's own credential, `store: false`, instructions as a developer item) sends a declared
 * function tool, parses the backend's `function_call` into a tool call, and sends the tool's result back as a
 * `function_call_output`. Real PostgreSQL + Redis, the in-process fake for the plan and SIWC.
 *
 * `streamText` / `generateText` stay in the run loop (ai-chat/guard.test.ts): the test drives the resolved provider
 * model's `doStream` directly, with the provider-level prompt and tool shapes. It asserts on request bodies only,
 * never on a header carrying a token, and prints nothing.
 */

// biome-ignore lint/suspicious/noExplicitAny: loose JSON access keeps the assertions readable
type Json = Record<string, any>;

/** The provider-level model the plan backend resolves to (`provider.responses(modelId)` is a v4 model). */
type ProviderModel = Extract<LanguageModel, { specificationVersion: "v4" }>;
type CallOptions = Parameters<ProviderModel["doStream"]>[0];
type StreamPart =
  Awaited<ReturnType<ProviderModel["doStream"]>>["stream"] extends ReadableStream<infer P> ? P : never;

const PLAN_MODEL = { backend: "chatgpt_plan", provider: "openai", modelId: "gpt-6-astra" } as const;
const CANARY_ARGS = { name: "ocw-canary" };
const DIRECTIVE = `[[call read_skill ${JSON.stringify(CANARY_ARGS)}]]`;
const SKILL_BODY = "canary body";

/** The `read_skill` declaration plan 15 offers (`{ name, file?, offset? }`). */
const READ_SKILL: NonNullable<CallOptions["tools"]>[number] = {
  type: "function",
  name: "read_skill",
  description: "Read a skill's SKILL.md, or one of its files, by the skill's name.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      file: { type: "string" },
      offset: { type: "number" },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

let stack: AiStack;
let admin: TestClient;
let sam: TestClient;
let samId: string;
let organizationId: string;

async function ok(res: Promise<{ status: number; body: Record<string, unknown> | null }>, status = 200) {
  const r = await res;
  if (r.status !== status) throw new Error(`expected ${status}, got ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as Json;
}

/** Signs `as` in through the 05-05 flow against the fake SIWC server (start → authorize → complete). */
async function connectPlan(as: TestClient): Promise<Json> {
  const start = await ok(as.request("POST", "/api/v1/me/model-credentials/chatgpt/start", {}));
  const res = await fetch(start.authorizeUrl, { redirect: "manual" });
  return ok(
    as.request("POST", "/api/v1/me/model-credentials/chatgpt/complete", {
      flowId: start.flowId,
      redirectUrl: res.headers.get("location") ?? "",
    }),
  );
}

/** Sam's plan model and its call options, resolved by the gateway inside Sam's tenant context. */
async function resolveAsSam(): Promise<{
  model: ProviderModel;
  providerOptions: CallOptions["providerOptions"];
}> {
  const gateway = createModelGateway(stack.built.core);
  const resolved = await stack.built.core.db.withTenant({ organizationId, userId: samId }, (tx) =>
    gateway.resolve(tx, PLAN_MODEL, samId),
  );
  const model = resolved.model;
  if (typeof model === "string" || model.specificationVersion !== "v4") {
    throw new Error("the plan backend did not resolve to a provider-level v4 model");
  }
  return { model, providerOptions: resolved.providerOptions };
}

/** Every part of one `doStream` call. */
async function streamParts(model: ProviderModel, options: CallOptions): Promise<StreamPart[]> {
  const { stream } = await model.doStream(options);
  const parts: StreamPart[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

const userTurn: CallOptions["prompt"][number] = {
  role: "user",
  content: [{ type: "text", text: DIRECTIVE }],
};

beforeAll(async () => {
  stack = await startAiStack();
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
  organizationId = setup.organization.id;
  ({ client: sam, userId: samId } = await invite(stack, admin, "sam@example.test", "Sam Rivera", "standard"));
  expect((await connectPlan(sam)).state).toBe("connected");
});

afterAll(async () => {
  await stack?.stop();
});

describe("a function tool on the ChatGPT-plan backend (07.27-07, D-56)", () => {
  it("a function tool declared in a ChatGPT-plan request reaches the fake Responses backend and its [[call read_skill {...}]] function_call item round-trips into the tool result", async () => {
    const { model, providerOptions } = await resolveAsSam();
    stack.fake.reset();

    // Step 1: the request declares read_skill; the backend answers with one function_call item.
    const first = await streamParts(model, { prompt: [userTurn], tools: [READ_SKILL], providerOptions });
    expect(first.filter((p) => p.type === "error")).toEqual([]);
    const sent = withoutTitles(stack.fake.requests("responses"));
    expect(sent).toHaveLength(1);
    const body1 = sent[0]?.body as Json;
    expect(body1.store).toBe(false);
    expect(body1.tools).toContainEqual(expect.objectContaining({ type: "function", name: "read_skill" }));
    const call = first.find((p) => p.type === "tool-call");
    // A plan backend that stripped or refused the tool fails here, never silently (D-56's negative answer).
    expect(call, "no tool-call part came back from the plan backend").toBeDefined();
    if (call?.type !== "tool-call") throw new Error("unreachable");
    expect(call.toolName).toBe("read_skill");
    expect(JSON.parse(call.input)).toEqual(CANARY_ARGS);
    expect(first.find((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "tool-calls" } });

    // Step 2: the assistant's tool call and the tool's result go back; the backend answers with text.
    const second = await streamParts(model, {
      prompt: [
        userTurn,
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: call.toolCallId, toolName: "read_skill", input: CANARY_ARGS },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: call.toolCallId,
              toolName: "read_skill",
              output: { type: "text", value: SKILL_BODY },
            },
          ],
        },
      ],
      tools: [READ_SKILL],
      providerOptions,
    });
    expect(second.filter((p) => p.type === "error")).toEqual([]);
    const sent2 = withoutTitles(stack.fake.requests("responses"));
    expect(sent2).toHaveLength(2);
    const input2 = ((sent2[1]?.body ?? {}) as Json).input as Json[];
    expect(input2).toContainEqual(
      expect.objectContaining({ type: "function_call", call_id: call.toolCallId, name: "read_skill" }),
    );
    expect(input2).toContainEqual(
      expect.objectContaining({ type: "function_call_output", call_id: call.toolCallId, output: SKILL_BODY }),
    );
    const text = second
      .filter((p) => p.type === "text-delta")
      .map((p) => (p.type === "text-delta" ? p.delta : ""))
      .join("");
    expect(text).toContain(`Tool read_skill said: ${SKILL_BODY}`);
    expect(second.some((p) => p.type === "tool-call")).toBe(false);
    expect(second.find((p) => p.type === "finish")).toMatchObject({ finishReason: { unified: "stop" } });
  });
});
