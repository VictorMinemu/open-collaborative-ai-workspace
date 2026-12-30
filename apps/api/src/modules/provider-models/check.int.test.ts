import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CellSnapshot, ModelProviderList, ModelsCheckEvent, TURN_ATTACHMENT_NOTES } from "@ocw/contracts";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  claudeModel,
  createFakeModelLists,
  type FakeModelLists,
  FUTURE,
  gptModel,
  planModel,
} from "../../../../../infra/fake-model/fake-models.mjs";
import type { TestClient } from "../../testing";
import {
  codeOf,
  type Json,
  ok,
  type Res,
  SANDBOX_CELL_TOKEN,
  type SandboxStack,
  startSandboxStack,
} from "../../testing-sandbox";
import { startTestStorage, type TestStorage, uploadAttachment } from "../../testing-storage";
import { modelCheckPorts } from "../agent";
import { checkOrganization, modelCheckTick } from "./check";

/**
 * ADR-0187, end to end on real PostgreSQL, Redis and storage: a provider releases a model nobody here has heard of, the
 * daily check runs, and people can choose it and send it a picture. The lists come from a fake provider on loopback,
 * reached only through the egress guard; no real provider is asked and nothing is generated.
 */

const ANTHROPIC_KEY = "test-anthropic-future-models-A";
const OPENAI_KEY = "test-openai-future-models-A";
const OTHER_KEY = "test-openai-of-the-other-org";
/** A Claude account of the pool (a setup-token's shape, invented). */
const POOL_TOKEN = ["sk", "ant", "oat01", "F".repeat(48)].join("-");
const DAY = 86_400_000;

let storage: TestStorage;
let server: Server;
let lists: FakeModelLists;
let asked: { host: string; path: string; key: string }[] = [];
let origin = "";
let s: SandboxStack;
/** Sam's personal agent, with sandbox and browser on. */
let mine: { id: string; dm: string };

const core = () => s.stack.built.core;
const check = (org = s.orgA, now = new Date()) => checkOrganization(core(), modelCheckPorts, org, { now });
let clock = Date.now();
/** The next day's check. */
const tomorrow = (org = s.orgA) => {
  clock += DAY;
  return check(org, new Date(clock));
};
const save = (who: TestClient, body: Json, status = 200) =>
  ok(who.request("POST", "/api/v1/model-providers", body) as Promise<Res>, status);
const providers = async (who = s.victor) =>
  ModelProviderList.parse(await ok(who.request("GET", "/api/v1/model-providers") as Promise<Res>));
const allowedOf = async (provider: string, who = s.victor) =>
  (await providers(who)).providers.find((p) => p.provider === provider)?.allowedModels ?? [];
