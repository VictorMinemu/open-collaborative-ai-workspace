import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { ModelProviderList } from "../../packages/contracts/src/agent.ts";
import { BASE_URL, openAs } from "../support/actors";
import { freshTeamBot, heldTurn } from "../support/agent-dock";
import { botChat, chatRoot, review, sendText } from "../support/chat-ergonomics";
import { asSuperuser, fromRepoDotEnv, isCi } from "../support/superuser";
import { ADMIN } from "./env";

const sonnet = "anthropic/claude-sonnet-5-5",
  opus = "anthropic/claude-opus-5-5",
  retired = "anthropic/retired-model";
type Fixture = Awaited<ReturnType<typeof botChat>>;

async function providerState({ admin }: Fixture) {
  const result = await admin.get("/api/v1/model-providers");
  expect(result.ok()).toBe(true);
  const list = ModelProviderList.parse(await result.json());
  expect(list.mockEnabled).toBe(true);
  const row = list.providers.find((p) => p.provider === "anthropic");
  return row
    ? { provider: row.provider, baseUrl: row.baseUrl, allowedModels: row.allowedModels, enabled: row.enabled }
    : null;
}

async function resetCostCache(org: string) {
  const ci = isCi(process.env);
  const uri = process.env.REDIS_URL ?? (ci ? fromRepoDotEnv("REDIS_URL") : undefined);
  if (uri) {
    const url = new URL(uri);
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || (!ci && url.pathname !== "/9"))
      throw new Error("Expected the isolated runner's Redis");
    const redis = createRequire(join(import.meta.dirname, "../../apps/api/package.json"))("redis") as {
      createClient(o: { url: string }): {
        connect(): Promise<unknown>;
        del(key: string): Promise<unknown>;
        close(): Promise<void>;
      };
    };
    const cache = redis.createClient({ url: uri });
    await cache.connect();
    try {
      await cache.del(`ocw:cost-factor:${org}`);
    } finally {
      await cache.close();
    }
  }
}

/** Only the isolated runner's fake endpoint is eligible. Preserve pre-existing settings and credentials. */
async function modelFixture(f: Fixture) {
  const { admin, nova, samId } = f;
  const url = process.env.OCW_E2E_FAKE_URL;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) throw new Error("Expected a local fake model");
  const previous = await providerState(f);
  if (previous && previous.baseUrl !== url)
    throw new Error("Expected the existing provider to use the same local fake model");
  const {
    rows: [state],
  } = await asSuperuser<{
    organization_id: string;
    model_provider: string;
    model_id: string;
    personal_allowed_models: string[];
  }>(
    `select a.organization_id, a.model_provider, a.model_id, coalesce(p.personal_allowed_models,'{}') as personal_allowed_models
     from app.agents a left join app.bot_policies p on p.organization_id=a.organization_id where a.id=$1`,
    [nova.id],
  );
  if (!state) throw new Error("The fixture agent is missing");
  const org = state.organization_id;
  let ids: string[] = [];
  let configured = false;
  return {
    org,
    async seed() {
      const result = await admin.post("/api/v1/model-providers", {
        data: {
          provider: "anthropic",
          ...(previous ? {} : { apiKey: "fake-no-provider-connection" }),
          baseUrl: url,
          enabled: true,
          allowedModels: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-4-5", "unpriced-model"],
        },
      });
      expect(result.ok()).toBe(true);
      configured = true;
      await asSuperuser(
        "update app.agents set model_provider='anthropic',model_id='claude-sonnet-5-5' where id=$1",
        [nova.id],
      );
      const history = await asSuperuser<{ subject_id: string }>(
        `with turns as (
        insert into app.agent_turns(event_id,organization_id,agent_id,user_id,conversation_id,conversation_kind,message_id,model_ref,model_choice,created_at,done_at)
        select gen_random_uuid(),$1,$2,$3,$4,'dm',gen_random_uuid(),case when i<=20 then $5 else $6 end,'auto',now()-interval '1 day',now()-interval '1 day'
        from generate_series(1,40) i
        returning event_id,model_ref)
        insert into app.ai_usage_records(organization_id,requester_user_id,subject_id,conversation_id,kind,backend,provider,model_id,input_tokens,output_tokens,cost_micros_usd,created_at)
        select $1,$3,event_id,$4,'agent_turn','org_key','anthropic',split_part(model_ref,'/',2),100,25,case when model_ref=$5 then 100 else 180 end,now()-interval '1 day'
        from turns returning subject_id`,
        [org, nova.id, samId, nova.dmId, sonnet, opus],
      );
      ids = history.rows.map((r) => r.subject_id);
      expect(ids).toHaveLength(40);
      await resetCostCache(org);
    },
    async restore() {
      if (!configured) return;
      try {
        await asSuperuser("update app.bot_policies set personal_allowed_models=$2 where organization_id=$1", [
          org,
          state.personal_allowed_models,
        ]);
        await asSuperuser("update app.agents set model_provider=$2, model_id=$3 where id=$1", [
          nova.id,
          state.model_provider,
          state.model_id,
        ]);
        if (ids.length) {
          const removed = await asSuperuser(
            `with removed as (
               delete from app.ai_usage_records where organization_id=$1 and conversation_id=$2 and kind='agent_turn' and subject_id=any($3::uuid[]) returning subject_id)
             delete from app.agent_turns where organization_id=$1 and conversation_id=$2 and event_id in (select subject_id from removed)`,
            [org, nova.dmId, ids],
          );
          expect(removed.rowCount).toBe(ids.length);
          await resetCostCache(org);
        }
      } finally {
        const restored = previous
          ? await admin.post("/api/v1/model-providers", { data: previous })
          : await admin.delete("/api/v1/model-providers/anthropic");
        expect(restored.ok()).toBe(true);
        expect(await providerState(f)).toEqual(previous);
      }
    },
  };
}

