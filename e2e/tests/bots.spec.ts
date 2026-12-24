import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, request, test } from "@playwright/test";
import { ModelProviderList, UpsertModelProviderRequest } from "../../packages/contracts/src/agent.ts";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { ADMIN, API_URL, shot } from "./env";

/**
 * Bots: Settings › Models (fake key) → one-click bot from a preset → provisioning → ready when the (fake)
 * OpenClaw cell acks over the Agent Channel API → add to channel. When chat is deployed, also mention → reply.
 * The fake plugin (e2e/support/fake-cell-plugin.ts) stands in for apps/openclaw-channel; no model is called.
 */

function cellToken(): string {
  if (process.env.OCW_CELL_TOKEN) return process.env.OCW_CELL_TOKEN;
  const file = join(import.meta.dirname, "..", "..", ".env");
  const line = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .find((l) => l.startsWith("OCW_CELL_TOKEN="))
    : undefined;
  return line?.slice("OCW_CELL_TOKEN=".length).trim() ?? "";
}

async function login(page: Page, next: string) {
  await page.goto(next);
  await expect(page.getByTestId("login-form")).toBeVisible();
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expect(page.getByTestId("app-shell")).toBeVisible();
}

/** This UI has no endpoint field for Anthropic. An organization key can also be used for
 * automatic titles after the bot test, even when the bot itself uses the mock model. */
async function localProviderFixture(page: Page) {
  const baseUrl = process.env.OCW_E2E_FAKE_URL ?? "http://fake-model:18999";
  if (
    baseUrl !== "http://fake-model:18999" &&
    (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(baseUrl) || new URL(baseUrl).origin !== baseUrl)
  )
    throw new Error("Expected the isolated fake model");
  const path = "/api/v1/model-providers";
  const read = async () => {
    const response = await page.request.get(`${API_URL}${path}`);
    expect(response.status()).toBe(200);
    const list = ModelProviderList.parse(await response.json());
    expect(list.mockEnabled).toBe(true);
    const row = list.providers.find((item) => item.provider === "anthropic");
    if (row && row.baseUrl !== baseUrl && row.baseUrl !== `${baseUrl}/v1`)
      throw new Error("Refusing to use a provider outside the local fixture");
    return row;
  };
  const previous = await read();
  if (!previous) {
    await page.route(`**${path}`, async (route) => {
      const req = route.request();
      if (req.method() !== "POST") return route.continue();
      const body = UpsertModelProviderRequest.parse(req.postDataJSON());
      if (body.provider !== "anthropic" || body.apiKey !== fakeKey || body.baseUrl) return route.abort();
      await route.continue({ postData: JSON.stringify({ ...body, baseUrl }) });
    });
  }
  return { previous, read };
}

const fakeKey = "sk-ant-e2e-fake-key-not-real-0000";

