import { describe, expect, it, vi } from "vitest";
import { FUTURE, planModel } from "../../../infra/fake-model/fake-models.mjs";
import type { AgentChannelSubscriptionModels, ModelsCheckEvent } from "./agent-channel-protocol.js";
import { createPlanModels, PLAN_MODELS_URL, planModelsOf } from "./plan-models.js";

const ORG = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a90";
const REQUEST = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a92";
const NOW = Date.parse("2026-12-30T06:00:00.000Z");
const HOUR = 3_600_000;
const event = (over: Partial<ModelsCheckEvent> = {}): ModelsCheckEvent =>
  ({
    type: "models.check.v1",
    organizationId: ORG,
    cellId: ORG,
    seq: 1,
    requestId: REQUEST,
    startBefore: new Date(NOW + HOUR).toISOString(),
    profileIds: [],
    clientVersion: "0.172.0",
    ...over,
  }) as ModelsCheckEvent;
const cred = (n: number, over: Record<string, unknown> = {}) => ({
  type: "oauth",
  provider: "openai",
  access: `test-access-${n}`,
  refresh: `test-refresh-${n}`,
  accountId: `acct-${n}`,
  expires: NOW + HOUR,
  ...over,
});

function setup(
  credentials: Record<string, Record<string, unknown>>,
  answer: (init: RequestInit, url: string) => Response | Promise<Response>,
) {
  const reports: AgentChannelSubscriptionModels[] = [];
  const lines: string[] = [];
  const log = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
  const fetchImpl = vi.fn(async (url: unknown, init: unknown) => answer(init as RequestInit, String(url)));
  const plan = createPlanModels({
    credentials: () => credentials,
    report: async (body) => void reports.push(body),
    log: log as never,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    now: () => NOW,
  });
  return { plan, reports, lines, fetchImpl };
}
const list = (models: unknown[]) => Response.json({ models });

describe("the ChatGPT plan's models", () => {
  it("asks with the stored sign-in and answers with what each model declares", async () => {
    const s = setup({ "openai:default": cred(1) }, () => Response.json(FUTURE.plan()));
    await s.plan.handle(event());
    expect(s.fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = s.fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${PLAN_MODELS_URL}?client_version=0.172.0`);
    expect(init.headers).toMatchObject({
      authorization: "Bearer test-access-1",
      "ChatGPT-Account-ID": "acct-1",
    });
    const [report] = s.reports;
    if (!report?.ok) throw new Error("no list");
    expect(report.models.map((m) => m.id)).not.toContain("gpt-7-internal");
    expect(report.models[0]).toEqual({
      id: "gpt-7-astra",
      label: "GPT-7-ASTRA",
      image: true,
      contextWindow: 400_000,
      efforts: ["low", "medium", "high"],
    });
    expect(report.models.find((m) => m.id === "gpt-7-blind")?.image).toBe(false);
    // Nothing of the sign-in is reported or logged.
    expect(JSON.stringify([s.reports, s.lines])).not.toMatch(/test-access|test-refresh|acct-/u);
  });

  it("offers only what every account has, and one that fails does not hide the others", async () => {
    const s = setup({ "openai:a": cred(1), "openai:b": cred(2), "openai:c": cred(3) }, (init) => {
      const { authorization } = init.headers as Record<string, string>;
      if (authorization?.endsWith("-1")) return list([planModel("gpt-7-astra"), planModel("gpt-6-astra")]);
      if (authorization?.endsWith("-2")) return list([planModel("gpt-6-astra")]);
      return new Response("no", { status: 503 });
    });
    await s.plan.handle(event());
    expect(s.reports).toEqual([expect.objectContaining({ ok: true })]);
    expect(s.reports[0]?.ok && s.reports[0].models.map((m) => m.id)).toEqual(["gpt-6-astra"]);
  });

  it.each([
    ["refused", () => new Response("", { status: 401 })],
    ["unreachable", () => new Response("", { status: 500 })],
    ["unreachable", () => Promise.reject(new Error("socket"))],
    ["bad_answer", () => new Response("<html>")],
    ["bad_answer", () => list([])],
    ["bad_answer", () => Response.json({ data: [] })],
  ] as const)("answers %s and never an empty list", async (error, answer) => {
    const s = setup({ "openai:default": cred(1) }, answer);
    await s.plan.handle(event());
    expect(s.reports).toEqual([{ requestId: REQUEST, ok: false, error }]);
  });

  it("asks nobody without a sign-in it may use", async () => {
    const s = setup(
      { "openai:old": cred(1, { expires: NOW - 1 }), "openai:other": cred(2), "anthropic:x": cred(3) },
      () => list([planModel("gpt-7-astra")]),
    );
    await s.plan.handle(event({ profileIds: ["openai:old"] }));
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect(s.reports).toEqual([{ requestId: REQUEST, ok: false, error: "no_credential" }]);
  });

  it("answers a question once, and never a late one", async () => {
    const s = setup({ "openai:default": cred(1) }, () => list([planModel("gpt-7-astra")]));
    await s.plan.handle(event());
    await s.plan.handle(event());
    await s.plan.handle(event({ requestId: ORG, startBefore: new Date(NOW - 1).toISOString() }));
    expect(s.reports).toHaveLength(1);
  });

  it("reads an entry with missing fields as unknown, not as no", () => {
    expect(planModelsOf({ models: [{ slug: "gpt-9" }, { slug: "" }, null] })).toEqual([
      { id: "gpt-9", label: null, image: null, contextWindow: null, efforts: null },
    ]);
  });
});
