import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { type APIRequestContext, type Browser, expect, type Page, test } from "@playwright/test";
import { CreatePersonalBotResponse } from "../../packages/contracts/src/agent";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { chatsOf, messagesOf } from "../support/agent-section";
import { waitRun } from "../support/automations";
import { bothThemes, DUCKDUCKGO, openAgentSettings, openPersonalAgentChat } from "../support/bot-tools";
import { postAs } from "../support/chat";
import { endInterview } from "../support/interview-seed";
import { ADMIN, shot } from "../tests/env";

/**
 * The owner's done-criterion of Phase 3.1, in a REAL OpenClaw cell (scripts/cell-proof.sh starts it next to the
 * isolated stack, with egress): bots attach MCP servers, install approved plugins from ClawHub and use the
 * workspace web tools in a real conversation. The isolated stack supplies the Wikipedia response.
 *
 *   a. the admin sees the cell connected;          b. Sam's personal bot turns Ready through the cell;
 *   c0. Sam can control Internet before installing a plugin. Neither web search tool is offered while off;
 *   c. the admin reviews and installs @openclaw/duckduckgo-plugin@2026.9.7 from the real ClawHub (digest, install gate);
 *   d. Sam's bot searches through the API;   e. the admin registers the fake MCP, Sam's bot calls its echo;
 *   f. after the uninstall the next turn still has only the API web tools.   Both calls are in the audit log (read-only query).
 *   m. (07.24-05, the D-24 spike) one session's model switches through OpenClaw's `sessions.patch`: a DM turn with
 *      `[[echo-model]]` answers the bot's default model; inside the cell the bot's allowlist gets a second fake model
 *      (OpenClaw's own `config set`) and the plugin's `createSessionModelPatcher` patches that DM's session over the
 *      plugin's `callGatewayFromCli` client; the next turn answers the second model; a model outside the allowlist is
 *      refused by OpenClaw and the turn after it still answers the second model. Needs only a and b
 *      (`PROOF_GREP=' (a|b|m)\. '`); it resets the session to the default model at the end.
 *   m2. (07.24-26, D-15/D-24 through the plugin) an automation runs on its chosen model: the admin adds a second fake
 *      model to the catalog, Sam saves an automation on it (DM, a new chat each run, `[[echo-model]]`) and runs it now;
 *      the plugin learns the model from a fresh snapshot, declares and allows it, switches the run's own session
 *      before the turn, and the answer in the new chat reads that model. The bot's own model and its DM are untouched.
 *      Needs a and b (`PROOF_GREP=' (a|b|m|m2)\. '`); it removes the automation and the model at the end.
 *
 * The model is the deterministic fake (`[[call <tool> <json>]]` directives); everything else is real.
 */

test.describe.configure({ mode: "serial" });

const PROJECT = "proof"; // openAs: desktop 1440×900
const DDG_VERSION = process.env.OCW_PROOF_DDG_VERSION ?? "2026.9.7";
const MCP_URL = process.env.OCW_PROOF_MCP_URL ?? "http://fake-model:18999/mcp";
const MCP_TOKEN = process.env.OCW_PROOF_MCP_TOKEN ?? "proof-mcp-token";
const MCP_NAME = "Proof MCP";
/** Real network (ClawHub, DuckDuckGo, a cold cell): generous. */
const REAL = 180_000;
/** The proof's own cell container (scripts/cell-proof.sh); step m runs Node inside it and nowhere else. */
const CELL = process.env.OCW_PROOF_CELL ?? "";

// ---------------------------------------------------------------- audit (read-only, the isolated ocw_e2e database)

type AuditRow = {
  at: string;
  action: string;
  tool: string | null;
  target: string | null;
  result: string;
  status: string | null;
  resultCount: number | null;
  provider: string | null;
  eventId: string | null;
};
type PgClient = {
  connect(): Promise<void>;
  query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[] }>;
  end(): Promise<void>;
};
// `pg` is a dependency of packages/db, not of the repo root.
const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "packages", "db", "package.json"));

async function auditRows(): Promise<AuditRow[]> {
  const url = process.env.OCW_PROOF_DB_URL;
  if (!url) throw new Error("OCW_PROOF_DB_URL is not set (run through scripts/cell-proof.sh)");
  const pg = requireFromDb("pg") as { Client: new (o: { connectionString: string }) => PgClient };
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<AuditRow>(
      `select occurred_at::text as at, action, metadata->>'tool' as tool, metadata->>'target' as target, result,
              metadata->>'status' as status, coalesce(metadata->>'resultCount', metadata->>'count')::int as "resultCount",
              coalesce(metadata->>'provider', metadata->'providers'->0->>'provider') as provider,
              metadata->>'eventId' as "eventId"
         from app.audit_events
        where action like 'bot.tool_call%' or action like 'plugin.%' or action = 'web.search'
        order by occurred_at, id`,
    );
    return rows;
  } finally {
    await client.end();
  }
}

// ---------------------------------------------------------------- helpers

/**
 * Sends `text` in the open DM and returns the text of the bot's reply that answers it (contains `marker`).
 * The answer is the first bot message after the human message just sent, in DOM order: an earlier reply with
 * the same marker cannot satisfy a later question, and history still loading on a fresh page does not matter.
 */
