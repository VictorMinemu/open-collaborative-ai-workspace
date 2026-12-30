import { describe, expect, it } from "vitest";
import {
  AgentChannelEventTypes,
  AgentChannelSubscriptionModels,
  type CellAgent,
  CellProvider,
  CellSubscription,
  ModelsCheckEvent,
} from "./agent-channel-protocol.js";
import {
  applyPlanToDraft,
  CHATGPT_PLAN_API,
  type MutableConfig,
  planReconcile,
  RENAMED_OPENAI_PROVIDER,
} from "./reconciler.js";

/**
 * ADR-0187: a model this OpenClaw does not ship is declared from what the API knows about it, so it works (and reads
 * images) the day it is released. The models it ships keep the exact entries they always had.
 */

const bot = (id: string, provider: "anthropic" | "openai" | "openai-codex", model: string): CellAgent => ({
  id,
  handle: `bot${id}`,
  displayName: `Bot ${id}`,
  avatarUrl: null,
  description: null,
  instructions: "",
  status: "provisioning",
  modelRef: `${provider}/${model}`,
  model: { provider, providerId: provider, id: model },
});

const CLAUDE: CellProvider = {
  id: "anthropic",
  kind: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
  apiKey: "test-key-anthropic",
  models: ["claude-sonnet-5-5", "claude-opus-6"],
  imageModels: ["claude-sonnet-5-5", "claude-opus-6"],
  modelInfo: [
    {
      id: "claude-opus-6",
      name: "Claude Opus 6",
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: true,
      efforts: ["low", "medium", "high"],
    },
  ],
};
const OPENAI: CellProvider = {
  id: "openai",
  kind: "openai",
  api: "openai-completions",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "test-key-openai",
  models: ["gpt-5", "gpt-7-sol", "gpt-7-blind"],
  imageModels: ["gpt-5", "gpt-7-sol"],
  modelInfo: ["gpt-7-sol", "gpt-7-blind"].map((id) => ({
    id,
    name: id,
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
    reasoning: true,
  })),
};
const PLAN: CellSubscription = {
  id: "openai-codex",
  kind: "openai-codex",
  runtimeProvider: "openai",
  models: ["gpt-6-astra", "gpt-7-astra"],
  account: { email: "owner@example.test" },
  modelInfo: [
    {
      id: "gpt-7-astra",
      name: "GPT-7 Astra",
      contextWindow: 400_000,
      maxOutputTokens: 128_000,
      reasoning: true,
      efforts: ["low", "medium", "high"],
      images: true,
    },
  ],
};
const ready = { readySubscriptions: new Set(["openai-codex"]) };

/** What OpenClaw shows back after the plan is written. */
function written(plan: ReturnType<typeof planReconcile>, before: MutableConfig = {}): MutableConfig {
  const draft = structuredClone(before);
  applyPlanToDraft(draft, plan);
  return draft;
}

describe("a model this OpenClaw does not ship", () => {
  it("Claude on a key: its limits, thinking as every later Claude, and images", () => {
    const { upsertProviders } = planReconcile({}, { agents: [], providers: [CLAUDE] });
    expect(upsertProviders.anthropic?.models).toEqual([
      { id: "claude-sonnet-5-5", name: "claude-sonnet-5-5", input: ["text", "image"] },
      {
        id: "claude-opus-6",
        name: "Claude Opus 6",
        input: ["text", "image"],
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        reasoning: true,
        params: { canonicalModelId: "claude-opus-5-5" },
      },
    ]);
  });

  it("GPT on a key: the Responses API for it alone; one that reads no images says so by silence", () => {
    const { upsertProviders } = planReconcile({}, { agents: [], providers: [OPENAI] });
    expect(upsertProviders.openai).toMatchObject({ api: "openai-completions" });
    expect(upsertProviders.openai?.models).toEqual([
      { id: "gpt-5", name: "gpt-5", input: ["text", "image"] },
      expect.objectContaining({ id: "gpt-7-sol", input: ["text", "image"], api: "openai-responses" }),
      expect.not.objectContaining({ input: expect.anything() }),
    ]);
  });

  it("GPT on the ChatGPT plan: only the unknown ones are declared, on the plan's own address and sign-in", () => {
    const plan = planReconcile(
      {},
      { agents: [bot("c", "openai-codex", "gpt-7-astra")], providers: [], subscriptions: [PLAN] },
      ready,
    );
    expect(plan.upsertProviders.openai).toEqual({
      baseUrl: "https://chatgpt.com/backend-api/codex",
      api: CHATGPT_PLAN_API,
      auth: "oauth",
      apiKey: undefined,
      models: [
        {
          id: "gpt-7-astra",
          name: "GPT-7 Astra",
          input: ["text", "image"],
          contextWindow: 400_000,
          maxTokens: 128_000,
          reasoning: true,
          compat: { supportsReasoningEffort: true, supportedReasoningEfforts: ["low", "medium", "high"] },
        },
      ],
    });
    expect(plan.upsertAgents["ocw-c"]?.model).toEqual({ primary: "openai/gpt-7-astra", fallbacks: [] });
    expect(plan.results).toEqual([{ agentId: "c", status: "ready" }]);
  });

  it("the plan's and the key's models live side by side", () => {
    const plan = planReconcile(
      {},
      {
        agents: [bot("k", "openai", "gpt-7-sol"), bot("c", "openai-codex", "gpt-7-astra")],
        providers: [OPENAI],
        subscriptions: [PLAN],
      },
      ready,
    );
    expect(Object.keys(plan.upsertProviders).sort()).toEqual(["openai", RENAMED_OPENAI_PROVIDER].sort());
    expect(plan.upsertProviders.openai?.api).toBe(CHATGPT_PLAN_API);
    expect(plan.removeProviders).toEqual([]);
    expect(plan.upsertAgents["ocw-k"]?.model).toMatchObject({
      primary: `${RENAMED_OPENAI_PROVIDER}/gpt-7-sol`,
    });
  });
});