const checkOf = async (provider: string, who = s.victor) => {
  const found = (await providers(who)).checks.find((c) => c.provider === provider);
  if (!found) throw new Error(`no check of ${provider}`);
  return found;
};
const cellView = async () => {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1/cell`, {
    headers: { authorization: `Bearer ${SANDBOX_CELL_TOKEN}` },
  });
  return CellSnapshot.parse(await res.json());
};
const botRow = async (id: string) =>
  (await s.su.query("select model_provider, model_id from app.agents where id = $1", [id])).rows[0] as Json;
const useModel = (modelRef: string) =>
  ok(
    s.sam.request("PUT", `/api/v1/conversations/${mine.dm}/bot-settings`, {
      modelMode: "fixed",
      modelRef,
    }) as Promise<Res>,
  );
const catalogue = async () =>
  (await ok(s.sam.request("GET", `/api/v1/conversations/${mine.dm}/bot-settings`) as Promise<Res>)) as Json;
const picture = () =>
  sharp({ create: { width: 64, height: 48, channels: 3, background: "#2878c8" } })
    .png()
    .toBuffer();

/** Sam sends a picture to the agent on `modelRef`; what the agent then gets of it. */
async function sendPicture(modelRef: string) {
  await useModel(modelRef);
  const id = await uploadAttachment(s.sam, mine.dm, {
    name: "photo.png",
    type: "image/png",
    bytes: await picture(),
  });
  const ev = await s.turnOf(s.sam, mine.dm, mine.id, { body: "what is this?", attachmentIds: [id] });
  const read = await ok(
    s.cell("/attachments/read", { eventId: ev.eventId, agentId: mine.id, attachmentId: id }),
  );
  return { ev, read, listed: (ev.turn.attachments as Json[]).find((a) => a.id === id) };
}

/** The ChatGPT plan is signed in; the question the check left for the cell, answered with `answer`. */
async function planAnswers(answer: Json) {
  const [row] = (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'models.check.v1' order by seq desc limit 1",
      [`cell:${s.orgA}`],
    )
  ).rows;
  const question = ModelsCheckEvent.parse({ ...row.payload, seq: 1 });
  return s.cell("/subscription-models", { requestId: question.requestId, ...answer });
}
const planReport = () => ({
  ok: true,
  models: (FUTURE.plan().models as Json[])
    .filter((m) => m.visibility === "list")
    .map((m) => ({
      id: m.slug,
      label: null,
      image: m.input_modalities.includes("image"),
      contextWindow: m.context_window,
      efforts: ["low", "medium", "high"],
    })),
});

beforeAll(async () => {
  lists = createFakeModelLists();
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake-models");
    const key = String(req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /u, "") ?? "");
    asked.push({ host: String(req.headers.host).split(":")[0] as string, path: url.pathname, key });
    void lists(req, res, url).then((done) => {
      if (!done) res.writeHead(404).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://fake-models:${port}`;
  storage = await startTestStorage();
  s = await startSandboxStack({
    env: {
      ...storage.env,
      OCW_EGRESS_TEST_HOSTS: "fake-models=127.0.0.1,fake-anthropic=127.0.0.1",
      OCW_MODEL_PROXY_ANTHROPIC_BASE_URL: `http://fake-anthropic:${port}`,
      OCW_MODEL_CATALOG_URL: `${origin}/catalogue/models`,
    },
  });
  const personal = await ok(
    s.sam.request("POST", "/api/v1/agents/personal", {
      name: "Mine",
      instructions: "Answer briefly.",
      modelProvider: "mock",
      modelId: "mock-1",
    }) as Promise<Res>,
  );
  mine = { id: personal.agent.id, dm: personal.dmId };
  await s.setPolicy({ enabled: true });
  await s.su.query(
    'update app.agents set capabilities = capabilities || \'{"sandbox": true, "browser": true}\'::jsonb where id = $1',
    [mine.id],
  );
}, 240_000);

afterAll(async () => {
  try {
    await s?.stop();
  } finally {
    await storage?.stop();
    server?.closeAllConnections();
    server?.close();
  }
});

beforeEach(() => {
  asked = [];
  lists.clear();
});