async function askBot(page: Page, text: string, marker: string): Promise<string> {
  const box = page.getByTestId("composer");
  await box.click();
  await box.fill(text);
  await box.press("Enter");
  const answer = () =>
    page.evaluate((sent) => {
      const messages = [...document.querySelectorAll<HTMLElement>('[data-testid="message"]')];
      const asked = messages.findLastIndex(
        (m) => m.dataset.authorKind !== "agent" && m.innerText.includes(sent),
      );
      if (asked === -1) return "";
      return (
        messages
          .slice(asked + 1)
          .find((m) => m.dataset.authorKind === "agent")
          ?.innerText.trim() ?? ""
      );
    }, text);
  await expect.poll(answer, { timeout: REAL }).toContain(marker);
  return answer();
}

async function openBotSettings(page: Page) {
  // 07.23: Agent settings in the agent chat menu, where the DM header's Bot settings button moved.
  const sheet = await openAgentSettings(page);
  await expect(sheet.getByTestId("capabilities-panel")).toBeVisible();
  return sheet;
}

type PluginRow = { id: string; packageName: string; status: string; version: string };
async function plugins(admin: APIRequestContext): Promise<PluginRow[]> {
  const res = await admin.get("/api/v1/cell-plugins");
  expect(res.ok(), "list cell plugins").toBe(true);
  return ((await res.json()) as { plugins: PluginRow[] }).plugins;
}

const installedRow = (page: Page) =>
  page.locator(`[data-testid="installed-plugin"][data-package="${DUCKDUCKGO}"]`);

/** Shared across the serial steps. */
const state: { samId: string; botId: string; dmId: string; installedAt: string; safe: string } = {
  samId: "",
  botId: "",
  dmId: "",
  installedAt: "",
  safe: "",
};

async function samInDm(browser: Browser) {
  const sam = await openAs(browser, SAM, PROJECT);
  await openPersonalAgentChat(sam.page, state.botId, state.dmId);
  return sam;
}

/**
 * Runs an ES module (from stdin) inside the proof's own cell as its user `node`, from OpenClaw's package root so
 * `openclaw/plugin-sdk/*` resolves as it does for the plugin. The gateway token is read from the cell's secret file
 * inside the container (cell-proof.sh mounts it), never passed on a command line. `env` carries ids only.
 */
function inCell(
  script: string,
  env: Record<string, string>,
): { status: number | null; stdout: string; stderr: string } {
  expect(CELL, "OCW_PROOF_CELL names the proof's cell").toMatch(/^ocw-proof(?:-[a-z0-9-]+)?-openclaw$/u);
  const r = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "-u",
      "node",
      "-w",
      "/app",
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      CELL,
      "sh",
      "-c",
      'OPENCLAW_GATEWAY_TOKEN="$(cat /run/secrets/ocw_gateway_token)" exec node --input-type=module -',
    ],
    { input: script, encoding: "utf8", timeout: 90_000 },
  );
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * Step m's cell side (MODE): `allow` declares the second and third fake models on the bot's provider and allows only
 * the default and the second one for the bot (OpenClaw's own `config set`, hot-applied); `patch` switches the DM's
 * session through the plugin's own `createSessionModelPatcher` (the built plugin in the cell, its loader seam given
 * the same `openclaw/plugin-sdk/gateway-runtime` module the plugin loads); `refuse` asks the same for a model outside
 * the allowlist and prints OpenClaw's own error; `reset` clears the override (`model: null`). Prints one JSON line.
 */
const CELL_STEP = `
import { execFileSync } from "node:child_process";
import * as gatewayRuntime from "openclaw/plugin-sdk/gateway-runtime";
const { MODE, AGENT, CONVERSATION, MODEL } = process.env;
const call = (method, params) =>
  gatewayRuntime.callGatewayFromCli(method, { json: true, timeout: "15000" }, params, { progress: false });
const cli = (...args) => execFileSync("openclaw", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const getJson = (path) => JSON.parse(cli("config", "get", path, "--json"));
const out = (o) => console.log(JSON.stringify(o));
async function dmSessionKey() {
  const listed = await call("sessions.list", { limit: 500 });
  const rows = listed?.sessions ?? listed?.rows ?? [];
  const keys = rows
    .map((r) => r?.key)
    .filter((k) => typeof k === "string" && k.startsWith("agent:" + AGENT + ":") && k.includes(CONVERSATION))
    .filter((k) => !k.includes(":thread:"));
  if (keys.length !== 1) throw new Error("expected one DM session of the bot, found " + keys.length);
  return keys[0];
}
const primary = () => getJson("agents.entries." + AGENT + ".model.primary");
if (MODE === "allow") {
  const ref = primary();
  const provider = ref.slice(0, ref.indexOf("/"));
  const models = getJson("models.providers." + provider + ".models");
  for (const id of [MODEL, "mock-3"]) if (!models.some((m) => m.id === id)) models.push({ id, name: id });
  cli("config", "set", "models.providers." + provider + ".models", JSON.stringify(models), "--strict-json", "--replace");
  const allow = [ref, provider + "/" + MODEL];
  cli("config", "set", "agents.entries." + AGENT + ".modelPolicy", JSON.stringify({ allow }), "--strict-json");
  out({ primary: ref, provider, declared: models.map((m) => m.id), allow });
} else if (MODE === "patch" || MODE === "refuse") {
  const key = await dmSessionKey();
  const { createSessionModelPatcher } = await import("/opt/ocw/openclaw-channel/dist/session-model.js");
  const logs = [];
  const patcher = createSessionModelPatcher({
    load: async () => gatewayRuntime,
    log: { info: (m) => logs.push(m), warn: (m) => logs.push(m) },
  });
  const provider = primary().split("/")[0];
  const result = await patcher.patch(key, { provider, modelId: MODEL });
  let openclawError = null;
  if (MODE === "refuse") {
    try {
      await call("sessions.patch", { key, model: provider + "/" + MODEL });
    } catch (error) {
      openclawError = String(error?.message ?? error).slice(0, 300);
    }
  }
  out({ result, logs, openclawError, primaryAfter: primary() });
} else if (MODE === "inspect") {
  const policy = getJson("agents.entries." + AGENT + ".modelPolicy");
  const provider = MODEL.slice(0, MODEL.indexOf("/"));
  const declared = getJson("models.providers." + provider + ".models").map((m) => m.id);
  out({ primary: primary(), allow: policy?.allow ?? null, declared });
} else if (MODE === "reset") {
  const answer = await call("sessions.patch", { key: await dmSessionKey(), model: null });
  out({ ok: answer?.ok === true, model: answer?.resolved?.model ?? null });
} else {
  throw new Error("unknown MODE");
}
process.exit(0);
`;