describe("the second time nothing changes, and a change is seen", () => {
  const cell = { agents: [], providers: [CLAUDE, OPENAI], subscriptions: [PLAN] };
  const config = written(planReconcile({}, cell, ready));
  const view = {
    providers: Object.fromEntries(
      Object.entries(config.models?.providers ?? {}).map(([id, p]) => [
        id,
        // OpenClaw's own view fills in what it was not told.
        {
          ...p,
          models: (p.models as object[]).map((m) => ({
            cost: { input: 0, output: 0 },
            input: ["text"],
            ...m,
          })),
        },
      ]),
    ),
  };

  it("is a no-op when it is already so", () => {
    const again = planReconcile(view, cell, ready);
    expect(again.upsertProviders).toEqual({});
    expect(again.removeProviders).toEqual([]);
  });

  it("a declared limit that changes is written again, and nothing else", () => {
    const info = CLAUDE.modelInfo?.map((m) => ({ ...m, contextWindow: 2_000_000 }));
    const next = planReconcile(view, { ...cell, providers: [{ ...CLAUDE, modelInfo: info }, OPENAI] }, ready);
    expect(Object.keys(next.upsertProviders)).toEqual(["anthropic"]);
  });

  it("the plan's entry goes with the sign-in, or with its last unknown model", () => {
    const { modelInfo: _, ...known } = PLAN;
    expect(planReconcile(view, { ...cell, subscriptions: [known] }, ready).removeProviders).toEqual([
      "openai",
    ]);
    // Signed out: the key's models take their id back, and nothing of the plan stays in the entry.
    const back = planReconcile(view, { agents: [], providers: [OPENAI], subscriptions: [] });
    expect(back.removeProviders).toEqual([RENAMED_OPENAI_PROVIDER]);
    const draft = written(back, { models: { providers: structuredClone(view.providers) } } as MutableConfig);
    const entry = draft.models?.providers?.openai as Record<string, unknown>;
    expect(entry.api).toBe("openai-completions");
    expect(entry.auth).toBeUndefined();
    expect((entry.models as { id: string }[]).map((m) => m.id)).toEqual(OPENAI.models);
  });
});

describe("the wire", () => {
  const ORG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a90";
  const question = {
    type: "models.check.v1",
    organizationId: ORG,
    cellId: ORG,
    seq: 4,
    requestId: "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a92",
    startBefore: "2026-12-30T12:00:00.000Z",
    profileIds: [],
    clientVersion: "0.172.0",
  };
  const answers = [
    { requestId: question.requestId, ok: false, error: "refused" },
    {
      requestId: question.requestId,
      ok: true,
      models: [{ id: "gpt-7-astra", label: null, image: null, contextWindow: null, efforts: null }],
    },
  ];
  type Schema = { safeParse: (v: unknown) => { success: boolean; data?: unknown } };
  const contract = async () =>
    (await import(
      new URL("../../../packages/contracts/src/agent-channel.ts", import.meta.url).href
    )) as Record<string, Schema> & { AgentChannelEventTypes: Record<string, string> };

  it("reads the same here and in the contract", async () => {
    const c = await contract();
    expect(AgentChannelEventTypes.modelsCheck).toBe(c.AgentChannelEventTypes.modelsCheck);
    expect(ModelsCheckEvent.parse(question)).toEqual(c.ModelsCheckEvent?.safeParse(question).data);
    for (const answer of answers)
      expect(AgentChannelSubscriptionModels.parse(answer)).toEqual(
        c.AgentChannelSubscriptionModels?.safeParse(answer).data,
      );
    expect(CellProvider.parse(CLAUDE)).toEqual(c.CellProvider?.safeParse(CLAUDE).data);
    expect(CellSubscription.parse(PLAN)).toEqual(c.CellSubscription?.safeParse(PLAN).data);
  });

  it("a description this version cannot read never breaks the provider", () => {
    expect(CellProvider.parse({ ...CLAUDE, modelInfo: "all" }).models).toEqual(CLAUDE.models);
  });
});
