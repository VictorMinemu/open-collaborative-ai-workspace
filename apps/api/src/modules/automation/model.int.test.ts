import { MODEL_PER_AUTOMATION_ENABLED } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type Json, ok, type Res, type SandboxStack, startSandboxStack } from "../../testing-sandbox";

/**
 * 07.24-17 (AGS2-04; D-15, D-24; T-0724-17-E, -T, -E2, -T2): a model per automation. The choice is only the bot
 * catalog's `{provider, modelId}` (what `isModelAllowed` allows, narrowed for a personal bot by
 * `bot_policies.personal_allowed_models`), only for an agent turn into a DM delivered as "A new chat each run", stored
 * in `model_provider`/`model_id`, re-checked as the run-as person at every fire (refused → the run is skipped
 * `model_not_allowed`, nothing falls back to the agent's model) and carried to the cell in the run's mention event. The
 * whole field ships only when `MODEL_PER_AUTOMATION_ENABLED` (the D-24 spike verdict); both branches are written here
 * and the file runs the one the flag selects. Real PostgreSQL + Redis + pg-boss; organization A: Víctor Ruiz (admin),
 * Sam Lee (standard) with his personal agent, the team bot Scout.
 */

let s: SandboxStack;
let samBot: string;

const core = () => s.stack.built.core;
const drain = () => core().jobs.drain("automation.fire", { max: 50 });

/** The organization's allowed Anthropic models (a fake key: nothing here calls a provider). */
const SONNET = { provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;
const HAIKU = { provider: "anthropic", modelId: "claude-haiku-4-5" } as const;
const ALLOWED = [SONNET.modelId, HAIKU.modelId];

const task = (extra: Json = {}): Json => ({
  name: "Morning summary",
  agentId: samBot,
  instructions: "Summarise my calendar and unread mail for today.",
  trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "Europe/Madrid" } },
  target: { kind: "dm" },
  maxRunsPerDay: 24,
  ...extra,
});

const createRes = (body: Json, as = s.sam) => as.request("POST", "/api/v1/automations", body) as Promise<Res>;

async function create(body: Json, as = s.sam): Promise<Json> {
  return (await ok(createRes(body, as), 201)).automation as Json;
}

const patch = (id: string, body: Json, as = s.sam) =>
  as.request("PATCH", `/api/v1/automations/${id}`, body) as Promise<Res>;

/** The API's own refusal: `status` with `code`. */
async function fails(res: Promise<Res>, status: number, code: string): Promise<void> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect((r.body as Json | null)?.error?.code, JSON.stringify(r.body)).toBe(code);
}

/** A body the contract itself refuses (the request schema's rule, named by its code). */
async function refusedBySchema(res: Promise<Res>, code: string): Promise<void> {
  const r = await res;
  expect(r.status, JSON.stringify(r.body)).toBe(400);
  expect((r.body as Json | null)?.error?.code).toBe("validation_error");
  expect(JSON.stringify((r.body as Json).error.details)).toContain(code);
}

const row = async (id: string) =>
  (await s.su.query("select * from app.automations where id = $1", [id])).rows[0] as Json;

/** Run now → the queued manual run's id. */
const runNow = async (automationId: string, as = s.sam) =>
  (await ok(as.request("POST", `/api/v1/automations/${automationId}/run`) as Promise<Res>, 202))
    .runId as string;

const runRow = async (runId: string) =>
  (await s.su.query("select * from app.automation_runs where id = $1", [runId])).rows[0] as Json;

const runEvents = async (runId: string) =>
  (
    await s.su.query(
      "select payload from app.stream_events where stream_id = $1 and type = 'agent.automation_run.v1' and payload->'automationRun'->>'runId' = $2 order by seq",
      [`cell:${s.orgA}`, runId],
    )
  ).rows.map((r) => r.payload as Json);

/** The run card(s) posted for a run. */
const anchorsOf = async (runId: string) =>
  (
    await s.su.query(
      "select id from app.messages where author_kind = 'agent' and client_message_id in ($1, $2)",
      [`run:${runId}`, `card:run:${runId}`],
    )
  ).rows as Json[];

const auditOf = async (action: string, runId: string) =>
  (
    await s.su.query(
      "select agent_id, user_id, metadata from app.audit_events where action = $1 and metadata->>'runId' = $2",
      [action, runId],
    )
  ).rows as Json[];