/** Asks with `[[echo-model]]` and returns the model the fake says served the turn (the reply's `model=<id>`). */
async function servingModel(page: Page, text: string): Promise<string> {
  const reply = await askBot(page, text, "model=");
  console.log(`[proof] ${text} -> ${/model=\S+/u.exec(reply)?.[0] ?? reply}`);
  return /model=(\S+)/u.exec(reply)?.[1] ?? "";
}

/** One step-m cell call; its single JSON line, or a failed expectation with the cell's stderr. */
function cellStep(mode: string, model = ""): Record<string, unknown> {
  const r = inCell(CELL_STEP, {
    MODE: mode,
    AGENT: `ocw-${state.botId}`.toLowerCase(),
    CONVERSATION: state.dmId.toLowerCase(),
    MODEL: model,
  });
  console.log(`[proof] cell ${mode}${model ? ` ${model}` : ""}: exit ${r.status} ${r.stdout.trim()}`);
  expect(r.status, `cell step ${mode} failed: ${r.stderr.slice(-800)}`).toBe(0);
  return JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
}

// ---------------------------------------------------------------- the proof

test("a. the admin sees the real cell connected", async ({ browser }) => {
  test.setTimeout(REAL);
  const boss = await openAs(browser, ADMIN, PROJECT);
  await boss.page.goto(`${BASE_URL}/settings/bots-runtime`);
  const status = boss.page.getByTestId("cell-status");
  await expect(status).toHaveAttribute("data-connected", "true", { timeout: 60_000 });
  await expect(status).toContainText("Connected");
  await shot(boss.page, "proof-cell-connected");
  await boss.context.close();
});

test("b. Sam creates his personal bot and it turns Ready through the real cell", async ({ browser }) => {
  test.setTimeout(REAL);
  const admin = await apiAs(ADMIN);
  state.samId = await ensureMember(admin, SAM, "developer");
  await admin.dispose();

  const sam = await openAs(browser, SAM, PROJECT);
  // 07.23: a personal agent is created and lives in the Agent section; its first chat is the private DM.
  await sam.page.getByTestId("nav-agent").click();
  const created = sam.page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/v1/agents/personal" && r.request().method() === "POST",
  );
  await sam.page.getByTestId("onboarding-start").click();
  const result = await created;
  expect(result.ok(), `create the personal bot: ${result.status()}`).toBe(true);
  // The DM id comes from the create response: Exit no longer lands in the chat (D-17).
  const { agent: createdAgent, dmId } = CreatePersonalBotResponse.parse(await result.json());
  state.dmId = dmId;
  const createdId = createdAgent.id;
  // Phase 35 (D-05, D-17): the create opens the onboarding stage; Exit lands in Team chat with the interview running.
  await expect(sam.page).toHaveURL(`${BASE_URL}/agent/${createdId}/welcome`, { timeout: 30_000 });
  await sam.page.getByTestId("stage-exit").click();
  await expect(sam.page).toHaveURL(`${BASE_URL}/chat`, { timeout: 30_000 });

  // 07.26 (D-01, D-44): a new personal agent starts its onboarding interview (an anchor card and a first turn about
  // 5 s after creation, or as soon as the cell reports it ready). The interview is not this proof's subject, and its
  // anchor card would be the first bot message after the question below. The owner cannot skip it (D-16), so the proof
  // ends it right away through 35-16's `endInterview` (the guarded e2e superuser): the start job then finds no running
  // row and posts nothing. The first chat then opens by its own URL.
  expect(await endInterview(createdId), `end the interview of ${createdId}`).toBe("skipped");
  await sam.page.goto(`${BASE_URL}/agent/${createdId}/c/${dmId}`);
  await expect(sam.page).toHaveURL(`${BASE_URL}/agent/${createdId}/c/${dmId}`, { timeout: 30_000 });
  await expect(sam.page.getByTestId("agent-chat-header")).toBeVisible();
  const samApi = await apiAs(SAM);
  const mine = async () => {
    const listed = (await (await samApi.get("/api/v1/agents")).json()) as {
      agents: Array<{ id: string; scope: string; ownerUserId: string | null; status: string }>;
    };
    return listed.agents.find((a) => a.scope === "personal" && a.ownerUserId === state.samId);
  };
  await expect.poll(async () => (await mine())?.status, { timeout: 120_000 }).toBe("ready");
  state.botId = (await mine())?.id ?? "";
  await samApi.dispose();

  // A plain message gets a real reply from the cell (the fake model greets the asker by name).
  await askBot(sam.page, "hello from the proof", "Hi Sam Lee!");
  await sam.context.close();
});