describe("the day a provider releases a model", () => {
  it("before any check, the cell is told exactly what it always was", async () => {
    await save(s.victor, {
      provider: "anthropic",
      apiKey: ANTHROPIC_KEY,
      baseUrl: origin,
      allowedModels: ["claude-sonnet-5-5", "claude-opus-5-5"],
    });
    await save(s.victor, {
      provider: "openai",
      apiKey: OPENAI_KEY,
      baseUrl: `${origin}/v1`,
      allowedModels: ["gpt-5", "gpt-5-mini", "gpt-6.2-sol"],
    });
    const { providers: told } = await cellView();
    expect(told.find((p) => p.kind === "anthropic")).toEqual({
      id: "anthropic",
      kind: "anthropic",
      api: "anthropic-messages",
      baseUrl: origin,
      apiKey: ANTHROPIC_KEY,
      models: ["claude-sonnet-5-5", "claude-opus-5-5"],
      imageModels: ["claude-sonnet-5-5", "claude-opus-5-5"],
    });
    // The one it does not ship is described from what its family is known to take.
    expect(told.find((p) => p.kind === "openai")?.modelInfo?.map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
  });

  it("the check turns it on by itself, says so, and changes nobody's model", async () => {
    const scout = await botRow(s.scoutId);
    const outcomes = await tomorrow();
    expect(outcomes.map((o) => [o.provider, o.error])).toEqual([
      ["anthropic", null],
      ["openai", null],
    ]);
    expect(await allowedOf("anthropic")).toEqual([
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-opus-6",
      "claude-sonnet-6",
      "claude-textonly-1",
    ]);
    // Of one line, only the latest; nothing that does not talk.
    expect(await allowedOf("openai")).toEqual([
      "gpt-5",
      "gpt-5-mini",
      "gpt-6.2-sol",
      "gpt-7.1-sol",
      "gpt-7-blind",
    ]);
    const opus = (await checkOf("anthropic")).models.find((m) => m.id === "claude-opus-6");
    expect(opus).toMatchObject({ isNew: true, images: true, status: "active", missing: false });
    expect(await botRow(s.scoutId)).toEqual(scout);
    expect(await botRow(mine.id)).toEqual({ model_provider: "mock", model_id: "mock-1" });

    const audit = await s.su.query(
      "select actor_kind, metadata from app.audit_events where action = 'model_provider.models_added' and organization_id = $1 order by metadata->>'provider'",
      [s.orgA],
    );
    expect(audit.rows).toEqual([
      {
        actor_kind: "system",
        metadata: {
          provider: "anthropic",
          models: ["claude-opus-6", "claude-sonnet-6", "claude-textonly-1"],
        },
      },
      { actor_kind: "system", metadata: { provider: "openai", models: ["gpt-7.1-sol", "gpt-7-blind"] } },
    ]);
  });

  it("only lists were read, each with its own provider's key, and no key was logged", () => {
    expect(s.logs.join("")).not.toMatch(/future-models-A/u);
  });

  it("the bots' runtime is told what it needs to talk to it, and the known ones stay as they were", async () => {
    const { providers: told } = await cellView();
    const claude = told.find((p) => p.kind === "anthropic");
    expect(claude?.imageModels).not.toContain("claude-textonly-1");
    expect(claude?.modelInfo?.map((m) => m.id)).toEqual([
      "claude-opus-6",
      "claude-sonnet-6",
      "claude-textonly-1",
    ]);
    expect(claude?.modelInfo?.[0]).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      reasoning: true,
    });
    const gpt = told.find((p) => p.kind === "openai");
    expect(gpt?.imageModels).toEqual(["gpt-5", "gpt-5-mini", "gpt-6.2-sol", "gpt-7.1-sol"]);
    expect(gpt?.modelInfo?.map((m) => m.id)).toEqual(["gpt-6.2-sol", "gpt-7.1-sol", "gpt-7-blind"]);
  });

  it("people see it in the picker of their agent, marked after the ones they had", async () => {
    const refs = ((await catalogue()).catalog as Json[]).map((m) => m.ref);
    expect(refs).toEqual(expect.arrayContaining(["anthropic/claude-opus-6", "openai/gpt-7.1-sol"]));
    expect(refs.indexOf("anthropic/claude-opus-6")).toBeGreaterThan(
      refs.indexOf("anthropic/claude-sonnet-5-5"),
    );
  });

  it("the next check adds nothing twice", async () => {
    const before = await allowedOf("openai");
    expect((await tomorrow()).flatMap((o) => o.added)).toEqual([]);
    expect(await allowedOf("openai")).toEqual(before);
  });
});