const turnCount = async (agentId: string) =>
  Number(
    (await s.su.query("select count(*)::int as n from app.agent_turns where agent_id = $1", [agentId]))
      .rows[0].n,
  );

/** The agent chats an automation opened (one per delivered new-chat run). */
const chatCount = async (automationId: string) =>
  Number(
    (
      await s.su.query(
        "select count(*)::int as n from app.agent_chats where origin_kind = 'automation' and origin_ref = $1",
        [automationId],
      )
    ).rows[0].n,
  );

/** The model columns written directly (what a save would store), whatever the flag says. */
const setModelColumns = (id: string, m: { provider: string; modelId: string } | null) =>
  s.su.query("update app.automations set model_provider = $2, model_id = $3 where id = $1", [
    id,
    m?.provider ?? null,
    m?.modelId ?? null,
  ]);

const setAllowedModels = (models: string[]) =>
  s.su.query(
    "update app.model_providers set allowed_models = $2 where organization_id = $1 and provider = 'anthropic'",
    [s.orgA, models],
  );

const setPersonalAllowed = (models: string[]) =>
  s.su.query(
    `insert into app.bot_policies (organization_id, personal_allowed_models) values ($1, $2)
     on conflict (organization_id) do update set personal_allowed_models = excluded.personal_allowed_models`,
    [s.orgA, models],
  );

beforeAll(async () => {
  s = await startSandboxStack();
  await s.su.query(
    `insert into app.bot_policies (organization_id, max_automations_per_user) values ($1, 1000)
     on conflict (organization_id) do update set max_automations_per_user = 1000`,
    [s.orgA],
  );
  await ok(
    s.victor.request("POST", "/api/v1/model-providers", {
      provider: "anthropic",
      apiKey: "sk-ant-test-fake-key-not-real-000000",
      allowedModels: ALLOWED,
    }) as Promise<Res>,
  );
  samBot = (await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)).agent
    .id as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  // Many turns run in this file; the bots' daily limit is not what is tested here.
  await s.su.query("delete from app.agent_usage_daily");
});

// ---------------------------------------------------------------- Task 1: the choice at save, carried to the cell