test("m. a session's model switches through sessions.patch (D-24 spike)", async ({ browser }) => {
  test.setTimeout(2 * REAL);
  expect(state.botId, "step b made Sam's bot").not.toBe("");
  const sam = await samInDm(browser);

  // The default model serves the DM.
  expect(await servingModel(sam.page, "which model serves this? [[echo-model]] (m1)")).toBe("mock-1");

  // The bot's allowlist: its default and mock-2 (mock-3 is declared on the provider but not allowed).
  const allowed = cellStep("allow", "mock-2");
  expect(allowed.allow).toEqual(["fake/mock-1", "fake/mock-2"]);

  // The plugin's patcher switches this session's model; the bot's own default stays as it was.
  const patched = cellStep("patch", "mock-2");
  expect(patched.result).toEqual({ ok: true });
  expect(patched.primaryAfter, "the patch touches the session only").toBe("fake/mock-1");
  expect(
    await servingModel(sam.page, "which model serves this now? [[echo-model]] (m2)"),
    "the next turn of the same session is served by the patched model",
  ).toBe("mock-2");

  // A model outside the allowlist is refused by OpenClaw; the session keeps the second model.
  const refused = cellStep("refuse", "mock-3");
  expect(refused.result).toEqual({ ok: false, code: "model_patch_failed" });
  expect(String(refused.openclawError)).toContain("model not allowed");
  expect(await servingModel(sam.page, "and after the refusal? [[echo-model]] (m3)")).toBe("mock-2");

  // Back to the default, so the later steps run as before.
  expect(cellStep("reset").ok).toBe(true);
  expect(await servingModel(sam.page, "and after the reset? [[echo-model]] (m4)")).toBe("mock-1");
  await sam.context.close();
});

/** Step m2's second model: one more model on the same fake, under another provider of the bot catalog. */
const SECOND = {
  provider: "openai-compatible",
  modelId: "mock-2",
  cellRef: "openai-compatible/mock-2",
} as const;

test("m2. an automation with a model runs on it through the real plugin (07.24-26, D-24)", async ({
  browser,
}) => {
  test.setTimeout(2 * REAL);
  expect(state.botId, "step b made Sam's bot").not.toBe("");
  const admin = await apiAs(ADMIN);
  const samApi = await apiAs(SAM);
  let automationId = "";
  try {
    // The catalog gains a second model (the cell reaches the fake by its network alias).
    const provider = await admin.post("/api/v1/model-providers", {
      data: {
        provider: SECOND.provider,
        apiKey: "proof-key-not-secret",
        baseUrl: "http://fake-model:18999/v1",
        allowedModels: [SECOND.modelId],
        enabled: true,
      },
    });
    expect(provider.ok(), `add the second model: ${provider.status()} ${await provider.text()}`).toBe(true);

    // Sam saves an automation on it: his DM, a new chat each run. Nothing tells the cell about the automation.
    const before = new Set((await chatsOf(samApi, state.botId)).map((c) => c.id));
    const created = await samApi.post("/api/v1/automations", {
      data: {
        name: "Which model [[echo-model]]",
        agentId: state.botId,
        instructions: "Answer with the model that serves you. [[echo-model]]",
        trigger: { kind: "schedule", schedule: { cron: "0 8 * * *", timeZone: "Europe/Madrid" } },
        target: { kind: "dm" },
        dmDelivery: "new_chat",
        maxRunsPerDay: 24,
        model: { provider: SECOND.provider, modelId: SECOND.modelId },
      },
    });
    expect(created.status(), `create the automation: ${await created.text()}`).toBe(201);
    automationId = ((await created.json()) as { automation: { id: string } }).automation.id;

    // Run now: the plugin refreshes the snapshot, allows the model, switches the run's session, then dispatches.
    const run = await samApi.post(`/api/v1/automations/${automationId}/run`);
    expect(run.status(), `run now: ${await run.text()}`).toBe(202);
    const runId = ((await run.json()) as { runId: string }).runId;
    const settled = await waitRun(
      samApi,
      automationId,
      runId,
      (r) => ["answered", "failed", "no_reply", "skipped"].includes(r.status),
      REAL,
    );
    const fresh = (await chatsOf(samApi, state.botId)).filter((c) => !before.has(c.id));
    expect(fresh, "the run opened one new chat").toHaveLength(1);
    const replies = (await messagesOf(samApi, fresh[0]?.id ?? "")).filter((m) => m.authorKind === "agent");
    const served = replies.map((m) => /model=(\S+)/u.exec(m.body)?.[1]).find((m) => m !== undefined) ?? "";
    console.log(
      `[proof] m2 run ${settled.status}: ${replies.map((m) => m.body.slice(0, 160)).join(" | ") || "(no reply)"}`,
    );
    expect(served, "the run's answer names the automation's model").toBe(SECOND.modelId);
    expect(settled.status).toBe("answered");

    // Inside the cell: the bot's allowlist is its own model and the automation's, the model is declared on its
    // provider, and the bot's own model is still its primary (the switch was the run session's only).
    const cell = cellStep("inspect", SECOND.cellRef);
    expect([...((cell.allow as string[] | null) ?? [])].sort()).toEqual(
      ["fake/mock-1", SECOND.cellRef].sort(),
    );
    expect(cell.declared).toContain(SECOND.modelId);
    expect(cell.primary).toBe("fake/mock-1");
  } finally {
    if (automationId) await samApi.delete(`/api/v1/automations/${automationId}`).catch(() => undefined);
    await admin.delete(`/api/v1/model-providers/${SECOND.provider}`).catch(() => undefined);
    await samApi.dispose();
    await admin.dispose();
  }

  // The DM still runs on the bot's own model.
  const sam = await samInDm(browser);
  expect(await servingModel(sam.page, "and the DM after the run? [[echo-model]] (m5)")).toBe("mock-1");
  await sam.context.close();
});

