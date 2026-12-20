import { MODEL_PER_AUTOMATION_ENABLED } from "@ocw/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type Json,
  ok,
  type Res,
  SANDBOX_CELL_TOKEN,
  type SandboxStack,
  startSandboxStack,
} from "../../testing-sandbox";
import { cellExtraModelRefs } from "./cell-models";

/**
 * 07.24-26 (AGS2-04; D-15, D-24; T-0724-26-E): the cell learns, per bot, the models its automations may run on
 * (`extraModelRefs` on `GET /cell`), so the plugin declares them, puts them on the bot's OpenClaw allowlist and can
 * switch a run's session to one. Only active, not-ended automations count, and only models the bot catalog allows
 * now (`isModelAllowed`; a personal bot also through `bot_policies.personal_allowed_models`). With the flag off the
 * snapshot carries none. Both branches are written; the file runs the one `MODEL_PER_AUTOMATION_ENABLED` selects.
 * Real PostgreSQL + Redis; organization A: Víctor Ruiz (admin), Sam Lee with his personal agent; organization B: Eve.
 */

let s: SandboxStack;
let samBot: string;

const SONNET = { provider: "anthropic", modelId: "claude-sonnet-5-5" } as const;
const HAIKU = { provider: "anthropic", modelId: "claude-haiku-4-5" } as const;

const task = (name: string, model?: Json): Json => ({
  name,
  agentId: samBot,
  instructions: "Summarise my calendar for today.",
  trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "Europe/Madrid" } },
  target: { kind: "dm" },
  dmDelivery: "new_chat",
  maxRunsPerDay: 24,
  ...(model ? { model } : {}),
});

/** A saved automation of Sam's bot with this model (through the API, so the flag decides whether it is accepted). */
async function automationWith(name: string, model: Json): Promise<string> {
  return (await ok(s.sam.request("POST", "/api/v1/automations", task(name, model)) as Promise<Res>, 201))
    .automation.id as string;
}

/** The model columns written directly (what a save would store), whatever the flag says. */
async function automationRow(name: string, model: { provider: string; modelId: string }): Promise<string> {
  const id = (await ok(s.sam.request("POST", "/api/v1/automations", task(name)) as Promise<Res>, 201))
    .automation.id as string;
  await s.su.query("update app.automations set model_provider = $2, model_id = $3 where id = $1", [
    id,
    model.provider,
    model.modelId,
  ]);
  return id;
}

async function cellAgent(agentId: string): Promise<Json> {
  const res = await fetch(`${s.stack.baseUrl}/agent-channel/v1/cell`, {
    headers: { authorization: `Bearer ${SANDBOX_CELL_TOKEN}` },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as Json;
  const agent = (body.agents as Json[]).find((a) => a.id === agentId);
  expect(agent, `agent ${agentId} in the snapshot`).toBeTruthy();
  return agent as Json;
}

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
      allowedModels: [SONNET.modelId, HAIKU.modelId],
    }) as Promise<Res>,
  );
  samBot = (await ok(s.sam.request("POST", "/api/v1/agents/personal", {}) as Promise<Res>)).agent
    .id as string;
}, 240_000);

afterAll(async () => {
  await s?.stop();
});

afterEach(async () => {
  await s.su.query("delete from app.automations where agent_id = $1", [samBot]);
  await setPersonalAllowed([]);
});

if (MODEL_PER_AUTOMATION_ENABLED) {
  describe("the snapshot lists the models a bot's automations may run on (flag on)", () => {
    it("an active automation's allowed model is an extra ref of its bot, once however many automations name it", async () => {
      const bot = await cellAgent(samBot);
      expect(bot.extraModelRefs).toEqual(["anthropic/claude-haiku-4-5", "fake/mock-1"]);
      await automationWith("Morning", HAIKU);
      await automationWith("Evening", HAIKU);
      expect((await cellAgent(samBot)).extraModelRefs).toEqual(["anthropic/claude-haiku-4-5", "fake/mock-1"]);
    });

    it("paused, needing attention, ended, a reminder's columns, or the bot's own model: not listed", async () => {
      const paused = await automationWith("Paused", HAIKU);
      const attention = await automationWith("Breaker", HAIKU);
      const ended = await automationWith("Ended", HAIKU);
      await s.su.query("update app.automations set status = 'paused' where id = $1", [paused]);
      await s.su.query("update app.automations set status = 'needs_attention' where id = $1", [attention]);
      await s.su.query(
        "update app.automations set ended_at = now(), end_reason = 'cancelled', next_run_at = null where id = $1",
        [ended],
      );
      // The bot's own model (Sonnet, the organization's default) is never an extra.
      await automationWith("Own model", SONNET);
      expect((await cellAgent(samBot)).extraModelRefs).toEqual(["anthropic/claude-haiku-4-5", "fake/mock-1"]);
    });

    it("a model the organization no longer allows, or the personal policy refuses, is left out (T-0724-26-E)", async () => {
      // Sam's bot runs on Sonnet (the organization's default): Haiku is the other allowed model.
      expect((await cellAgent(samBot)).modelRef).toBe("anthropic/claude-sonnet-5-5");
      await automationWith("Haiku", HAIKU);
      await automationWith("Mock", { provider: "mock", modelId: "mock-1" });
      expect((await cellAgent(samBot)).extraModelRefs).toEqual(["anthropic/claude-haiku-4-5", "fake/mock-1"]);
      // A model removed from Settings › Models since the save.
      await automationRow("Opus", { provider: "anthropic", modelId: "claude-opus-5-5" });
      expect((await cellAgent(samBot)).extraModelRefs).toEqual(["anthropic/claude-haiku-4-5", "fake/mock-1"]);
      await s.su.query(
        "update app.model_providers set allowed_models = $2 where organization_id = $1 and provider = 'anthropic'",
        [s.orgA, [SONNET.modelId]],
      );
      try {
        expect((await cellAgent(samBot)).extraModelRefs).toEqual(["fake/mock-1"]);
      } finally {
        await s.su.query(
          "update app.model_providers set allowed_models = $2 where organization_id = $1 and provider = 'anthropic'",
          [s.orgA, [SONNET.modelId, HAIKU.modelId]],
        );
      }
      // Personal bots: only what the personal policy allows.
      await setPersonalAllowed(["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-4-5"]);
      expect((await cellAgent(samBot)).extraModelRefs).toEqual(["anthropic/claude-haiku-4-5"]);
    });

    it("organization B's tenant reads none of organization A's automations", async () => {
      await automationWith("Haiku", HAIKU);
      const core = s.stack.built.core;
      const inA = await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
        cellExtraModelRefs(core, tx),
      );
      expect(inA.get(samBot)).toEqual(["anthropic/claude-haiku-4-5", "fake/mock-1"]);
      const inB = await core.db.withTenant({ organizationId: s.orgB, userId: null }, (tx) =>
        cellExtraModelRefs(core, tx),
      );
      expect(inB.size).toBe(0);
    });
  });
} else {
  describe("with the flag off the snapshot carries no extra model", () => {
    it("even when the model columns are set (written directly), no bot lists extraModelRefs", async () => {
      await automationRow("Haiku", HAIKU);
      expect("extraModelRefs" in (await cellAgent(samBot))).toBe(false);
      const core = s.stack.built.core;
      const refs = await core.db.withTenant({ organizationId: s.orgA, userId: null }, (tx) =>
        cellExtraModelRefs(core, tx),
      );
      expect(refs.size).toBe(0);
    });
  });
}