if (MODEL_PER_AUTOMATION_ENABLED) {
  describe("Sam picks an allowed model for a new-chat automation and the run carries it (D-15, D-24)", () => {
    let automationId: string;

    it("GET /automations/options says the form offers a model per automation", async () => {
      const options = await ok(s.sam.request("GET", "/api/v1/automations/options") as Promise<Res>);
      expect(options.modelPerAutomation).toBe(true);
    });

    it("Sam creates an automation for his bot with a model the organization and the bot allow (DM target, new chat each run); the run's AgentMention carries model", async () => {
      const a = await create(task({ model: HAIKU, dmDelivery: "new_chat" }));
      automationId = a.id as string;
      expect(a.model).toEqual(HAIKU);
      expect(a.dmDelivery).toBe("new_chat");
      expect(await row(automationId)).toMatchObject({
        model_provider: HAIKU.provider,
        model_id: HAIKU.modelId,
        dm_delivery: "new_chat",
      });
      const got = await ok(s.sam.request("GET", `/api/v1/automations/${automationId}`) as Promise<Res>);
      expect(got.model).toEqual(HAIKU);

      const runId = await runNow(automationId);
      expect(await drain()).toBe(1);
      expect((await runRow(runId)).status).toBe("delivered");
      const [ev] = (await runEvents(runId)) as [Json];
      expect(ev.agent.id).toBe(samBot);
      expect(ev.model).toEqual(HAIKU);
      const ledger = await s.su.query(
        "select model_ref,model_choice from app.agent_turns where event_id=$1",
        [ev.eventId],
      );
      expect(ledger.rows).toEqual([{ model_ref: `${HAIKU.provider}/${HAIKU.modelId}`, model_choice: null }]);
    });

    it("an update to another allowed model stores it; `model: null` goes back to the agent's model", async () => {
      const before = await row(automationId);
      const changed = await ok(patch(automationId, { expectedVersion: before.version, model: SONNET }));
      expect(changed.automation.model).toEqual(SONNET);
      expect(await row(automationId)).toMatchObject({
        model_provider: "anthropic",
        model_id: SONNET.modelId,
      });

      const cleared = await ok(
        patch(automationId, { expectedVersion: changed.automation.version, model: null }),
      );
      expect(cleared.automation.model).toBeNull();
      expect(await row(automationId)).toMatchObject({ model_provider: null, model_id: null });
    });

    it("an automation without a model fires a mention without `model` (unchanged behaviour)", async () => {
      const runId = await runNow(automationId);
      expect(await drain()).toBe(1);
      const [ev] = (await runEvents(runId)) as [Json];
      expect(ev).not.toHaveProperty("model");
    });

    it("a model the bot catalog does not allow → 400 model_not_allowed", async () => {
      await fails(
        createRes(
          task({ model: { provider: "anthropic", modelId: "claude-opus-5-5" }, dmDelivery: "new_chat" }),
        ),
        400,
        "model_not_allowed",
      );
      await fails(
        createRes(task({ model: { provider: "made-up", modelId: "x" }, dmDelivery: "new_chat" })),
        400,
        "model_not_allowed",
      );
      const a = await create(task({ name: "Plain", dmDelivery: "new_chat" }));
      await fails(
        patch(a.id as string, {
          expectedVersion: a.version,
          model: { provider: "anthropic", modelId: "claude-opus-5-5" },
        }),
        400,
        "model_not_allowed",
      );
      expect((await row(a.id as string)).model_id).toBeNull();
    });

    it("an organization model excluded by personal_allowed_models → 400 model_not_allowed for a personal bot", async () => {
      await setPersonalAllowed([`${SONNET.provider}/${SONNET.modelId}`]);
      try {
        await fails(createRes(task({ model: HAIKU, dmDelivery: "new_chat" })), 400, "model_not_allowed");
        // The narrowed list still allows its own entries.
        const a = await create(task({ name: "Sonnet only", model: SONNET, dmDelivery: "new_chat" }));
        expect(a.model).toEqual(SONNET);
      } finally {
        await setPersonalAllowed([]);
      }
    });

    it("a model with a channel target or dm 'same' → 400 model_needs_new_chat (create and update)", async () => {
      // A body that shows it: the request contract refuses it with the same code.
      await refusedBySchema(createRes(task({ model: HAIKU, dmDelivery: "same" })), "model_needs_new_chat");
      await refusedBySchema(
        createRes(
          task({ agentId: s.scoutId, model: HAIKU, target: { kind: "channel", conversationId: s.samDm } }),
        ),
        "model_needs_new_chat",
      );
      // An update the stored automation decides: a model added to a `same` automation …
      const same = await create(task({ name: "Same chat", dmDelivery: "same" }));
      await fails(
        patch(same.id as string, { expectedVersion: same.version, model: HAIKU }),
        400,
        "model_needs_new_chat",
      );
      // … and a delivery change of an automation that has a model.
      const withModel = await create(task({ name: "Own chat", model: HAIKU, dmDelivery: "new_chat" }));
      await fails(
        patch(withModel.id as string, { expectedVersion: withModel.version, dmDelivery: "same" }),
        400,
        "model_needs_new_chat",
      );
      expect(await row(withModel.id as string)).toMatchObject({
        dm_delivery: "new_chat",
        model_id: HAIKU.modelId,
      });
      // A team bot's channel automation: a model never joins a shared session.
      const channelId = (
        await ok(
          s.victor.request("POST", "/api/v1/channels", {
            name: "model-desk",
            visibility: "private",
          }) as Promise<Res>,
        )
      ).id as string;
      await ok(
        s.victor.request("POST", `/api/v1/channels/${channelId}/members`, {
          kind: "agent",
          id: s.scoutId,
        }) as Promise<Res>,
      );
      const channel = await create(
        task({ agentId: s.scoutId, target: { kind: "channel", conversationId: channelId } }),
        s.victor,
      );
      await fails(
        patch(channel.id as string, { expectedVersion: channel.version, model: HAIKU }, s.victor),
        400,
        "model_needs_new_chat",
      );
      expect((await row(channel.id as string)).model_id).toBeNull();
    });
  });
} else {
  describe("the field ships hidden: no request can set a model (D-24, flag off)", () => {
    it("GET /automations/options says no model per automation", async () => {
      const options = await ok(s.sam.request("GET", "/api/v1/automations/options") as Promise<Res>);
      expect(options.modelPerAutomation).toBe(false);
    });

    it("create and update with `model` → 400 model_per_automation_off", async () => {
      await fails(createRes(task({ model: HAIKU, dmDelivery: "new_chat" })), 400, "model_per_automation_off");
      const a = await create(task({ name: "Plain", dmDelivery: "new_chat" }));
      await fails(
        patch(a.id as string, { expectedVersion: a.version, model: HAIKU }),
        400,
        "model_per_automation_off",
      );
      expect((await row(a.id as string)).model_id).toBeNull();
    });

    it("a run of an automation whose model columns were set by the superuser carries no `model` in its mention", async () => {
      const a = await create(task({ name: "Columns only", dmDelivery: "new_chat" }));
      await setModelColumns(a.id as string, HAIKU);
      const runId = await runNow(a.id as string);
      expect(await drain()).toBe(1);
      expect((await runRow(runId)).status).toBe("delivered");
      const [ev] = (await runEvents(runId)) as [Json];
      expect(ev).not.toHaveProperty("model");
    });
  });
}