test("automatic and fixed models, effort, cost history, policy fallback and the team DM catalog", async ({
  browser,
}, info) => {
  test.setTimeout(270_000);
  const f = await botChat(browser);
  const { sam, admin, nova, page, cell } = f;
  let models: Awaited<ReturnType<typeof modelFixture>> | undefined;
  try {
    models = await modelFixture(f);
    const { org } = models;
    await models.seed();
    const endpoint = `/api/v1/conversations/${nova.dmId}/bot-settings`;
    const balanced = await sam.put(endpoint, { data: { modelMode: "auto", autoPreference: "balanced" } });
    expect(balanced.ok()).toBe(true);
    await f.goto();
    const chip = page.getByTestId("chat-model-chip");
    const effort = page.getByTestId("chat-effort-chip");
    const choose = (ref: string) => page.locator(`[data-testid="chat-model-option"][data-model="${ref}"]`);
    const surface = '[data-testid="chat-model-surface"]';
    await expect(chip).toContainText("Balanced");
    await expect(chip).toHaveAccessibleName(/^Model: Automatic · Balanced/);
    await expect(chip).toContainText("×1.4");
    await expect(chip.getByTestId("chat-model-factor")).toBeVisible();
    // A phone's composer has no room for the word: the chip keeps the value and says the rest in its name.
    await expect(effort.getByText("Thinking:", { exact: true })).toBeVisible({
      visible: info.project.name !== "mobile",
    });
    await expect(effort).toHaveAccessibleName("How much to think: Auto");
    await expect(effort).toContainText("Auto");
    const editor = page.getByTestId("composer");
    const controls = page.getByTestId("chat-controls");
    await expect
      .poll(async () => {
        const box = await editor.boundingBox();
        const row = await controls.boundingBox();
        return box && row && box.y + box.height <= row.y;
      })
      .toBe(true);
    await review(page, "model-chips", chatRoot);
    await chip.click();
    await expect(choose("auto")).toHaveCount(3);
    await expect(choose("auto").and(page.locator('[data-pref="balanced"]'))).toContainText("×1.4");
    await expect(choose("auto").and(page.locator('[data-pref="smartest"]'))).toContainText("≈ ×1.8");
    await expect(choose(opus)).toContainText("×1.8");
    await expect(choose("anthropic/claude-haiku-4-5")).toContainText("≈");
    await expect(choose("mock/mock-1")).toContainText("≈ ×0");
    await expect(choose("anthropic/unpriced-model")).toContainText("cost not known");
    await review(page, "model-surface", surface);
    await page.locator('[data-testid="chat-model-option"][data-pref="smartest"]').click();
    await expect(chip).toContainText("Smartest");
    const ask = "Compare the two rollout options";
    await sendText(page, ask);
    const first = await heldTurn(cell, nova.id, ask);
    expect(first.model?.modelId).toEqual("claude-opus-5-5");
    expect(first.effort).toBe("high");
    await chip.click();
    await choose("mock/mock-1").click();
    await expect(effort).toHaveCount(0);
    await chip.click();
    await choose(sonnet).click();
    await effort.click();
    await review(page, "effort-surface", '[data-testid="chat-effort-surface"]');
    await page.locator('[data-testid="chat-effort-option"][data-effort="low"]').click();
    await expect(effort).toContainText("Low");
    await expect(page.getByTestId("chat-settings-pending")).toBeVisible();
    await review(page, "model-pending", chatRoot);
    await cell.completeHeld(first, "Start with a pilot. It gives the team room to adjust before launch.");
    await expect(page.getByTestId("answer-model")).toContainText(/Automatic · .*Opus/i);
    await review(page, "answer-model", chatRoot);
    const short = "Give me a one-line brief";
    await sendText(page, short);
    const fixed = await heldTurn(cell, nova.id, short);
    expect(fixed.model?.modelId).toBe("claude-sonnet-5-5");
    expect(fixed.effort).toBe("low");
    await cell.completeHeld(fixed, "Test the rollout with one team first.");
    await chip.click();
    await choose(opus).click();
    await expect(chip).toContainText(/Opus/i);
    await asSuperuser(
      `insert into app.bot_policies(organization_id,personal_allowed_models) values ($1,$2)
  on conflict (organization_id) do update set personal_allowed_models=excluded.personal_allowed_models`,
      [org, [sonnet]],
    );
    await page.reload();
    await expect(chip).toHaveAccessibleName(/no longer allowed/);
    const again = "Revise the brief";
    await sendText(page, again);
    const fallback = await heldTurn(cell, nova.id, again);
    expect(fallback.model?.modelId).toBe("claude-sonnet-5-5");
    await cell.completeHeld(fallback, "Start small and collect feedback.");
    await expect(page.getByTestId("answer-model-fallback")).toBeVisible();
    await chip.click();
    await expect(choose(opus)).toHaveAttribute("aria-disabled", "true");
    await review(page, "model-not-allowed", surface);
    await page.keyboard.press("Escape");

    const name = "Rollout helper";
    const team = await freshTeamBot(admin, name);
    await asSuperuser("update app.agents set chat_models=$1 where id=$2", [[retired], team.id]);
    const asAdmin = await openAs(browser, ADMIN, test.info().project.name);
    try {
      const p = asAdmin.page;
      await p.goto(`${BASE_URL}/bots`);
      await p.getByTestId("bot-card").filter({ hasText: name }).first().getByRole("button", { name }).click();
      const field = p.getByTestId("bot-chat-models");
      await expect(field).toBeVisible();
      await field.scrollIntoViewIfNeeded();
      const unavailable = field.locator(`[data-model="${retired}"]`);
      await expect(unavailable).toBeInViewport({ ratio: 0.95 });
      await expect(unavailable).toContainText("No longer allowed by your admin.");
      await review(p, "bot-chat-models", '[data-testid="bot-chat-models"]');
      await unavailable.click();
      await field.locator(`[data-model="${opus}"]`).click();
      const saved = p.waitForResponse(
        (res) => res.url().endsWith(`/agents/${team.id}`) && res.request().method() === "PATCH",
      );
      await p.getByTestId("save-bot").click();
      expect((await saved).ok()).toBe(true);
    } finally {
      await asAdmin.context.close();
    }
    const dm = await sam.post("/api/v1/dms", { data: { participants: [{ kind: "agent", id: team.id }] } });
    expect(dm.ok()).toBe(true);
    const { id } = (await dm.json()) as { id: string };
    const catalog = await sam.get(`/api/v1/conversations/${id}/bot-settings`);
    expect(catalog.ok()).toBe(true);
    expect(
      ((await catalog.json()) as { catalog: { ref: string }[] }).catalog.map((option) => option.ref),
    ).toEqual(["mock/mock-1", opus]);
    expect((await providerState(f))?.baseUrl).toBe(process.env.OCW_E2E_FAKE_URL);
  } finally {
    try {
      await models?.restore();
    } finally {
      await f.finish();
    }
  }
});