// 07.33-32 (D-36, SPIKES S1). The original dispatch owns every answer. Even a late click cannot manufacture a second run.
test("s. a steer joins the running turn on the real cell", async () => {
  test.setTimeout(REAL);
  const url = process.env.OCW_PROOF_DB_URL;
  if (!url || new URL(url).pathname !== "/ocw_e2e")
    throw new Error("Only run through the isolated cell proof");
  expect(CELL).toMatch(/^ocw-proof(?:-[a-z0-9-]+)?-openclaw$/u);
  const pg = requireFromDb("pg") as { Client: new (o: { connectionString: string }) => PgClient };
  const db = new pg.Client({ connectionString: url });
  const sam = await apiAs(SAM);
  const base = `/api/v1/conversations/${state.dmId}/bot-queue`;
  const queue = async () => {
    const res = await sam.get(base);
    expect(res.ok()).toBe(true);
    return (await res.json()) as {
      runningEventId: string | null;
      steerable: boolean;
      items: Array<{ messageId: string; state: string; intoEventId: string | null }>;
    };
  };
  await db.connect();
  try {
    await expect.poll(async () => (await queue()).runningEventId, { timeout: 30_000 }).toBeNull();
    const capable = (await queue()).steerable;
    if (!capable && !process.env.PROOF_GREP) {
      const description = "the cell does not announce steer (STEER_SUPPORTED is false)";
      test.info().annotations.push({ type: "capability", description });
      test.skip(true, description);
    }
    await expect.poll(async () => (await queue()).steerable, { timeout: 20_000 }).toBe(true);
    const settle = Number(process.env.PROOF_STEER_SETTLE_MS ?? 1000);
    expect(Number.isSafeInteger(settle) && settle >= 0 && settle < 4000).toBe(true);
    const first = await postAs(sam, state.dmId, "[[slow]] Count slowly");
    const eventId = (await queue()).runningEventId;
    expect(eventId).toBeTruthy();
    // Wait inside the fake model's four-second stream, after the API has committed the turn.
    await new Promise((resolve) => setTimeout(resolve, settle));
    const second = await postAs(sam, state.dmId, "[[echo-model]] second");
    expect((await queue()).items.find((i) => i.messageId === second.id)?.state).toBe("queued");
    const steer = await sam.post(`${base}/${second.id}/steer`);
    expect(steer.status()).toBe(202);
    expect(await steer.json()).toEqual({ state: "steering" });
    await expect
      .poll(async () => (await queue()).items.find((i) => i.messageId === second.id), { timeout: 30_000 })
      .toMatchObject({ state: "steered", intoEventId: eventId });
    await expect.poll(async () => (await queue()).runningEventId, { timeout: 60_000 }).toBeNull();
    const logs = spawnSync("docker", ["logs", "--tail", "300", CELL], {
      encoding: "utf8",
      maxBuffer: 2_000_000,
    });
    expect(logs.status).toBe(0);
    const joined = await db.query<{ steer_event_id: string; audited: boolean }>(
      `select q.steer_event_id, exists(select 1 from app.audit_events a where a.action='agent.turn.steer'
          and a.metadata->>'messageId'=q.message_id::text and a.metadata->>'intoEventId'=q.into_event_id::text
          and a.metadata->>'outcome'='steered' and a.agent_id=q.agent_id and a.organization_id=q.organization_id) as audited
       from app.bot_chat_queue q where q.state='steered' and q.message_id=$1 and q.into_event_id=$2`,
      [second.id, eventId],
    );
    expect(joined.rows).toEqual([{ steer_event_id: expect.any(String), audited: true }]);
    expect(
      `${logs.stdout}${logs.stderr}`.includes(
        `turn ${eventId}: steer steered (${joined.rows[0]?.steer_event_id})`,
      ),
    ).toBe(true);
    const turns = await db.query<{ event_id: string; answered: boolean }>(
      `select t.event_id,
    exists(select 1 from app.messages m where m.turn_event_id=t.event_id and m.author_id=t.agent_id and m.body like '%model=%') as answered
    from app.agent_turns t where t.conversation_id=$1 and t.message_id=any($2::uuid[])`,
      [state.dmId, [first.id, second.id]],
    );
    expect(turns.rows).toEqual([{ event_id: eventId, answered: true }]);
    const usage = await db.query<{ input_tokens: number; output_tokens: number }>(
      "select input_tokens,output_tokens from app.ai_usage_records where kind='agent_turn' and subject_id=$1",
      [eventId],
    );
    expect(usage.rows).toHaveLength(1);
    expect(usage.rows[0]?.input_tokens).toBeGreaterThanOrEqual(100);
    expect(usage.rows[0]?.output_tokens).toBeGreaterThan(0);
    const last = await postAs(sam, state.dmId, "[[slow]] Count again");
    const late = await postAs(sam, state.dmId, "[[echo-model]] late");
    expect((await queue()).items.find((i) => i.messageId === late.id)?.state).toBe("queued");
    await expect
      .poll(
        async () =>
          (
            await db.query(
              "select 1 from app.agent_turns where message_id=$1 and agent_id=$2 and done_at is not null",
              [last.id, state.botId],
            )
          ).rows.length,
        { timeout: 60_000 },
      )
      .toBe(1);
    const refused = await sam.post(`${base}/${late.id}/steer`);
    const reply = (await refused.json()) as { code?: string };
    if (refused.status() === 409) expect(["not_queued", "not_running"]).toContain(reply.code);
    else {
      expect(refused.status()).toBe(202);
      await expect
        .poll(
          async () =>
            (
              await db.query(
                "select 1 from app.audit_events where action='agent.turn.steer' and metadata->>'messageId'=$1 and metadata->>'outcome'='declined'",
                [late.id],
              )
            ).rows.length,
          { timeout: 30_000 },
        )
        .toBe(1);
    }
    const verdict = refused.status() === 409 ? reply.code : "declined";
    console.log(`Late steer outcome ${verdict}`);
    await expect
      .poll(async () => (await queue()).items.find((i) => i.messageId === late.id)?.state, {
        timeout: 60_000,
      })
      .toBe("dispatched");
    await expect.poll(async () => (await queue()).runningEventId, { timeout: 60_000 }).toBeNull();
    const next = await db.query<{ event_id: string; answers: number }>(
      `select t.event_id, (select count(*)::int from app.messages m where m.turn_event_id=t.event_id
         and m.author_id=t.agent_id and m.body like '%model=%') as answers
       from app.agent_turns t where t.conversation_id=$1 and t.message_id=$2 and t.done_at is not null`,
      [state.dmId, late.id],
    );
    expect(next.rows).toEqual([{ event_id: expect.any(String), answers: 1 }]);
    expect(next.rows[0]?.event_id).not.toBe(eventId);
  } finally {
    await db.end();
    await sam.dispose();
  }
});

