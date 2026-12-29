import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { CreatePersonalBotResponse } from "../../packages/contracts/src/agent";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { freshTeamBot } from "../support/bot-tools";
import { messageRow } from "../support/chat";
import { FakeCellPlugin } from "../support/fake-cell-plugin";
import { ADMIN, API_URL, shot } from "./env";

/**
 * Personal bots (03.1-01, SC1), in the Agent section since 07.23 (D-01, R13, UI-SPEC § 9.1-9.2): a Developer creates a
 * personal agent in one click from Agent, its first chat (the old private DM) opens there, and the agent answers a
 * plain message (no @mention) as one flat reply. The chat is listed in the Agent section and no longer in the Chat
 * sidebar, where a team bot's DM stays; the old `/chat/dm/<id>?m=<msg>` link lands on the same message in the Agent
 * section. The fake cell (e2e/support/fake-cell-plugin.ts) stands in for OpenClaw; nobody else, the admin included,
 * can read the chat.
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

/**
 * 07.26 (D-01, D-44): a new personal agent starts its onboarding interview by itself. This spec is not about the
 * interview, so the owner skips it right after creating the agent (`POST /agents/:id/onboarding { action: "skip" }`):
 * the start job then finds no running interview and posts nothing in the first chat.
 */
async function skipInterview(api: APIRequestContext, agentId: string): Promise<void> {
  const res = await api.post(`/api/v1/agents/${agentId}/onboarding`, { data: { action: "skip" } });
  expect(res.ok(), `skip the interview: ${res.status()}`).toBe(true);
  expect(((await res.json()) as { status: string | null }).status).toBe("skipped");
}

async function bothThemes(page: Page, name: string) {
  await shot(page, name);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, `${name}-dark`);
  await page.emulateMedia({ colorScheme: "light" });
}

test.describe.configure({ mode: "serial" });