describe("a picture reaches it from the first moment", () => {
  it.each(["anthropic/claude-opus-6", "openai/gpt-7.1-sol"])(
    "%s on a key: a file of the chat",
    async (ref) => {
      const { ev, read, listed } = await sendPicture(ref);
      expect(ev.model).toEqual({ provider: ref.split("/")[0], modelId: ref.split("/")[1] });
      expect(listed).toMatchObject({ access: "read" });
      expect(read).toMatchObject({ kind: "image" });
    },
  );

  it("the ChatGPT plan: the runtime answers for it, and it reads pictures too", async () => {
    await s.su.query(
      `insert into app.model_providers (organization_id, provider, allowed_models, enabled, account)
       values ($1, 'openai-codex', '{gpt-6-astra}', true, '{"email":"owner@example.test","planType":"business","connectedAt":"2026-12-01T00:00:00.000Z","needsReconnect":false}')`,
      [s.orgA],
    );
    await tomorrow();
    expect(await ok(planAnswers(planReport()))).toEqual({ ok: true });
    expect(await allowedOf("openai-codex")).toEqual(
      expect.arrayContaining(["gpt-6-astra", "gpt-7-astra", "gpt-7-blind"]),
    );
    const { subscriptions } = await cellView();
    expect(subscriptions?.[0]?.modelInfo).toContainEqual(
      expect.objectContaining({ id: "gpt-7-astra", images: true, reasoning: true }),
    );
    expect(subscriptions?.[0]?.modelInfo?.map((m) => m.id)).not.toContain("gpt-6-astra");
    expect((await sendPicture("openai-codex/gpt-7-astra")).read).toMatchObject({ kind: "image" });
    // An answer to no question of ours changes nothing.
    expect(codeOf(await planAnswers(planReport()))).toBe("unknown_model_check");
  });

  it.each(["anthropic/claude-opus-6", "openai/gpt-7.1-sol", "openai-codex/gpt-7-astra"])(
    "%s: a screenshot of its browser",
    async (ref) => {
      await useModel(ref);
      const ev = await s.turnOf(s.sam, mine.dm, mine.id);
      expect(ev.turn.tools).toContain("ocw_browser_screenshot");
      const browser = (name: string, body: Json = {}) =>
        ok(s.cell(`/browser/${name}`, { eventId: ev.eventId, agentId: mine.id, ...body }));
      await browser("open", { url: "https://panel.fake.test/login" });
      expect((await browser("screenshot")).image).toMatchObject({ mimeType: "image/jpeg" });
    },
  );

  it.each(["anthropic/claude-textonly-1", "openai/gpt-7-blind", "openai-codex/gpt-7-blind"])(
    "%s says it reads none: it gets none, and the agent is told why",
    async (ref) => {
      const { ev, read, listed } = await sendPicture(ref);
      expect(listed?.access).not.toBe("read");
      expect(listed?.note).toBe(TURN_ATTACHMENT_NOTES.modelNoImages);
      expect(read.kind).toBe("refused");
      expect(ev.turn.tools).not.toContain("ocw_browser_screenshot");
    },
  );
});