// ---------------------------------------------------------------- Task 2: re-checked at every fire, no fallback

describe("a model the organization removed stops the run, with no fallback (D-15)", () => {
  let automationId: string;

  beforeAll(async () => {
    const a = await create(task({ name: "Model checked at fire", dmDelivery: "new_chat" }));
    automationId = a.id as string;
    await setModelColumns(automationId, HAIKU);
  });

  it("an automation whose model is still allowed fires normally", async () => {
    const runId = await runNow(automationId);
    expect(await drain()).toBe(1);
    expect((await runRow(runId)).status).toBe("delivered");
    const [ev] = (await runEvents(runId)) as [Json];
    if (MODEL_PER_AUTOMATION_ENABLED) expect(ev.model).toEqual(HAIKU);
    else expect(ev).not.toHaveProperty("model");
  });

  it("the admin removes the model; the next fire is skipped with reason model_not_allowed, audited automation.run_skipped (ids + code), no turn, no fallback to the agent's model", async () => {
    const turns = await turnCount(samBot);
    const chats = await chatCount(automationId);
    await setAllowedModels([SONNET.modelId]);
    try {
      const runId = await runNow(automationId);
      expect(await drain()).toBe(1);
      expect(await runRow(runId)).toMatchObject({
        status: "skipped",
        reason: "model_not_allowed",
        anchor_message_id: null,
      });
      // Nothing ran: no card, no cell event, no turn, no chat opened for the run.
      expect(await anchorsOf(runId)).toEqual([]);
      expect(await runEvents(runId)).toEqual([]);
      expect(await turnCount(samBot)).toBe(turns);
      expect(await chatCount(automationId)).toBe(chats);
      const audits = await auditOf("automation.run_skipped", runId);
      expect(audits).toHaveLength(1);
      const [audit] = audits as [Json];
      expect(audit).toMatchObject({ agent_id: samBot, user_id: s.samId });
      expect(audit.metadata).toEqual({ automationId, runId, trigger: "manual", reason: "model_not_allowed" });
      const refused = await s.su.query(
        "select id,body,title from app.notices where user_id=$1 and dedupe_key=$2",
        [s.samId, `run:${runId}:model`],
      );
      expect(refused.rows).toHaveLength(1);
      const notice = refused.rows[0];
      expect(notice.body).toBe("Choose an allowed model in Tools → Jobs before the next run.");
      expect(JSON.stringify(notice)).not.toContain(HAIKU.modelId);
      expect(notice.title).not.toContain("Model checked at fire");
      const noticePath = `/api/v1/me/notices/${notice.id}`;
      for (const other of [s.alex, s.victor, s.eve]) {
        expect((await other.request("GET", noticePath)).status).toBe(404);
      }
      // The stored choice is kept: the owner picks another (never silently replaced).
      expect(await row(automationId)).toMatchObject({ model_provider: "anthropic", model_id: HAIKU.modelId });
    } finally {
      await setAllowedModels(ALLOWED);
    }
  });

  it("a personal bot's run is skipped when the personal policy no longer allows the model", async () => {
    await setPersonalAllowed([`${SONNET.provider}/${SONNET.modelId}`]);
    try {
      const runId = await runNow(automationId);
      expect(await drain()).toBe(1);
      expect(await runRow(runId)).toMatchObject({ status: "skipped", reason: "model_not_allowed" });
      expect(await runEvents(runId)).toEqual([]);
    } finally {
      await setPersonalAllowed([]);
    }
  });

  it("once allowed again, the next run fires on it", async () => {
    const runId = await runNow(automationId);
    expect(await drain()).toBe(1);
    expect((await runRow(runId)).status).toBe("delivered");
  });
});