test("models → one-click bot → ready via the cell → add to channel", async ({ page }, info) => {
  const tag = info.project.name === "mobile" ? "390" : "1440";
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");
  const plugin = new FakeCellPlugin({ apiUrl: API_URL, token, autoAck: true, autoReply: true });

  try {
    // ---- Settings › Models: exercise the real form with a disposable local provider.
    await login(page, "/settings/models");
    const anthropic = page.getByTestId("provider-anthropic");
    await expect(anthropic).toBeVisible();
    const provider = await localProviderFixture(page);
    if (!provider.previous) {
      await shot(page, `bots-models-empty-${tag}`);
      await page.getByTestId("connect-anthropic").click();
      await expect(page.getByTestId("connect-provider-dialog")).toBeVisible();
      await page.getByTestId("provider-api-key").fill(fakeKey);
      await shot(page, `bots-models-connect-${tag}`);
      await page.getByTestId("save-provider").click();
    }
    await expect(anthropic.getByText("Connected")).toBeVisible();
    await expect(anthropic.getByText("Claude Sonnet 5.5")).toBeVisible();
    expect((await provider.read())?.hasKey).toBe(true);
    await expect(page.getByText(fakeKey)).toHaveCount(0);
    await shot(page, `bots-models-${tag}`);

    // ---- One-click bot from a preset, on the never-metered mock model
    const name = tag === "390" ? "Atlas" : "Nova";
    // Re-runnable: remove bots left by a previous run of this spec.
    const existing = (await (await page.request.get(`${API_URL}/api/v1/agents`)).json()) as {
      agents: Array<{ id: string; name: string }>;
    };
    for (const a of existing.agents.filter((x) => x.name === name)) {
      await page.request.delete(`${API_URL}/api/v1/agents/${a.id}`);
    }
    await page.goto("/bots");
    await expect(page.getByRole("heading", { name: "Specialists", exact: true })).toBeVisible();
    await page.getByTestId("new-bot").click();
    const sheet = page.getByTestId("new-bot-sheet");
    await expect(sheet.getByTestId("bot-presets")).toBeVisible();
    await shot(page, `bots-new-presets-${tag}`);
    await sheet.getByTestId("preset-product-manager").click();
    await sheet.getByTestId("bot-name").fill(name);
    await expect(sheet.getByTestId("bot-username")).toHaveValue(name.toLowerCase());
    await sheet.getByTestId("bot-model").click();
    await page.getByRole("option", { name: /Mock model/ }).click();
    await shot(page, `bots-new-form-${tag}`);
    await sheet.getByTestId("create-bot").click();
    await expect(sheet).toBeHidden();

    const card = page.getByTestId("bot-card").filter({ hasText: name }).first();
    await expect(card).toBeVisible();
    await expect(page.getByRole("button", { name: "New specialist", exact: true })).toHaveCount(1);
    const username = (await card.getAttribute("data-username")) ?? "";
    expect(username.startsWith(name.toLowerCase())).toBe(true);
    // Before any cell is connected it stays provisioning (unless an old cell is still connected).
    await expect(card.getByTestId("bot-status")).toHaveAttribute("data-status", /provisioning|ready/);
    await shot(page, `bots-gallery-provisioning-${tag}`);

    // ---- The OpenClaw cell (fake plugin) syncs config and acks → the chip flips live, no reload
    await plugin.start();
    await expect(card.getByTestId("bot-status")).toHaveAttribute("data-status", "ready", { timeout: 15_000 });
    await shot(page, `bots-gallery-${tag}`);

    // ---- Detail sheet
    await card.getByRole("button", { name }).click();
    await expect(page.getByTestId("bot-detail-sheet")).toBeVisible();
    await shot(page, `bots-detail-${tag}`);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("bot-detail-sheet")).toBeHidden();

    // ---- Add to channel (chat owns channels; tolerated when chat is not deployed)
    await card.getByTestId("add-to-channel").click();
    const dialog = page.getByTestId("add-to-channel-dialog");
    await expect(dialog).toBeVisible();
    await shot(page, `bots-add-to-channel-${tag}`);
    const hasChat = (await page.request.get(`${API_URL}/api/v1/channels`)).status() === 200;
    // #general: the admin is a member there (other specs' channels may be ones the admin cannot add bots to).
    const general = dialog
      .getByTestId("channel-option")
      .filter({ has: page.getByText("general", { exact: true }) });
    if (hasChat) await expect(dialog.getByTestId("channel-option").first()).toBeVisible();
    if (hasChat && (await general.count()) > 0) {
      await general.first().click();
      await dialog.getByTestId("confirm-add-to-channel").click();
      await expect(dialog).toBeHidden();
    } else {
      await page.keyboard.press("Escape");
    }

    // ---- Bots runtime: connected
    await page.goto("/settings/bots-runtime");
    await expect(page.getByTestId("cell-status")).toHaveAttribute("data-connected", "true");
    await shot(page, `bots-runtime-${tag}`);

    // ---- Bots runtime: paused (OpenClaw's restart-loop breaker held the channel back; the cell says why)
    await plugin.stop();
    await expect(page.getByTestId("cell-status")).toHaveAttribute("data-connected", "false", {
      timeout: 15_000,
    });
    const paused = {
      reason: "restart_loop_breaker",
      detail: "6 unclean restarts within 5 min",
      resumeAt: new Date(Date.now() + 90_000).toISOString(),
    };
    expect((await plugin.request("POST", "/runtime", { paused })).status).toBe(200);
    const status = page.getByTestId("cell-status");
    await expect(status).toHaveAttribute("data-paused", "restart_loop_breaker");
    await expect(status).toContainText("Paused");
    await expect(status).toContainText("6 unclean restarts within 5 min");
    await shot(page, `bots-runtime-paused-${tag}`);
    // The channel starts again: its connection clears the pause.
    await plugin.start();
    await expect(status).toHaveAttribute("data-connected", "true", { timeout: 15_000 });
    await expect(status).not.toHaveAttribute("data-paused", /.+/);

    // ---- Dark mode review shots
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/bots");
    await expect(card.getByTestId("bot-status")).toHaveAttribute("data-status", "ready");
    await shot(page, `bots-gallery-dark-${tag}`);
    await page.goto("/settings/models");
    await expect(page.getByTestId("provider-anthropic").getByText("Connected")).toBeVisible();
    await shot(page, `bots-models-dark-${tag}`);
    await page.emulateMedia({ colorScheme: "light" });

    // ---- Mention → reply (only once chat is merged: B1's REST surface)
    if (hasChat) {
      const agents = (await (await page.request.get(`${API_URL}/api/v1/agents`)).json()) as {
        agents: Array<{ id: string; username: string }>;
      };
      const agent = agents.agents.find((a) => a.username === username);
      expect(agent).toBeTruthy();
      const channelName = `bots-e2e-${tag}-${Date.now().toString(36)}`;
      const created = await page.request.post(`${API_URL}/api/v1/channels`, { data: { name: channelName } });
      expect(created.ok()).toBe(true);
      const channel = (await created.json()) as { id: string };
      expect(
        (
          await page.request.post(`${API_URL}/api/v1/channels/${channel.id}/members`, {
            data: { kind: "agent", id: agent!.id },
          })
        ).ok(),
      ).toBe(true);
      const posted = await page.request.post(`${API_URL}/api/v1/conversations/${channel.id}/messages`, {
        data: {
          body: `@${username} what should we build first?`,
          mentions: [{ kind: "agent", id: agent!.id }],
        },
      });
      expect(posted.ok()).toBe(true);
      await plugin.waitUntil(() => plugin.replies.length > 0, 15_000);
      expect(plugin.replies[0]!.mention.message.author.displayName).toBe(ADMIN.name);

      // The reply is in the thread, attributed to the bot, with the structured identity it received.
      await page.goto(`/chat/${channel.id}`);
      await page.getByTestId("thread-summary").first().click();
      const thread = page.getByTestId("thread-panel");
      await expect(thread.getByText(`Asked by ${ADMIN.name}`)).toBeVisible();
      await shot(page, `bots-reply-thread-${tag}`);
    }
  } finally {
    await plugin.stop();
  }
});