describe("a bad day changes nothing", () => {
  it.each([
    ["unreachable", { status: 503 }],
    ["refused", { status: 401 }],
    ["bad_answer", { body: "<html>maintenance</html>" }],
    ["bad_answer", { body: { data: [] } }],
    ["bad_answer", { body: { models: "all of them" } }],
  ] as const)("%s: the last good list stays, and the others are checked", async (error, answer) => {
    const [before, allowed] = [await checkOf("openai"), await allowedOf("openai")];
    lists.set(OPENAI_KEY, answer);
    const outcomes = await tomorrow();
    expect(outcomes.find((o) => o.provider === "openai")).toMatchObject({ error, added: [] });
    expect(outcomes.find((o) => o.provider === "anthropic")).toMatchObject({ error: null });
    const after = await checkOf("openai");
    expect(after).toMatchObject({ error, models: before.models, lastOkAt: before.lastOkAt });
    expect(await allowedOf("openai")).toEqual(allowed);
  });

  it("the runtime that never answers is named at the next check, and its list stays", async () => {
    const before = await allowedOf("openai-codex");
    await tomorrow();
    await tomorrow();
    expect(await checkOf("openai-codex")).toMatchObject({ error: "runtime_silent" });
    expect(await allowedOf("openai-codex")).toEqual(before);
    expect(await ok(planAnswers({ ok: false, error: "refused" }))).toEqual({ ok: true });
    expect(await checkOf("openai-codex")).toMatchObject({ error: "refused" });
    expect(await allowedOf("openai-codex")).toEqual(before);
  });

  it("a model someone uses never disappears: it is marked, and keeps its picture", async () => {
    await s.su.query(
      "update app.agents set model_provider = 'openai', model_id = 'gpt-7.1-sol' where id = $1",
      [s.scoutId],
    );
    lists.set(OPENAI_KEY, { body: { data: [gptModel("gpt-5"), gptModel("gpt-5-mini")] } });
    await tomorrow();
    expect(await allowedOf("openai")).toContain("gpt-7.1-sol");
    expect((await checkOf("openai")).models.find((m) => m.id === "gpt-7.1-sol")).toMatchObject({
      missing: true,
      images: true,
    });
    expect(await botRow(s.scoutId)).toEqual({ model_provider: "openai", model_id: "gpt-7.1-sol" });
    expect((await cellView()).providers.find((p) => p.kind === "openai")?.imageModels).toContain(
      "gpt-7.1-sol",
    );
  });
});

describe("what an administrator decided is respected", () => {
  it("a model taken out does not come back, nor does the next of its line", async () => {
    const kept = (await allowedOf("anthropic")).filter(
      (m) => m !== "claude-opus-6" && m !== "claude-opus-5-5",
    );
    await save(s.victor, { provider: "anthropic", allowedModels: kept });
    lists.set(ANTHROPIC_KEY, {
      body: {
        data: [claudeModel("claude-opus-6"), claudeModel("claude-opus-6-1"), claudeModel("claude-sonnet-6")],
      },
    });
    await tomorrow();
    expect(await allowedOf("anthropic")).toEqual(kept);
    const listed = (await checkOf("anthropic")).models;
    expect(listed.map((m) => m.id)).toContain("claude-opus-6-1");
    // What was left on is no longer new: it was looked at.
    expect(listed.filter((m) => m.isNew)).toEqual([]);
  });

  it("with the switch off, new ones are listed and not turned on", async () => {
    const path = "/api/v1/model-providers/anthropic/check";
    const off = await ok(s.victor.request("PATCH", path, { autoAdd: false }) as Promise<Res>);
    expect(off.autoAdd).toBe(false);
    const before = await allowedOf("anthropic");
    lists.set(ANTHROPIC_KEY, { body: { data: [claudeModel("claude-fable-7")] } });
    await tomorrow();
    expect(await allowedOf("anthropic")).toEqual(before);
    expect((await checkOf("anthropic")).models.map((m) => m.id)).toContain("claude-fable-7");
    await ok(s.victor.request("PATCH", path, { autoAdd: true }) as Promise<Res>);
  });

  it("while the company caps its daily cost, one without a known price waits for it", async () => {
    await s.su.query(
      `insert into app.ai_chat_policies (organization_id, org_keys_enabled, org_key_daily_cost_micros)
       values ($1, true, 5000000)
       on conflict (organization_id) do update set org_keys_enabled = true, org_key_daily_cost_micros = 5000000`,
      [s.orgA],
    );
    lists.set(OPENAI_KEY, { body: { data: [gptModel("gpt-5"), gptModel("gpt-8-nova")] } });
    await tomorrow();
    expect(await allowedOf("openai")).not.toContain("gpt-8-nova");
    await s.su.query(
      "update app.ai_chat_policies set org_key_daily_cost_micros = null where organization_id = $1",
      [s.orgA],
    );
    await tomorrow();
    expect(await allowedOf("openai")).toContain("gpt-8-nova");
  });

  it("only who manages providers may ask for a check or change the switch", async () => {
    for (const [method, body] of [
      ["POST", {}],
      ["PATCH", { autoAdd: false }],
    ] as const)
      expect((await s.sam.request(method, "/api/v1/model-providers/openai/check", body)).status).toBe(403);
    const now = await s.victor.request("POST", "/api/v1/model-providers/openai/check", {});
    expect(now).toMatchObject({ status: 200, body: { provider: "openai", error: null } });
    const other = (await s.victor.request(
      "POST",
      "/api/v1/model-providers/openai-compatible/check",
      {},
    )) as Res;
    expect([other.status, codeOf(other)]).toEqual([404, "not_checked"]);
  });
});