test("c0. before any install Sam can switch internet off and neither web search tool is offered", async ({
  browser,
}) => {
  test.setTimeout(REAL);
  const admin = await apiAs(ADMIN);
  expect(await plugins(admin), "nothing installed yet").toEqual([]);
  await admin.dispose();
  const sam = await samInDm(browser);
  const sheet = await openBotSettings(sam.page);
  const internet = sheet.getByTestId("capability-internet");
  await expect(internet).toBeEnabled();
  if (await internet.isChecked()) {
    const saved = sam.page.waitForResponse(
      (r) =>
        r.url().endsWith(`/api/v1/agents/${state.botId}/capabilities`) && r.request().method() === "PATCH",
    );
    await internet.click();
    expect((await saved).ok()).toBe(true);
  }
  await expect(internet).not.toBeChecked();
  await sam.page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  const reply = await askBot(
    sam.page,
    'search before install [[call web_search {"query":"OpenClaw"}]]',
    "Tool web_search not offered",
  );
  expect(reply, "internet is off").not.toMatch(/\[tools:[^\]]*\b(?:ocw_)?web_search\b/);
  const rows = await auditRows();
  expect(rows.filter((r) => r.action === "bot.tool_call" && r.tool === "web_search")).toEqual([]);
  await bothThemes(sam.page, "proof-before-install");
  await sam.context.close();
});