test("personal bot: one click in Agent → its first chat → answers without @mention; out of the Chat sidebar; old links redirect; invisible to others", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const tag = mobile ? "390" : "1440";
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");

  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  // Re-runnable: remove Sam's personal bots left by an earlier project or run. Only Sam sees them in
  // GET /agents (03.1-02); deleting them as their owner.
  const samApi = await apiAs(SAM);
  const listed = (await (await samApi.get("/api/v1/agents")).json()) as {
    agents: Array<{ id: string; scope: string; ownerUserId: string | null }>;
  };
  for (const a of listed.agents.filter((x) => x.scope === "personal" && x.ownerUserId === samId)) {
    expect((await samApi.delete(`/api/v1/agents/${a.id}`)).ok()).toBe(true);
  }
  // A team bot's DM of Sam's: it stays in the Chat sidebar while the personal agent's leaves (UI-SPEC § 9.1).
  const teamBot = mobile ? "Front desk mobile" : "Front desk";
  const teamBotId = await freshTeamBot(admin, teamBot);
  expect((await samApi.post(`/api/v1/agents/${teamBotId}/dm`)).ok(), "Sam opens the team bot's DM").toBe(
    true,
  );

  const plugin = new FakeCellPlugin({ apiUrl: API_URL, token, autoAck: true, autoReply: true });
  await plugin.start();
  try {
    const { context, page } = await openAs(browser, SAM, project);

    // ---- the Chat sidebar no longer offers the personal bot (D-01); Agent creates it in one click
    if (mobile) await page.getByTestId("mobile-nav-trigger").click();
    await expect(page.getByTestId("dm-section")).toContainText("Direct messages");
    await expect(page.getByTestId("create-personal-bot")).toHaveCount(0);
    await page.getByTestId("nav-agent").filter({ visible: true }).first().click();
    await expect(page).toHaveURL(`${BASE_URL}/agent`);
    await expect(page.getByTestId("agent-empty")).toHaveAttribute("data-case", "create");
    const create = page.getByTestId("onboarding-start");
    await expect(create).toBeVisible();
    await shot(page, `personal-bot-sidebar-empty-${tag}`);
    const created = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/v1/agents/personal" && r.request().method() === "POST",
    );
    await create.click();

    // ---- one click → its onboarding stage (phase 35, D-05); the interview skipped, the stage gives way to its first
    // chat (the private DM) in the Agent section
    const result = await created;
    expect(result.ok(), `create the personal bot: ${result.status()}`).toBe(true);
    const { agent, dmId } = CreatePersonalBotResponse.parse(await result.json());
    await expect(page).toHaveURL(/\/agent\/[0-9a-f-]{36}\/welcome$/, { timeout: 15_000 });
    const [, botId = ""] = new URL(page.url()).pathname.match(/^\/agent\/([0-9a-f-]{36})\/welcome$/) ?? [];
    expect(botId, "the stage of the created bot").toBe(agent.id);
    await skipInterview(samApi, botId);
    await expect(page).toHaveURL(`${BASE_URL}/agent/${botId}/c/${dmId}`, { timeout: 15_000 });
    await expect(page.getByTestId("agent-chat-header")).toBeVisible();
    await expect(page.getByTestId("agent-chat-title")).toHaveText("First chat");
    const intro = page.getByTestId("dm-intro");
    await expect(intro).toHaveText("Only you can read this chat.");

    // ---- a plain message (no @) gets one flat reply from the bot
    const box = page.getByTestId("composer");
    await box.click();
    await box.fill("hello there");
    await box.press("Enter");
    const reply = page
      .locator('[data-testid="message"][data-author-kind="agent"]')
      .filter({ hasText: "Asked by Sam Lee" });
    await expect(reply.first()).toBeVisible({ timeout: 10_000 });
    const prompt = page
      .locator('[data-testid="message"][data-outgoing="true"]')
      .filter({ hasText: "hello there" });
    await expect(prompt).toBeVisible();
    await expect(prompt.getByTestId("message-author")).toHaveCount(0);
    const author = reply.first().getByTestId("message-author");
    await expect(author).toHaveCount(0);
    const left = await reply.first().evaluate((el) => el.getBoundingClientRect().left);
    const right = await prompt
      .getByText("hello there", { exact: true })
      .evaluate((el) => el.getBoundingClientRect().left);
    expect(right).toBeGreaterThan(left);
    await expect(page.getByTestId("thread-summary")).toHaveCount(0);
    const delivered = plugin.events.filter(
      (e) =>
        e.type === "agent.mention.v1" &&
        (e.data as { conversation?: { id?: string } }).conversation?.id === dmId,
    );
    expect(delivered).toHaveLength(1);
    const askedId = await page
      .locator('[data-testid="message"]:not([data-author-kind="agent"])')
      .filter({ hasText: "hello there" })
      .first()
      .getAttribute("data-message-id");
    expect(askedId, "Sam's message id").toBeTruthy();
    await bothThemes(page, `personal-bot-dm-${tag}`);

    // ---- the chat is listed in the Agent section (the current row on a wide screen, the list screen on a phone)
    if (mobile) {
      await page.getByTestId("agent-back").click();
      await expect(page).toHaveURL(`${BASE_URL}/agent/${botId}`);
    }
    const row = page.locator(`[data-testid="agent-chat-row"][data-chat-id="${dmId}"]`);
    await expect(row).toBeVisible();
    if (!mobile) await expect(row.getByRole("link")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("agent-name")).toHaveText("Sam's assistant");

    // ---- … and not in the Chat sidebar, where the team bot's DM stays
    await page.goto(`${BASE_URL}/chat`);
    if (mobile) await page.getByTestId("mobile-nav-trigger").click();
    await expect(page.getByTestId("dm-section")).toBeVisible();
    await expect(page.getByTestId("dm-link").filter({ hasText: teamBot })).toBeVisible();
    await expect(page.getByTestId("dm-link").filter({ hasText: "Sam's assistant" })).toHaveCount(0);
    await expect(page.getByTestId("create-personal-bot")).toHaveCount(0);
    await bothThemes(page, `personal-bot-sidebar-${tag}`);
    if (mobile) await page.keyboard.press("Escape");

    // ---- the old DM link, with its message, lands on that message in the Agent section (UI-SPEC § 9.2)
    await page.goto(`${BASE_URL}/chat/dm/${dmId}?m=${askedId}`);
    await expect(page).toHaveURL(`${BASE_URL}/agent/${botId}/c/${dmId}?m=${askedId}`, { timeout: 15_000 });
    const target = messageRow(page, askedId as string);
    await expect(target).toBeVisible();
    await expect(target).toHaveAttribute("data-highlighted", "true");
    await expect(target).toBeInViewport();
    await context.close();

    // ---- nobody else sees it, the admin included
    const read = await admin.get(`/api/v1/conversations/${dmId}/messages`);
    expect(read.status()).toBe(404);
    const adminDms = (await (await admin.get("/api/v1/dms")).json()) as { dms: Array<{ id: string }> };
    expect(adminDms.dms.some((d) => d.id === dmId)).toBe(false);

    const asAdmin = await openAs(browser, ADMIN, project);
    if (mobile) await asAdmin.page.getByTestId("mobile-nav-trigger").click();
    await expect(asAdmin.page.getByTestId("dm-section")).toBeVisible();
    await expect(asAdmin.page.getByTestId("dm-link").filter({ hasText: "Sam's assistant" })).toHaveCount(0);
    // The old link of someone else's agent neither opens nor redirects: the same missing state as any unknown id.
    await asAdmin.page.goto(`${BASE_URL}/chat/dm/${dmId}`);
    await expect(asAdmin.page.getByTestId("dm-missing")).toBeVisible();
    await expect(asAdmin.page).toHaveURL(`${BASE_URL}/chat/dm/${dmId}`);
    await asAdmin.context.close();
  } finally {
    await plugin.stop();
    await samApi.dispose();
    await admin.dispose();
  }
});