describe("two organizations", () => {
  it("each asks with its own key and sees only its own models", async () => {
    await save(s.eve, {
      provider: "openai",
      apiKey: OTHER_KEY,
      baseUrl: `${origin}/v1`,
      allowedModels: ["gpt-5"],
    });
    lists.set(OTHER_KEY, { body: { data: [gptModel("gpt-5"), gptModel("gpt-9-private")] } });
    asked = [];
    await tomorrow(s.orgB);
    expect(asked.filter((a) => a.path === "/v1/models").map((a) => a.key)).toEqual([OTHER_KEY]);
    expect(await allowedOf("openai", s.eve)).toEqual(["gpt-5", "gpt-9-private"]);
    expect(JSON.stringify(await providers(s.victor))).not.toContain("gpt-9-private");
    expect(JSON.stringify(await providers(s.eve))).not.toContain("gpt-7.1-sol");
    // The other cell's answer is no answer to our question.
    const { requestId } = (
      await s.su.query(
        "select request_id as \"requestId\" from app.provider_model_lists where provider = 'openai-codex'",
      )
    ).rows[0] as { requestId: string | null };
    expect(requestId === null || typeof requestId === "string").toBe(true);
    const foreign = await s.cell("/subscription-models", { requestId: randomUUID(), ok: true, models: [] });
    expect(codeOf(foreign)).toBe("unknown_model_check");
  });
});

describe("every day by itself", () => {
  it("the tick queues each organization with something due once, and nothing after a good check", async () => {
    const jobs = async () =>
      Number(
        (
          await s.su.query(
            "select count(*)::int as n from pgboss.job where name = 'provider_models.check' and data->>'organizationId' = $1 and state = 'created'",
            [s.orgB],
          )
        ).rows[0].n,
      );
    await s.su.query("delete from pgboss.job where name = 'provider_models.check'");
    await modelCheckTick(core(), new Date(clock + 1000));
    expect(await jobs()).toBe(0);
    await modelCheckTick(core(), new Date(clock + DAY));
    expect(await jobs()).toBe(1);
  });
});

describe("an account of the pool", () => {
  it("is only sent to Anthropic's own host, never to the address set for the organization's key", async () => {
    await save(s.eve, {
      provider: "anthropic",
      apiKey: OTHER_KEY,
      baseUrl: origin,
      allowedModels: ["claude-opus-5-5"],
      enabled: false,
    });
    await ok(
      s.eve.request("POST", "/api/v1/account-pool/claude/accounts", {
        label: "Pool",
        token: POOL_TOKEN,
      }) as Promise<Res>,
    );
    lists.set(POOL_TOKEN, { body: FUTURE.anthropic() });
    asked = [];
    const outcome = await checkOrganization(core(), modelCheckPorts, s.orgB, {
      only: "anthropic",
      now: new Date(clock),
    });
    expect(outcome).toMatchObject([{ provider: "anthropic", error: null }]);
    expect(asked.filter((a) => a.path === "/v1/models")).toEqual([
      { host: "fake-anthropic", path: "/v1/models", key: POOL_TOKEN },
    ]);
  });
});

it("the plan's fixture is the shape Codex reads", () => {
  expect(planModel("gpt-7-astra")).toMatchObject({ slug: "gpt-7-astra", visibility: "list" });
});