test("c. the admin reviews DuckDuckGo on the real ClawHub and installs the pinned version", async ({
  browser,
}) => {
  test.setTimeout(2 * REAL);
  const admin = await apiAs(ADMIN);
  const boss = await openAs(browser, ADMIN, PROJECT);
  const page = boss.page;
  await page.goto(`${BASE_URL}/settings/marketplace`);
  await expect(page.getByTestId("marketplace-browser")).toBeVisible();
  await page.getByTestId("marketplace-search").fill("duckduckgo");
  const entry = page.locator(`[data-testid="marketplace-entry"][data-package="${DUCKDUCKGO}"]`);
  await expect(entry).toBeVisible({ timeout: 60_000 });
  // OCW_BUNDLED_PLUGINS=none: nothing is built in, the plugin must come from the marketplace.
  await expect(entry.getByTestId("entry-bundled")).toHaveCount(0);
  await entry.click();
  const sheet = page.getByTestId("plugin-review-sheet");
  await expect(sheet.getByTestId("plugin-risk")).toBeVisible({ timeout: 60_000 });

  // Pin the reviewed version (ClawHub may list newer ones).
  if (!(await sheet.getByTestId("plugin-version").innerText()).includes(DDG_VERSION)) {
    await sheet.getByTestId("plugin-version").click();
    await page.getByRole("option", { name: new RegExp(`^${DDG_VERSION.replaceAll(".", "\\.")}`) }).click();
  }
  await expect(sheet.getByTestId("plugin-version")).toContainText(DDG_VERSION);
  await expect(sheet.getByTestId("plugin-publisher")).toContainText(/openclaw/i);
  await expect(sheet.getByTestId("plugin-channel")).toHaveText("Official");
  await expect(sheet.getByTestId("surface-providers")).toContainText("web search: duckduckgo");
  await expect(sheet.getByTestId("plugin-risk")).toHaveAttribute("data-risk", "medium");
  await expect(sheet.locator('[data-testid="risk-reason"][data-code="network_provider"]')).toBeVisible();
  await expect(sheet.getByTestId("plugin-install")).toHaveText(`Install ${DDG_VERSION}`);
  await bothThemes(page, "proof-marketplace-review");

  // The approval re-reads ClawHub live: a slow or failing ClawHub answers 503, so retry a few times.
  for (let attempt = 1; ; attempt++) {
    const answered = page.waitForResponse(
      (r) => r.url().endsWith("/api/v1/marketplace/installs") && r.request().method() === "POST",
      { timeout: 60_000 },
    );
    await sheet.getByTestId("plugin-install").click();
    const res = await answered;
    if (res.ok()) break;
    console.log(`[proof] install attempt ${attempt}: HTTP ${res.status()} ${await res.text()}`);
    expect(attempt, "ClawHub kept refusing the approval").toBeLessThan(4);
    await page.waitForTimeout(15_000);
    await expect(sheet.getByTestId("plugin-install")).toBeEnabled({ timeout: 60_000 });
  }
  await expect(sheet).toBeHidden();

  // The real executor downloads, verifies the digest, passes the install gate, and reports.
  const row = installedRow(page);
  await expect(row.getByTestId("plugin-status")).toHaveText("Installed", { timeout: REAL });
  await expect(row).toContainText(`v${DDG_VERSION}`);
  await page.getByTestId("marketplace-search").fill("");
  await row.scrollIntoViewIfNeeded();
  await bothThemes(page, "proof-plugin-installed");
  const installed = (await auditRows()).find((r) => r.action === "plugin.installed");
  expect(installed, "plugin.installed audited").toBeTruthy();
  state.installedAt = installed?.at ?? "";
  expect((await plugins(admin)).map((p) => [p.packageName, p.version, p.status])).toEqual([
    [DUCKDUCKGO, DDG_VERSION, "installed"],
  ]);
  await admin.dispose();
  await boss.context.close();
});

test("d. Sam turns internet on and the API handles the search while the plugin is installed", async ({
  browser,
}) => {
  test.setTimeout(2 * REAL);
  const sam = await samInDm(browser);
  const sheet = await openBotSettings(sam.page);
  await expect(sheet.getByTestId("capability-reason-internet")).toHaveCount(0, { timeout: 30_000 });
  await expect(sheet.getByTestId("capability-internet")).toBeEnabled();
  const saved = sam.page.waitForResponse(
    (r) => r.url().endsWith(`/api/v1/agents/${state.botId}/capabilities`) && r.request().method() === "PATCH",
  );
  await sheet.getByTestId("capability-internet").click();
  expect((await saved).ok()).toBe(true);
  await expect(sheet.getByTestId("capability-internet")).toBeChecked();
  await sam.page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  const reply = await askBot(
    sam.page,
    'who was Clara Campoamor? [[call ocw_web_search {"queries":["Clara Campoamor"],"kind":"quick_fact"}]]',
    "Tool ocw_web_search said:",
  );
  console.log(`[proof] web search reply: ${reply}`);
  const said = reply.split("Tool ocw_web_search said:")[1]?.split("[tools:")[0]?.trim() ?? "";
  expect(said.length, "the search returned text").toBeGreaterThan(0);
  expect(reply).toMatch(/\[tools:[^\]]*\bocw_web_search\b/);
  expect(reply).not.toMatch(/\[tools:[^\]]*\bweb_(?:search|fetch)\b/);

  await expect
    .poll(
      async () => {
        const rows = await auditRows();
        const call = rows.find(
          (r) =>
            r.action === "bot.tool_call" &&
            r.tool === "ocw_web_search" &&
            r.result === "success" &&
            r.at > state.installedAt,
        );
        if (!call?.eventId || call.target !== null) return "";
        const done = rows.find(
          (r) => r.action === "bot.tool_call.completed" && r.tool === call.tool && r.eventId === call.eventId,
        );
        const search = rows.find(
          (r) => r.action === "web.search" && r.result === "success" && r.eventId === call.eventId,
        );
        return `${done?.status} ${search?.status} ${search?.provider} ${search?.resultCount}`;
      },
      { timeout: 30_000 },
    )
    .toMatch(/^ok results wikipedia [1-9]/);
  await bothThemes(sam.page, "proof-web-search-reply");
  await sam.context.close();
});

