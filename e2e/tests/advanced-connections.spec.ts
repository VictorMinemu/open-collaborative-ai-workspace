import { type BrowserContext, expect } from "@playwright/test";
import { CONNECT_COPY } from "../../packages/contracts/src/connect-copy";
import { apiAs, BASE_URL, openAs, userIdOf } from "../support/actors";
import { askForGmail, FAKE_COMPOSIO_KEY, resetFakeAdvanced, reviewAdvanced } from "../support/advanced";
import { agentMessages, startCell } from "../support/agent-section";
import { clearMcpServers, FAKE_MCP_HOST, openPersonalAgentChat } from "../support/bot-tools";
import {
  CONNECT_CARD,
  cardMessageId,
  connectCard,
  expectConnected,
  freshConnectAgent,
  noSettingsNavigation,
  tapSignIn,
} from "../support/connect";
import type { CardActionPayload } from "../support/fake-cell-plugin";
import { test } from "../support/keys-test";
import { ADMIN } from "./env";

test.use({ launchOptions: { args: ["--host-resolver-rules=MAP fake-mcp 127.0.0.1"] } });
test.describe.configure({ mode: "serial" });

test("an admin turns advanced connections on and the member signs in from the original card", async ({
  browser,
  request,
}, info) => {
  test.setTimeout(240000);
  const project = info.project.name;
  const admin = await apiAs(ADMIN);
  const cell = await startCell();
  const contexts: BrowserContext[] = [];
  const wait = { timeout: 30000 };
  try {
    await resetFakeAdvanced(request);
    // Start both widths with the same empty catalog. The preceding shared-account journeys
    // leave direct Gmail and Microsoft clients which take priority over hosted sign-in.
    await clearMcpServers(admin);
    const bot = await freshConnectAgent(ADMIN, admin, await userIdOf(admin), "Atlas");
    const adminBrowser = await openAs(browser, ADMIN, project);
    contexts.push(adminBrowser.context);
    const page = adminBrowser.page;
    await page.emulateMedia({ reducedMotion: "reduce" });
    const member = await askForGmail(admin, browser, cell, project);
    contexts.push(member.context);
    const original = await cardMessageId(member.card);
    const nav = noSettingsNavigation(member.page);
    await expect(member.card.getByTestId("agent-card-status")).toContainText("Waiting for an admin");
    await expect(member.card.locator("svg.lucide-hourglass")).toBeVisible();
    await expect(member.card).toContainText(ADMIN.name.split(" ")[0] ?? ADMIN.name);
    await reviewAdvanced(member.page, "waiting", CONNECT_CARD);

    await openPersonalAgentChat(page, bot.id, bot.dmId);
    const card = await connectCard(page);
    await expect(card.getByTestId("connect-card")).toHaveAttribute("data-widget", "turn_on");
    await expect(card).toContainText(CONNECT_COPY.en.advanced_disclosure);
    const adminCardId = await cardMessageId(card);
    const inboxPage = await adminBrowser.context.newPage();
    await inboxPage.emulateMedia({ reducedMotion: "reduce" });
    await inboxPage.goto(`${BASE_URL}/agent/notices`);
    const notice = inboxPage.getByTestId("notice-row").filter({
      has: inboxPage.locator(`h2 a[href*="${adminCardId}"]`),
    });
    await expect(notice).toBeVisible(wait);
    await expect(notice).toContainText(
      `${member.actor.name.split(" ")[0]} is waiting for advanced connections`,
    );
    await expect(notice).not.toContainText(/Gmail|Composio/i);
    const noticeId = await notice.getAttribute("data-id");
    expect(noticeId).toBeTruthy();
    await reviewAdvanced(inboxPage, "notice", `[data-testid="notice-row"][data-id="${noticeId}"]`);
    await notice.locator("h2 a").click();
    expect(await cardMessageId(await connectCard(inboxPage))).toBe(adminCardId);
    await inboxPage.goto(`${BASE_URL}/agent/approvals`);
    const row = '[data-testid="approval-item"][data-type="connection_request"]';
    await expect(inboxPage.locator(row)).toContainText("1 person waiting", wait);
    await expect(inboxPage.locator(row).getByRole("link", { name: "Open", exact: true })).toHaveAttribute(
      "href",
      new RegExp(adminCardId),
    );
    await reviewAdvanced(inboxPage, "inbox", row);
    await inboxPage.locator(row).getByRole("link", { name: "Open", exact: true }).click();
    const reviewCard = await connectCard(inboxPage);
    expect(await cardMessageId(reviewCard)).toBe(adminCardId);
    const changes: string[] = [];
    inboxPage.on("request", (r) => {
      if (r.method() !== "GET" && r.url().includes("/connectors/advanced")) changes.push(r.method());
    });
    await reviewCard.getByRole("button", { name: "Not now" }).click();
    await expect(reviewCard).toContainText("Still waiting");
    await expect(reviewCard).toContainText(CONNECT_COPY.en.advanced_disclosure);
    await expect(reviewCard.getByRole("button", { name: "Turn it on" })).toBeVisible();
    expect(changes).toEqual([]);
    await inboxPage.close();

    await reviewAdvanced(page, "turn-on", CONNECT_CARD);
    await card.getByRole("button", { name: "Turn it on", exact: true }).click();
    await expect(card).toContainText(CONNECT_COPY.en.advanced_disclosure);
    const field = card.getByLabel("Composio key", { exact: true });
    await expect(field).toHaveAttribute("type", "password");
    await reviewAdvanced(page, "key", CONNECT_CARD);
    await field.fill(FAKE_COMPOSIO_KEY);
    await card.getByRole("button", { name: "Turn on for the company" }).click();
    expect(
      await page
        .locator("input")
        .evaluateAll((inputs) => inputs.map((input) => (input as HTMLInputElement).value)),
    ).not.toContain(FAKE_COMPOSIO_KEY);
    await expect(card.getByTestId("connect-card")).toHaveAttribute("data-state", "done", wait);
    await expect(field).toHaveCount(0);
    await expect(card).toContainText(CONNECT_COPY.en.advanced_disclosure);
    expect(await page.content()).not.toContain(FAKE_COMPOSIO_KEY);
    await reviewAdvanced(page, "done", CONNECT_CARD);

    await expect(member.card.getByTestId("connect-card")).toHaveAttribute("data-widget", "sign_in", wait);
    await expect(
      member.card.locator('[aria-live="polite"]').filter({ hasText: "Gmail is ready to connect." }),
    ).toHaveCount(1);
    expect(await cardMessageId(member.card)).toBe(original);
    expect(nav.visited).toHaveLength(0);
    // ADR-0182: the sign-in says who will keep the account, before the tap.
    await expect(member.card.getByTestId("connect-source")).toHaveText(CONNECT_COPY.en.source_composio);
    await reviewAdvanced(member.page, "sign-in", CONNECT_CARD);
    expect(await tapSignIn(member.page, "Gmail", "en")).toBe(1);
    await expect(member.page).toHaveURL(
      (url) => url.host === FAKE_MCP_HOST && url.pathname.startsWith("/composio/hosted/"),
      wait,
    );
    await member.page.getByRole("link", { name: "Allow" }).click();
    await expect(member.page).toHaveURL(new RegExp(member.bot.dmId), wait);
    const receipt = await expectConnected(member.page, "Gmail", "en");
    expect(await cardMessageId(receipt)).toBe(original);
    await expect(receipt).not.toContainText(/composio/i);
    const action = await cell.waitFor((event) => {
      if (event.type !== "agent.card_action.v1") return false;
      const { cardAction } = event.data as unknown as CardActionPayload;
      return cardAction.messageId === original && cardAction.outcome === "approved";
    }, wait.timeout);
    expect((action.data as unknown as CardActionPayload).cardAction.connected).toMatchObject({
      service: "Gmail",
    });
    await expect(agentMessages(member.page, "Connected Gmail. Continuing.").last()).toBeVisible(wait);
    nav.check();
    await reviewAdvanced(member.page, "receipt", CONNECT_CARD);

    // Old links to Settings › Connections forward to the admin section at the bottom of Settings › MCP servers.
    await page.goto(`${BASE_URL}/settings/connections#advanced`);
    await expect(page).toHaveURL(/\/settings\/mcp-servers#advanced$/);
    const settings = page.locator("#advanced");
    await expect(settings).toContainText(CONNECT_COPY.en.advanced_settings_disclosure);
    await expect(settings).toContainText(CONNECT_COPY.en.advanced_disclosure);
    await expect(settings.getByRole("status")).toHaveText("On");
    await reviewAdvanced(page, "settings", "#advanced");
    await settings.getByRole("button", { name: "Replace key" }).click();
    const replacement = settings.getByLabel("Composio key", { exact: true });
    await replacement.fill("synthetic-rejected-replacement");
    await settings.getByRole("button", { name: "Replace key" }).click();
    await expect(replacement).toHaveAttribute("aria-invalid", "true");
    await expect(replacement).toHaveValue("");
    await expect(replacement).toBeFocused();
    expect(await page.content()).not.toContain("synthetic-rejected-replacement");
    await expect(settings.getByRole("status")).toHaveText("On");
    await settings.getByRole("button", { name: "Cancel", exact: true }).click();
    await settings.getByRole("button", { name: "Turn off" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(CONNECT_COPY.en.advanced_off_note);
    await dialog.getByRole("button", { name: "Turn off", exact: true }).click();
    await expect(settings.getByRole("status")).toHaveText("Off");
    // After the company turns it off, the member can still withdraw their own account.
    await member.page.goto(`${BASE_URL}/settings/connections`);
    await expect(member.page.locator("#advanced")).toHaveCount(0);
    const withdrawal = member.page.getByRole("button", { name: /^Disconnect Gmail \(/ });
    await expect(withdrawal).toBeVisible(wait);
    await expect(withdrawal).toBeEnabled();
    await expect(member.page.getByTestId("connections-list")).not.toContainText(/composio/i);
    const other = await askForGmail(admin, browser, cell, project, true);
    contexts.push(other.context);
    await other.card.getByRole("button", { name: "Cancel request" }).click();
    await expect(other.card.getByTestId("connect-card")).toHaveAttribute("data-state", "cancelled", wait);

    // With Bots off and just one hosted account, Settings stays open until the member withdraws it.
    const bots = (enabled: boolean) =>
      admin.put("/api/v1/module-access", {
        data: {
          module: "bots",
          scopeUnitId: null,
          subject: { kind: "user", userId: member.userId },
          enabled,
        },
      });
    try {
      expect((await bots(false)).ok()).toBe(true);
      await member.page.reload();
      await expect(member.page.getByTestId("connections-withdraw-only")).toBeVisible(wait);
      await withdrawal.click();
      await member.page.getByTestId("connections-disconnect-confirm").click();
      await expect(member.page.getByTestId("module-off")).toHaveAttribute("data-module", "bots", wait);
      await member.page.reload();
      await expect(member.page.getByTestId("module-off")).toHaveAttribute("data-module", "bots", wait);
    } finally {
      expect((await bots(true)).ok()).toBe(true);
    }
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await cell.stop();
    await admin.dispose();
  }
});