const BASE_URL = process.env.OCW_E2E_BASE_URL ?? "http://localhost:3000";
const DEV = { name: "Dana Developer", email: "dana@ocw.test", password: "dana-e2e-password-123" };

/** A developer account (invite + accept through the API on the first run). */
async function ensureDeveloper() {
  const admin = await request.newContext({ baseURL: API_URL, extraHTTPHeaders: { origin: BASE_URL } });
  try {
    const signIn = await admin.post("/api/auth/sign-in/email", {
      data: { email: ADMIN.email, password: ADMIN.password },
    });
    expect(signIn.ok(), "admin sign in").toBe(true);
    const members = (await (await admin.get("/api/v1/members")).json()).members as Array<{ email: string }>;
    if (members.some((m) => m.email === DEV.email)) return;
    const inv = await (
      await admin.post("/api/v1/invitations", { data: { email: DEV.email, role: "developer" } })
    ).json();
    const anon = await request.newContext({ baseURL: API_URL, extraHTTPHeaders: { origin: BASE_URL } });
    const res = await anon.post(`/api/v1/invitations/${inv.id}/accept`, {
      data: { name: DEV.name, password: DEV.password },
    });
    expect(res.ok(), "accept invitation").toBe(true);
    await anon.dispose();
  } finally {
    await admin.dispose();
  }
}

test("a developer sees the bots gallery without management controls", async ({ page }, info) => {
  const tag = info.project.name === "mobile" ? "390" : "1440";
  await ensureDeveloper();
  await page.goto("/bots");
  await expect(page.getByTestId("login-form")).toBeVisible();
  await page.getByLabel("Email").fill(DEV.email);
  await page.getByLabel("Password", { exact: true }).fill(DEV.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expect(page.getByTestId("app-shell")).toBeVisible();
  await page.goto("/bots");
  await expect(page.getByRole("heading", { name: "Specialists", exact: true })).toBeVisible();
  // Bot management, the runtime banner and the provider link come from the caller's permissions.
  await expect(page.getByTestId("new-bot")).toHaveCount(0);
  await expect(page.getByTestId("new-bot-empty")).toHaveCount(0);
  await expect(page.getByTestId("runtime-offline")).toHaveCount(0);
  await shot(page, `bots-gallery-developer-${tag}`);
  // The detail sheet is read-only (the admin test above leaves at least one bot).
  const card = page.getByTestId("bot-card").first();
  if ((await card.count()) > 0) {
    await card.getByRole("button").first().click();
    await expect(page.getByTestId("bot-detail-sheet")).toBeVisible();
    await expect(page.getByTestId("save-bot")).toHaveCount(0);
    await expect(page.getByTestId("delete-bot")).toHaveCount(0);
    await expect(page.getByTestId("bot-enabled")).toHaveCount(0);
    await shot(page, `bots-detail-developer-${tag}`);
    await page.keyboard.press("Escape");
  }

  await page.goto("/settings/models");
  await expect(page.getByText("Only workspace admins can manage model providers.")).toBeVisible();
  await expect(page.getByTestId("provider-anthropic")).toHaveCount(0);
  await page.goto("/settings/bots-runtime");
  await expect(page.getByText("Only workspace admins can manage the bots runtime.")).toBeVisible();
  await expect(page.getByTestId("cell-status")).toHaveCount(0);
});