test("e. the admin registers an MCP server; Sam's bot calls its tool in the same chat", async ({
  browser,
}) => {
  test.setTimeout(2 * REAL);
  const admin = await apiAs(ADMIN);
  const boss = await openAs(browser, ADMIN, PROJECT);
  const page = boss.page;
  await page.goto(`${BASE_URL}/settings/mcp-servers`);
  await page.getByTestId("mcp-add").first().click();
  const dialog = page.getByTestId("mcp-server-dialog");
  await dialog.getByTestId("mcp-name").fill(MCP_NAME);
  await dialog.getByTestId("mcp-url").fill(MCP_URL);
  await dialog.getByTestId("mcp-add-header").click();
  await dialog.getByTestId("mcp-header-value").fill(`Bearer ${MCP_TOKEN}`);
  await dialog.getByTestId("mcp-save").click();
  await expect(dialog).toBeHidden();

  // The real cell probes it with the official MCP SDK client.
  const card = page.locator(`[data-testid="mcp-server"][data-name="${MCP_NAME}"]`);
  await expect(card.getByTestId("mcp-status")).toHaveText("Ready", { timeout: REAL });
  await card.getByTestId("mcp-details").click();
  await expect(card.locator('[data-testid="mcp-tool"][data-tool="echo"]')).toBeVisible();
  await expect(card.locator('[data-testid="mcp-tool"][data-tool="write_note"]')).toBeVisible();
  const personal = card.getByTestId("mcp-flag-personalAllowed");
  await personal.click();
  await expect(personal).toBeChecked();
  expect(await page.content()).not.toContain(MCP_TOKEN);
  await bothThemes(page, "proof-mcp-ready");
  const list = (await (await admin.get("/api/v1/mcp-servers")).json()) as {
    servers: Array<{ name: string; safeName: string }>;
  };
  state.safe = list.servers.find((s) => s.name === MCP_NAME)?.safeName ?? "";
  expect(state.safe).not.toBe("");
  await boss.context.close();
  await admin.dispose();

  // Sam turns echo on for his bot and uses it in the same private chat.
  const echo = `${state.safe}__echo`;
  const sam = await samInDm(browser);
  const sheet = await openBotSettings(sam.page);
  await sheet
    .locator(`[data-testid="tool-source"][data-source="${MCP_NAME}"]`)
    .getByTestId("tool-source-toggle")
    .click();
  const row = sheet.getByTestId("tools-section").locator(`[data-testid="tool-row"][data-tool="${echo}"]`);
  await expect(row.getByTestId("tool-switch")).toBeEnabled();
  await row.getByTestId("tool-switch").click();
  await expect(row.getByTestId("tool-switch")).toBeChecked();
  await sam.page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();

  const reply = await askBot(
    sam.page,
    'echo it [[call echo {"text":"real cell proof"}]]',
    "echo: real cell proof",
  );
  console.log(`[proof] MCP reply: ${reply}`);
  expect(reply).toContain(echo);
  await expect
    .poll(
      async () =>
        (await auditRows()).find(
          (r) => r.action === "bot.tool_call" && r.tool === echo && r.result === "success",
        )?.target ?? "",
      { timeout: 30_000 },
    )
    .toBe(state.safe);
  await bothThemes(sam.page, "proof-mcp-reply");
  await sam.context.close();
});

test("f. after DuckDuckGo is uninstalled Sam still has only workspace search", async ({ browser }) => {
  test.setTimeout(2 * REAL);
  const admin = await apiAs(ADMIN);
  const boss = await openAs(browser, ADMIN, PROJECT);
  await boss.page.goto(`${BASE_URL}/settings/marketplace`);
  const row = installedRow(boss.page);
  await row.getByTestId("plugin-uninstall").click();
  await boss.page.getByTestId("plugin-uninstall-confirm").click();
  await expect(row).toHaveCount(0, { timeout: REAL });
  expect(await plugins(admin)).toEqual([]);
  await boss.context.close();
  await admin.dispose();

  const sam = await samInDm(browser);
  const reply = await askBot(
    sam.page,
    'search after uninstall [[call web_search {"query":"OpenClaw"}]]',
    "Tool web_search not offered",
  );
  console.log(`[proof] after uninstall: ${reply}`);
  expect(reply).not.toMatch(/\[tools:[^\]]*\bweb_(?:search|fetch)\b/);
  expect(reply).toMatch(/\[tools:[^\]]*\bocw_web_search\b/);
  const sheet = await openBotSettings(sam.page);
  await expect(sheet.getByTestId("capability-internet")).toBeChecked();
  await sam.page.keyboard.press("Escape");
  await bothThemes(sam.page, "proof-after-uninstall");
  await sam.context.close();

  const actions = (await auditRows()).map((r) => r.action);
  for (const a of [
    "plugin.install_requested",
    "plugin.installed",
    "plugin.uninstall_requested",
    "plugin.uninstalled",
  ]) {
    expect(actions, a).toContain(a);
  }
});
