import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { OnboardingState } from "../../packages/contracts/src/onboarding";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import {
  type AgentRef,
  addAgent,
  ageChat,
  agentMessages,
  agentReply,
  chatIdOf,
  chatsOf,
  clearAllAutomations,
  exchange,
  freshNamedAgent,
  freshPersonalAgent,
  markUnread,
  messagesOf,
  newChat,
  originsIn,
  readAll,
  recordFrames,
  removePersonalAgents,
  reviewScreen,
  runDmAutomation,
  samApi,
  screenChecks,
  send,
  sendAndAwaitReply,
  startCell,
  titleCalls,
  turnRow,
  updateChat,
  waitAgentMessages,
} from "../support/agent-section";
import { expectAgentShortcuts } from "../support/agent-shortcuts";
import { runNow, waitRun } from "../support/automations";
import { cellToken, freshTeamBot } from "../support/bot-tools";
import { postAs } from "../support/chat";
import { type AutomationRunPayload, FakeCellPlugin, type MentionPayload } from "../support/fake-cell-plugin";
import { ADMIN, API_URL } from "./env";

/**
 * The Agent section end to end (07.23, AGS-01…AGS-08; UI-SPEC § Screenshots). On the real stack with the fake cell, at
 * 1440 and 390, a member with two personal agents (Nova in rose, Atlas in sky) finds the section in the navigation, a
 * list grouped Pinned / Today / Previous 7 days / Older with one unread and one working chat, chats that carry where an
 * unasked answer came from (a readable scheduled-task chip, and the kind only once the automation is gone), the switcher
 * with both agents' colours and an unread pill, and the Colour field. A new chat names itself after the first exchange,
 * the owner's rename wins over an automatic title still in flight, the emoji grid moves by 1 and 6 with the arrows and
 * picks with Enter, and the row menu pins, marks unread and archives with Undo. Search finds titles and messages
 * (archived ones too), ⌘K opens an agent chat, the agent opens a chat of its own (notification, intro), a scheduled
 * task opens a new chat per run with its chip while no origin name ever travels on the websocket, and Stop ends a turn
 * whose late tool call and post the API refuses. The Chat sidebar keeps the team bot's DM and drops the personal one.
 *
 * Every `0723-*` screen is axe clean in light and dark, names every control, never scrolls sideways and keeps 44 px
 * targets below 1024 (`reviewScreen`), and is saved by `captureReview` as `<name>-<390|1440>` (+ `-dark`). The Stop
 * screens in the channel, the dock and the window belong to agent-dock.spec / plan 34.
 */

test.describe.configure({ mode: "serial" });

/*
 * Phase 35 (D-16, the fixtures rule): the owner can no longer skip the interview. This spec is not about it, so every
 * agent comes from the shared creation helpers (`freshNamedAgent`, `freshPersonalAgent`, `addAgent`), which end the
 * interview right after the create (35-16's `endInterview`): the start job then finds no running interview and posts
 * nothing in the first chat.
 */

const MORNING_TEXT =
  "Good morning. Three things need you today: the supplier contract, the Q1 plan and the invoices.";
/** The fake cell's answer: a scheduled task's run gets a morning briefing, every other turn echoes its message. */
const replyOf = (m: MentionPayload) => ("automationRun" in m ? MORNING_TEXT : agentReply(m));

const rowOf = (page: Page, chatId: string) =>
  page.locator(`[data-testid="agent-chat-row"][data-chat-id="${chatId}"]`);
const groupOf = (page: Page, group: string) =>
  page.locator(`[data-testid="agent-chat-group"][data-group="${group}"]`);

// ---------------------------------------------------------------- the populated section (Nova and Atlas)

interface Home {
  nova: AgentRef;
  atlas: AgentRef;
  plan: string;
  morning: string;
  supplier: string;
  invoice: string;
  retro: string;
  /** The open turn Nova holds in the pinned chat (its row works). */
  heldEventId: string;
}

/**
 * Sam's agents for the home screens: Nova (rose) with a pinned working chat, two chats of today (one unread, one opened
 * by the scheduled task "Morning summary"), one of three days ago, the first chat forty days back holding a readable
 * scheduled-task chip ("Daily check-in") and a kind-only one (the deleted "Old digest"), and an archived chat; Atlas
 * (sky) with an unread answer.
 */
async function seedHome(sam: APIRequestContext, samId: string): Promise<Home> {
  await clearAllAutomations();
  await removePersonalAgents(sam, samId);
  const nova = await freshNamedAgent(sam, samId, "Nova", "rose");
  const atlas = await addAgent(sam, "Atlas", "sky");
  const cell = await startCell({ replyText: replyOf });
  let chats: Omit<Home, "nova" | "atlas" | "morning" | "heldEventId">;
  try {
    await exchange(sam, nova.dmId, "Hello Nova, keep my week in order.");
    chats = {
      plan: await newChat(sam, nova.id, "Draft the Q1 launch plan with the team"),
      supplier: await newChat(sam, nova.id, "Review the supplier contract renewal before Friday"),
      invoice: await newChat(sam, nova.id, "Fix the invoice export for the new accounts"),
      retro: await newChat(sam, nova.id, "Collect the notes for the launch retro"),
    };
    for (const id of Object.values(chats)) await waitAgentMessages(sam, id);
    await runDmAutomation(sam, nova.id, "Daily check-in", "same");
    const old = await runDmAutomation(sam, nova.id, "Old digest", "same");
    expect((await sam.delete(`/api/v1/automations/${old}`)).status(), "delete Old digest").toBe(204);
    await runDmAutomation(sam, nova.id, "Morning summary", "new_chat");
    await exchange(sam, atlas.dmId, "Hi Atlas, anything new?");
  } finally {
    await cell.stop();
  }
  const morning = (await chatsOf(sam, nova.id)).find((c) => c.title === "Morning summary")?.id ?? "";
  expect(morning, "the Morning summary chat").not.toBe("");
  await updateChat(sam, chats.plan, { title: "Q1 launch plan", emoji: "target", pinned: true });
  await updateChat(sam, chats.supplier, { title: "Supplier contract", emoji: "memo" });
  await updateChat(sam, chats.invoice, { title: "Fix the invoice export", emoji: "laptop" });
  await updateChat(sam, chats.retro, { title: "Launch retro", emoji: "books", archived: true });

  // A working chat: Nova holds the turn of a new message in the pinned chat (no done report: it stays running).
  const hold = await startCell({ holdAgents: new Set([nova.id]) });
  let heldEventId = "";
  try {
    await postAs(sam, chats.plan, "Draft the launch timeline next");
    const held = await hold.waitFor(
      (e) =>
        e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).conversation.id === chats.plan,
      20_000,
    );
    heldEventId = (held.data as unknown as MentionPayload).eventId;
  } finally {
    await hold.stop();
  }

  await ageChat(chats.invoice, "3 days");
  await ageChat(chats.retro, "20 days");
  await ageChat(nova.dmId, "40 days");
  await readAll(sam, nova.id);
  await markUnread(sam, chats.supplier);
  return { nova, atlas, morning, heldEventId, ...chats };
}

test("tracer: Agent opens Today and the owner selects a chat, a message gets the reply, New chat creates a chat, an old DM link redirects", async ({
  browser,
}, info) => {
  test.skip(info.project.name !== "desktop", "the 1440 tracer; the 390 screens follow");
  test.setTimeout(150_000);
  const token = cellToken();
  test.skip(!token, "OCW_CELL_TOKEN is not configured");

  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  await admin.dispose();
  const agent = await freshPersonalAgent(SAM, samId);

  const plugin = new FakeCellPlugin({
    apiUrl: API_URL,
    token,
    autoAck: true,
    autoReply: true,
    replyText: agentReply,
  });
  await plugin.start();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;

    // Today leaves the newest chat unread until the owner explicitly opens it.
    await page.getByTestId("nav-agent").click();
    await expect(page.getByTestId("agent-today")).toBeVisible();
    await rowOf(page, agent.dmId).getByRole("link").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`, { timeout: 15_000 });
    await expect(page.getByTestId("nav-agent")).toHaveAttribute("aria-current", "page");
    const firstRow = page.locator(`[data-testid="agent-chat-row"][data-chat-id="${agent.dmId}"]`);
    await expect(firstRow.getByRole("link")).toHaveAttribute("aria-current", "page");
    const titleBottom = await firstRow
      .getByText("First chat", { exact: true })
      .evaluate((title) => title.getBoundingClientRect().bottom);
    const timeTop = await firstRow.locator("time").evaluate((time) => time.getBoundingClientRect().top);
    expect(timeTop).toBeGreaterThanOrEqual(titleBottom);
    await expect(page.getByTestId("agent-chat-title")).toHaveText("First chat");
    await expect(page.getByTestId("dm-intro")).toBeVisible();

    // ---- A message in the open chat gets the agent's reply
    await sendAndAwaitReply(page, "Hello agent");

    // ---- New chat: created by its first message; the URL becomes the new chat's and the reply lands there
    await page.getByTestId("agent-new-chat").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/new`);
    const screen = page.getByTestId("agent-new-chat-screen");
    await expect(screen).toBeVisible();
    await expect(screen.getByRole("heading", { name: /^What should .* work on\?$/ })).toBeVisible();
    await sendAndAwaitReply(page, "Plan the Q1 launch");
    await expect(page).toHaveURL(new RegExp(`/agent/${agent.id}/c/[0-9a-f-]{36}$`));
    const newId = chatIdOf(page);
    expect(newId).not.toBeNull();
    expect(newId).not.toBe(agent.dmId);
    await expect(page.getByTestId("agent-chat-intro")).toBeVisible();
    // The new chat carries only its own exchange (D-02: its own context).
    await expect(agentMessages(page, "On it: Hello agent")).toHaveCount(0);
    const newRow = page.locator(`[data-testid="agent-chat-row"][data-chat-id="${newId}"]`);
    await expect(newRow.getByRole("link")).toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("agent-chat-row")).toHaveCount(2);

    // ---- The old DM URL now opens the same chat in the Agent section (07.23-25), never the DM view
    await page.goto(`${BASE_URL}/chat/dm/${agent.dmId}`);
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`, { timeout: 15_000 });
    await expect(page.getByTestId("dm-view")).toHaveCount(0);
    await expect(agentMessages(page, "On it: Hello agent")).toBeVisible();
  } finally {
    await sam.context.close();
    await plugin.stop();
  }
});

test("home: the grouped list with unread and working rows, an open chat with its origin chips, the switcher and the colour", async ({
  browser,
}, info) => {
  test.setTimeout(300_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const mobile = info.project.name === "mobile";
  const { sam: api, samId } = await samApi();
  const home = await seedHome(api, samId);
  const { nova, atlas } = home;
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;

    // ---- Agent in the navigation (the drawer on a phone): the section opens (with no agent remembered in this browser,
    // the first by name), and its badge counts the unread chats of both agents
    const navAgent = mobile
      ? page.getByRole("dialog", { name: "Navigation" }).getByTestId("nav-agent")
      : page.getByTestId("nav-agent");
    if (mobile) await page.getByTestId("mobile-nav-trigger").click();
    await expect(navAgent).toContainText("2");
    await navAgent.click();
    await expect(page.getByTestId("agent-today")).toBeVisible();
    await expect(page).toHaveURL(`${BASE_URL}/agent`);
    if (!mobile) {
      await rowOf(page, atlas.dmId).getByRole("link").click();
      await expect(page).toHaveURL(`${BASE_URL}/agent/${atlas.id}/c/${atlas.dmId}`);
      await expect
        .poll(async () => (await chatsOf(api, atlas.id)).find((c) => c.id === atlas.dmId)?.unread, {
          timeout: 10_000,
          message: "Atlas's chat read by opening it",
        })
        .toBe(false);
      await markUnread(api, atlas.dmId);
    }

    // ---- Home: Nova's grouped list (1440: with the chat the scheduled task opened)
    await page.goto(`${BASE_URL}/agent/${nova.id}${mobile ? "" : `/c/${home.morning}`}`);
    await expect(page.getByTestId("agent-name")).toHaveText("Nova");
    await expect(groupOf(page, "pinned").locator(`[data-chat-id="${home.plan}"]`)).toBeVisible();
    await expect(rowOf(page, home.plan)).toHaveAttribute("data-running", "true", { timeout: 15_000 });
    await expect(rowOf(page, home.plan)).toHaveAttribute("data-pinned", "true");
    await expect(groupOf(page, "today").locator(`[data-chat-id="${home.morning}"]`)).toBeVisible();
    await expect(groupOf(page, "today").locator(`[data-chat-id="${home.supplier}"]`)).toBeVisible();
    await expect(rowOf(page, home.supplier)).toHaveAttribute("data-unread", "true");
    await expect(rowOf(page, home.morning)).toHaveAttribute("data-unread", "false");
    await expect(groupOf(page, "week").locator(`[data-chat-id="${home.invoice}"]`)).toBeVisible();
    await expect(groupOf(page, "older").locator(`[data-chat-id="${nova.dmId}"]`)).toBeVisible();
    await expect(rowOf(page, home.retro)).toHaveCount(0);
    const shortcuts = await expectAgentShortcuts(page, nova.id);
    const shortcutsBox = await shortcuts.boundingBox();
    const pinnedBox = await groupOf(page, "pinned").boundingBox();
    expect(shortcutsBox && pinnedBox && shortcutsBox.y + shortcutsBox.height <= pinnedBox.y).toBe(true);
    await expect(rowOf(page, home.supplier).getByRole("link")).toHaveAccessibleName(
      /^Supplier contract, unread, /,
    );
    await expect(rowOf(page, home.plan).getByRole("link")).toHaveAccessibleName(
      /^Q1 launch plan, working, pinned, /,
    );
    if (!mobile) {
      // The open chat: opened by the scheduled task, its answer carries the readable chip.
      await expect(page.getByTestId("agent-chat-title")).toHaveText("Morning summary");
      await expect(page.getByTestId("agent-chat-emoji").locator('[data-chat-icon="calendar"]')).toBeVisible();
      await expect(page.getByTestId("agent-chat-intro")).toContainText("Your assistant opened this chat.");
      const chip = page.getByTestId("origin-chip").filter({ hasText: "Morning summary" });
      await expect(chip).toHaveText("From scheduled task «Morning summary»");
      await expect(chip).toHaveAttribute("data-readable", "true");
      await expect(agentMessages(page, MORNING_TEXT)).toBeVisible();
    }
    await reviewScreen(page, "0723-agent-home");

    // ---- The open chat with both chips: the readable one (Daily check-in) and the kind only (Old digest, deleted)
    await rowOf(page, nova.dmId).getByRole("link").click();
    await expect(page).toHaveURL(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
    if (mobile) await expect(page.getByTestId("agent-back")).toBeVisible();
    const readable = page.getByTestId("origin-chip").filter({ hasText: "Daily check-in" });
    await expect(readable).toHaveText("From scheduled task «Daily check-in»");
    await expect(readable).toHaveAttribute("data-readable", "true");
    await expect(readable).toHaveAttribute("href", /^\/bots\/automations\?edit=[0-9a-f-]{36}$/);
    const kindOnly = page.locator('[data-testid="origin-chip"][data-readable="false"]');
    await expect(kindOnly).toHaveCount(1);
    await expect(kindOnly).toHaveText("From an automation");
    await expect(kindOnly).not.toContainText("Old digest");
    expect(await kindOnly.evaluate((el) => el.tagName)).toBe("P");
    await expect(agentMessages(page, "On it: Hello Nova")).toBeVisible();
    await expect(page.getByTestId("composer")).toBeVisible();
    await reviewScreen(page, "0723-agent-chat");

    // ---- The switcher: both agents with their colours, Atlas's unread pill, New agent and Agent settings
    if (mobile) await page.goto(`${BASE_URL}/agent/${nova.id}`);
    const switcher = page.getByTestId("agent-switcher");
    await expect(switcher).toHaveAccessibleName("Agent: Nova. Switch agent");
    await expect(switcher.locator("[data-color]")).toHaveAttribute("data-color", "rose");
    await switcher.click();
    const menu = page.getByTestId("agent-switcher-menu");
    await expect(menu).toBeVisible();
    const options = menu.getByTestId("agent-option");
    await expect(options).toHaveCount(2);
    const atlasOption = menu.locator(`[data-testid="agent-option"][data-agent-id="${atlas.id}"]`);
    const novaOption = menu.locator(`[data-testid="agent-option"][data-agent-id="${nova.id}"]`);
    await expect(atlasOption).toHaveAccessibleName(/^Atlas, 1 unread chat/);
    await expect(atlasOption.locator("[data-color]")).toHaveAttribute("data-color", "sky");
    await expect(novaOption.locator("[data-color]")).toHaveAttribute("data-color", "rose");
    await expect(menu.getByTestId("agent-new-agent")).toBeVisible();
    await expect(menu.getByTestId("agent-settings")).toBeVisible();
    await reviewScreen(page, "0723-agent-switcher", { root: "body", touch: menu });

    // ---- Agent settings → the Colour field: rose is checked; Emerald, saved, recolours the switcher's dot
    await menu.getByTestId("agent-settings").click();
    const settings = page.getByTestId("bot-settings-sheet");
    await expect(settings).toBeVisible();
    const colour = settings.getByTestId("agent-color");
    await colour.scrollIntoViewIfNeeded();
    await expect(colour.getByRole("radio", { name: "Rose" })).toHaveAttribute("aria-checked", "true");
    await expect(colour.getByRole("radio")).toHaveCount(8);
    await reviewScreen(page, "0723-agent-colour", { touch: colour });
    await colour.getByRole("radio", { name: "Emerald" }).click();
    await expect(colour.getByRole("radio", { name: "Emerald" })).toHaveAttribute("aria-checked", "true");
    await settings.getByTestId("save-bot").click();
    await expect(switcher.locator("[data-color]")).toHaveAttribute("data-color", "emerald", {
      timeout: 10_000,
    });
  } finally {
    await sam.context.close();
    await api.dispose();
  }
});

test("a new chat names itself, the owner's rename wins over a title in flight, the emoji grid by keyboard, the row menu", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const mobile = info.project.name === "mobile";
  const { sam: api, samId } = await samApi();
  const nova = await freshNamedAgent(api, samId, "Nova", "rose");
  const cell = await startCell();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;

    // ---- New chat: the screen, then the first send creates the chat; its title and emoji arrive live
    await page.goto(`${BASE_URL}/agent/${nova.id}/new`);
    const screen = page.getByTestId("agent-new-chat-screen");
    await expect(screen.getByRole("heading", { name: "What should we work on?" })).toBeVisible();
    await expect(page.getByTestId("composer")).toHaveAttribute("placeholder", "Write a message");
    await reviewScreen(page, "0723-agent-new-chat");
    await sendAndAwaitReply(page, "[[title-emoji:rocket]] Plan the Q1 launch");
    await expect(page).toHaveURL(new RegExp(`/agent/${nova.id}/c/[0-9a-f-]{36}$`));
    const planId = chatIdOf(page) ?? "";
    const title = page.getByTestId("agent-chat-title");
    const tile = page.getByTestId("agent-chat-emoji");
    await expect(title).toHaveText("Plan the Q1", { timeout: 20_000 });
    await expect(tile.locator('[data-chat-icon="rocket"]')).toBeVisible();
    if (!mobile) {
      await expect(rowOf(page, planId)).toContainText("Plan the Q1");
      await expect(rowOf(page, planId).locator('[data-chat-icon="rocket"]')).toBeVisible();
    }

    // ---- Rename in place (the header's input), Enter saves
    await title.click();
    const input = page.getByTestId("agent-chat-title-input");
    await expect(input).toBeFocused();
    await input.fill("Q1 launch plan");
    await reviewScreen(page, "0723-agent-rename", { root: '[data-testid="agent-chat-header"]' });
    await input.press("Enter");
    await expect(title).toHaveText("Q1 launch plan");

    // ---- The emoji grid: focus on the current emoji, arrows by 1 and 5, Enter picks and returns focus to the tile
    await tile.click();
    const picker = page.getByTestId("agent-emoji-picker");
    await expect(picker).toBeVisible();
    const option = (key: string) => picker.locator(`[data-testid="agent-emoji-option"][data-key="${key}"]`);
    await expect(option("rocket")).toBeFocused();
    await expect(option("rocket")).toHaveAttribute("aria-selected", "true");
    await reviewScreen(page, "0723-agent-emoji", { touch: picker });
    await expect(option("rocket")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(option("idea")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(option("money")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(option("idea")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await expect(option("bell")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(option("sparkles")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowDown");
    await expect(option("rocket")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await expect(picker).toBeHidden();
    await expect(tile.locator('[data-chat-icon="idea"]')).toBeVisible();
    await expect(tile).toBeFocused();

    // ---- The owner's rename wins over an automatic title still in flight (the fake model answers it in about 4 s)
    await page.goto(`${BASE_URL}/agent/${nova.id}/new`);
    await sendAndAwaitReply(page, "Draft the hiring plan for Q3 [[slow]]");
    await expect(page).toHaveURL(new RegExp(`/agent/${nova.id}/c/[0-9a-f-]{36}$`));
    const hiringId = chatIdOf(page) ?? "";
    await title.click();
    await input.fill("Hiring plan");
    await input.press("Enter");
    await expect(title).toHaveText("Hiring plan");
    await expect
      .poll(() => titleCalls(hiringId), { timeout: 20_000, message: "the titler answered" })
      .toBe(1);
    await page.reload();
    await expect(title).toHaveText("Hiring plan");
    const stored = (await chatsOf(api, nova.id)).find((c) => c.id === hiringId);
    expect(stored?.title).toBe("Hiring plan");
    expect(stored?.titleSource).toBe("user");

    // ---- The row menu: open (a sheet on a phone), pin, mark unread, archive with Undo
    if (mobile) await page.goto(`${BASE_URL}/agent/${nova.id}`);
    const row = rowOf(page, planId);
    await expect(row).toContainText("Q1 launch plan");
    const openMenu = async (): Promise<Locator> => {
      if (!mobile) await row.hover();
      await row.getByTestId("agent-chat-row-menu-button").click();
      const menu = page.getByTestId("agent-chat-row-menu");
      await expect(menu).toBeVisible();
      return menu;
    };
    const menu = await openMenu();
    // A dropdown of menu items from 640 px; below, a bottom sheet of buttons titled with the chat (`AiChatMenu`).
    await expect(menu.locator('[data-testid^="agent-row-"]')).toHaveText([
      "Archive",
      "Pin to top",
      "Rename",
      "Change icon",
      "Move to group",
      "Mark as unread",
      "Invite a colleague",
      "Hand off to a team bot",
    ]);
    if (!mobile) await expect(menu.getByRole("menuitem")).toHaveCount(8);
    await reviewScreen(page, "0723-agent-row-menu", { touch: menu });
    await page.getByTestId("agent-row-pin").click();
    await expect(row).toHaveAttribute("data-pinned", "true");
    await expect(groupOf(page, "pinned").locator(`[data-chat-id="${planId}"]`)).toBeVisible();
    await openMenu();
    await page.getByTestId("agent-row-unread").click();
    await expect(row).toHaveAttribute("data-unread", "true");
    await openMenu();
    await page.getByTestId("agent-row-archive").click();
    await expect(row).toHaveCount(0);
    await expect(page.getByText("Chat archived")).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-pinned", "true");
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});

test("no agent yet: the hero offers Set up my Alter, the typed path still asks first; at the cap the section says why", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;

    // ---- Phase 33 (D-01): with no agent the section is the onboarding hero over the hero fog. The one-tap start is
    // proven in proactive-onboarding.spec.ts; here the typed path keeps its own confirmation.
    await page.goto(`${BASE_URL}/agent`);
    const empty = page.getByTestId("agent-empty");
    await expect(empty).toHaveAttribute("data-case", "create");
    const hero = empty.getByTestId("onboarding-hero");
    await expect(hero).toHaveAttribute("data-case", "create");
    await expect(hero.getByTestId("onboarding-start")).toHaveText(/Set up my Alter/);
    await expect(empty.locator('[data-testid="fog-background"][data-variant="hero"]')).toHaveCount(1);
    await reviewScreen(page, "0723-agent-empty");
    const composer = page.getByTestId("composer");
    // Scroll a long conversation on the narrowest supported layout before the first agent exists.
    const previousViewport = page.viewportSize();
    await page.setViewportSize({ width: 360, height: 760 });
    for (let n = 0; n < 4; n++) {
      await composer.fill("Create my agent");
      await composer.press("Enter");
      const preview = empty
        .getByRole("log")
        .getByText(/Shall I create it/)
        .nth(n);
      await expect(preview).toBeVisible();
      await expect
        .poll(async () => {
          const [reply, field] = await Promise.all([preview.boundingBox(), composer.boundingBox()]);
          return !!reply && !!field && reply.y + reply.height <= field.y;
        })
        .toBe(true);
      await composer.fill("Cancel");
      await composer.press("Enter");
      await expect(
        empty
          .getByRole("log")
          .getByText(/discarded the proposal/)
          .nth(n),
      ).toBeVisible();
    }
    if (previousViewport) await page.setViewportSize(previousViewport);
    await page.getByTestId("composer").fill("Create my agent");
    await page.getByTestId("composer").press("Enter");
    // The fifth proposal of this log: the four discarded ones above still read "Shall I create it?".
    await expect(
      empty
        .getByRole("log")
        .getByText(/Shall I create it/)
        .nth(4),
    ).toBeVisible();
    await page.getByTestId("composer").fill("Yes");
    await page.getByTestId("composer").press("Enter");
    // Phase 35 (D-05): the typed yes opens the onboarding stage like the hero's tap, with no "is ready" toast. Its Exit
    // lands in Team chat with the interview still running (D-17); the interview conversation, which the gate keeps
    // open (35-19), is the agent's first chat.
    await expect(page).toHaveURL(/\/agent\/[0-9a-f-]{36}\/welcome$/, { timeout: 15_000 });
    const [, typedId = ""] = new URL(page.url()).pathname.match(/^\/agent\/([0-9a-f-]{36})\/welcome$/) ?? [];
    await expect(page.getByTestId("onboarding-stage")).toBeVisible();
    await expect(page.getByText(/ is ready\./)).toHaveCount(0);
    await page.getByTestId("stage-exit").click();
    await expect(page).toHaveURL(`${BASE_URL}/chat`, { timeout: 15_000 });
    const readRow = async () => {
      const res = await api.get(`/api/v1/agents/${typedId}/onboarding`);
      expect(res.ok(), `the owner's onboarding read: ${res.status()}`).toBe(true);
      return OnboardingState.parse(await res.json());
    };
    await expect
      .poll(async () => (await readRow()).status, {
        timeout: 20_000,
        message: "Exit leaves the interview running",
      })
      .toBe("running");
    const row = await readRow();
    expect(row.conversationId, "the interview's conversation").toMatch(/^[0-9a-f-]{36}$/);
    await page.goto(`${BASE_URL}/agent/${typedId}/c/${row.conversationId}`);
    await expect(page).toHaveURL(`${BASE_URL}/agent/${typedId}/c/${row.conversationId}`, { timeout: 15_000 });
    await expect(page.getByTestId("agent-chat-title")).toHaveText("First chat");

    // ---- At the cap: the create answer is routed to `personal_bot_limit` for this state screen only (no member is
    // ever really at the cap in this run); the section switches to the cap sentence.
    await removePersonalAgents(api, samId);
    await page.route(
      (url) => url.pathname === "/api/v1/agents/personal",
      async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          headers: {
            "access-control-allow-origin": new URL(BASE_URL).origin,
            "access-control-allow-credentials": "true",
          },
          body: JSON.stringify({
            error: {
              code: "personal_bot_limit",
              message: "You already have 3 personal bots (the limit is 3)",
            },
          }),
        });
      },
    );
    await page.goto(`${BASE_URL}/agent`);
    await expect(empty).toHaveAttribute("data-case", "create");
    await page.getByTestId("composer").fill("Create my agent");
    await page.getByTestId("composer").press("Enter");
    await expect(empty).toContainText("Shall I create it?");
    await page.getByTestId("composer").fill("Yes");
    await page.getByTestId("composer").press("Enter");
    await expect(empty).toHaveAttribute("data-case", "cap");

    await expect(empty).toContainText(
      "Your organization has reached its limit of personal agents. Ask an admin to raise it.",
    );
    await expect(page.getByTestId("onboarding-start")).toHaveCount(0);
    await reviewScreen(page, "0723-agent-cap");
  } finally {
    await sam.context.close();
    await api.dispose();
  }
});

test("the Chat sidebar keeps a team bot's DM and no longer lists the personal agent's", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const mobile = info.project.name === "mobile";
  const admin = await apiAs(ADMIN);
  const { sam: api, samId } = await samApi();
  const nova = await freshNamedAgent(api, samId, "Nova", "rose");
  const helpdesk = await freshTeamBot(admin, "Helpdesk");
  const opened = await api.post(`/api/v1/agents/${helpdesk}/dm`);
  expect(opened.ok(), `open the Helpdesk DM: ${opened.status()}`).toBe(true);
  const { dmId } = (await opened.json()) as { dmId: string };
  await postAs(api, dmId, "Where do I request a new laptop?");
  await postAs(api, nova.dmId, "Remind me to order the laptop");
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    const drawer = page.getByRole("dialog", { name: "Navigation" });
    if (mobile) {
      await page.getByTestId("mobile-nav-trigger").click();
      await expect(drawer).toBeVisible();
    }
    const scope = mobile ? drawer : page;
    await expect(scope.getByTestId("dm-link").filter({ hasText: "Helpdesk" })).toBeVisible();
    await expect(scope.getByTestId("dm-link").filter({ hasText: "Nova" })).toHaveCount(0);
    await expect(scope.getByTestId("create-personal-bot")).toHaveCount(0);
    await expect(scope.getByTestId("nav-agent")).toBeVisible();
    // The drawer's rows (the shell's navigation at 36 px, the Chat sidebar's at 32 px) predate 07.23 and are logged in
    // deferred-items.md; this screen proves only that the personal DM left the list, so its 44 px check is skipped at 390.
    await reviewScreen(page, "0723-chat-sidebar", { touch: mobile ? false : "body" });
  } finally {
    await sam.context.close();
    await api.dispose();
    await admin.dispose();
  }
});

// ---------------------------------------------------------------- Task 2: search, ⌘K, opened chats, scheduled tasks

test("search finds titles and messages (archived ones too), an empty search says why, ⌘K opens an agent chat", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const mobile = info.project.name === "mobile";
  const { sam: api, samId } = await samApi();
  const nova = await freshNamedAgent(api, samId, "Nova", "rose");
  const cell = await startCell();
  let plan: string;
  let supplier: string;
  let retro: string;
  try {
    plan = await newChat(api, nova.id, "Plan the quarter kickoff with the team");
    supplier = await newChat(api, nova.id, "Check the launch dates in the supplier contract");
    retro = await newChat(api, nova.id, "Collect the notes for the retro");
    for (const id of [plan, supplier, retro]) await waitAgentMessages(api, id);
  } finally {
    await cell.stop();
  }
  await updateChat(api, plan, { title: "Q1 launch plan", emoji: "target" });
  await updateChat(api, supplier, { title: "Supplier contract", emoji: "memo" });
  await updateChat(api, retro, { title: "Launch retro", emoji: "books", archived: true });
  await readAll(api, nova.id);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent/${nova.id}${mobile ? "" : `/c/${nova.dmId}`}`);

    // ---- Search: titles (Chats) and content (Messages); archived chats are there from the start, with their pill (ADR-0156)
    const toggle = page.getByTestId("agent-search-toggle");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const query = page.getByTestId("agent-search-input");
    await expect(query).toBeFocused();
    await query.fill("launch");
    const results = page.getByTestId("agent-search-result");
    const chatHits = page.locator('[data-testid="agent-search-result"][data-kind="chat"]');
    const messageHits = page.locator('[data-testid="agent-search-result"][data-kind="message"]');
    await expect(chatHits.filter({ hasText: "Q1 launch plan" })).toBeVisible({ timeout: 10_000 });
    await expect(messageHits.filter({ hasText: "Supplier contract" }).first()).toBeVisible();
    await expect(page.getByTestId("agent-search-archived")).toHaveAttribute("aria-checked", "true");
    const archivedHit = chatHits.filter({ hasText: "Launch retro" });
    await expect(archivedHit).toBeVisible({ timeout: 10_000 });
    await expect(archivedHit).toContainText("Archived");
    await expect(results.filter({ hasText: "Archived" })).toHaveCount(1);
    await reviewScreen(page, "0723-agent-search");

    // ---- No results: the sentence, and with archived chats left out, the way to include them
    await page.getByTestId("agent-search-archived").click();
    await expect(page.getByTestId("agent-search-archived")).toHaveAttribute("aria-checked", "false");
    await expect(archivedHit).toHaveCount(0, { timeout: 10_000 });
    await query.fill("zebra");
    const none = page.getByTestId("agent-search-empty");
    await expect(none).toContainText("No chats match “zebra”.", { timeout: 10_000 });
    await expect(none).toContainText("Archived chats aren't included.");
    await expect(none.getByTestId("agent-search-include-archived")).toBeVisible();
    await reviewScreen(page, "0723-agent-search-empty");
    await query.press("Escape");
    await query.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    // ---- ⌘K: the Agent chats section; Enter on its row opens /agent/c/<id>
    if (mobile) await page.getByTestId("open-search").click();
    else await page.keyboard.press("ControlOrMeta+K");
    const palette = page.getByTestId("search-palette");
    await expect(palette).toBeVisible();
    const paletteInput = palette.getByTestId("search-input");
    await expect(paletteInput).toBeFocused();
    await paletteInput.pressSequentially("launch plan", { delay: 30 });
    const section = palette.getByTestId("search-section-agent-chats");
    const hit = section.locator(`[data-kind="agent_chat"][data-chat-id="${plan}"]`);
    await expect(hit).toBeVisible({ timeout: 10_000 });
    await expect(hit).toContainText("Q1 launch plan");
    await expect(hit).toContainText("Nova · ");
    await reviewScreen(page, "0723-search-palette", { touch: palette });
    for (let i = 0; i < 15 && (await hit.getAttribute("aria-selected")) !== "true"; i++) {
      await paletteInput.press("ArrowDown");
    }
    await expect(hit).toHaveAttribute("aria-selected", "true");
    await paletteInput.press("Enter");
    await expect(page).toHaveURL(`${BASE_URL}/agent/c/${plan}`);
    await expect(page.getByTestId("agent-chat-title")).toHaveText("Q1 launch plan");
  } finally {
    await sam.context.close();
    await api.dispose();
  }
});

test("the agent opens a chat: a new row at the top of Today, the notice, and the chat's intro", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const mobile = info.project.name === "mobile";
  const { sam: api, samId } = await samApi();
  const nova = await freshNamedAgent(api, samId, "Nova", "rose");
  // The chat Sam asks in is pinned, so the chat the agent opens is the newest row of Today (the answer in the asking chat
  // lands after the open).
  await updateChat(api, nova.dmId, { pinned: true });
  const cell = await startCell();
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
    const title = "Supplier follow-up";
    await send(
      page,
      `Please keep the supplier follow-up apart. [[call ocw_chat_open {"title":"${title}","emoji":"handshake","message":"I opened this chat to track the supplier follow-up: the renewal date, the price change and who signs."}]]`,
    );
    await expect(agentMessages(page, `Opened chat «${title}».`)).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => cell.chatOpenRequests.length, { timeout: 10_000 }).toBe(1);
    const openedId = String(
      (cell.chatOpenRequests[0]?.body as { conversationId?: string } | null)?.conversationId,
    );
    expect(openedId).toMatch(/^[0-9a-f-]{36}$/);

    // ---- The new row at the top of Today, with the agent's title and emoji (live, no reload)
    if (mobile) await page.getByTestId("agent-back").click();
    const today = groupOf(page, "today");
    const first = today.getByTestId("agent-chat-row").first();
    await expect(first).toHaveAttribute("data-chat-id", openedId, { timeout: 15_000 });
    await expect(first).toContainText(title);
    await expect(first.locator('[data-chat-icon="handshake"]')).toBeVisible();

    // ---- The notice (07.24 D-30): "{Agent} opened «title»" in Sam's Notices, linking to the opened chat; no bell row
    await expect
      .poll(
        async () => {
          const res = await api.get("/api/v1/me/notices?tab=open");
          const { items } = (await res.json()) as {
            items: Array<{
              kind: string;
              title: string;
              link: { kind: string; conversationId?: string } | null;
            }>;
          };
          return items.find(
            (n) =>
              n.kind === "system.agent_chat_opened" &&
              n.link?.kind === "conversation" &&
              n.link.conversationId === openedId,
          )?.title;
        },
        { timeout: 15_000, message: "the system.agent_chat_opened notice" },
      )
      .toContain(`opened «${title}»`);
    const bell = (await (await api.get("/api/v1/notifications?filter=all")).json()) as {
      items: Array<{ kind: string; conversation: { id: string } }>;
    };
    expect(bell.items.some((n) => n.kind === "agent_chat_opened" && n.conversation.id === openedId)).toBe(
      false,
    );

    // ---- The opened chat: "Your assistant opened this chat." and the agent's first message
    await rowOf(page, openedId).click();
    await expect(page).toHaveURL(new RegExp(`/agent/(${nova.id}/)?c/${openedId}`), { timeout: 15_000 });
    await expect(page.getByTestId("agent-chat-title")).toHaveText(title);
    await expect(page.getByTestId("agent-chat-emoji").locator('[data-chat-icon="handshake"]')).toBeVisible();
    await expect(page.getByTestId("agent-chat-intro")).toContainText("Your assistant opened this chat.");
    await expect(agentMessages(page, "I opened this chat to track the supplier follow-up")).toBeVisible();
    await reviewScreen(page, "0723-agent-opened");
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});

test("a scheduled task: A new chat each run by default, two runs open two chats with the chip, no origin name on the websocket", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const mobile = info.project.name === "mobile";
  const { sam: api, samId } = await samApi();
  await clearAllAutomations();
  const nova = await freshNamedAgent(api, samId, "Nova", "rose");
  // Nova's runs are answered by hand once their chat is open (no automatic reply: `holdAgents` holds mention turns only),
  // so each answer arrives on the websocket of the open chat.
  const cell = await startCell({ autoReply: false });
  const sam = await openAs(browser, SAM, info.project.name);
  const name = `Weekly review ${Date.now().toString(36)}`;
  try {
    const { page } = sam;

    // ---- The editor for Nova: the Agent chats card and "A new chat each run" selected by default
    await page.goto(`${BASE_URL}/bots/automations?new=1`);
    const sheet = page.getByTestId("automation-editor");
    await expect(sheet).toBeVisible();
    await sheet.getByTestId("automation-name-input").fill(name);
    // A team bot can have the same name. Pick Sam's personal agent and check its ID after saving.
    const bot = sheet.getByTestId("automation-bot");
    await bot.click();
    await page.getByRole("option", { name: "Nova · your personal bot", exact: true }).click();
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(bot).toContainText("Nova", { timeout: 15_000 });
    await sheet
      .getByTestId("automation-instructions")
      .fill("Every Monday, list what moved last week and what is stuck.");
    await sheet.getByTestId("schedule-zone").fill("Europe/Madrid");
    await expect(sheet.getByTestId("target-kind-dm")).toContainText("Agent chats");
    const delivery = sheet.getByTestId("target-dm-delivery");
    await expect(delivery.locator('[data-value="new_chat"] input')).toBeChecked();
    await expect(delivery.locator('[data-value="same"] input')).not.toBeChecked();
    await expect(delivery).toContainText(`Each run opens its own chat in My Alter, titled «${name}».`);
    await delivery.scrollIntoViewIfNeeded();
    await reviewScreen(page, "0723-automation-delivery", { root: '[data-testid="automation-editor"]' });
    await sheet.getByTestId("automation-submit").click();
    await expect(sheet).toBeHidden({ timeout: 15_000 });
    const listed = (await (await api.get("/api/v1/automations")).json()) as {
      automations: Array<{
        id: string;
        name: string;
        agent: { id: string; personal: boolean };
        dmDelivery?: string;
      }>;
    };
    const automation = listed.automations.find((a) => a.name === name);
    expect(automation?.agent).toMatchObject({ id: nova.id, personal: true });
    expect(automation?.dmDelivery).toBe("new_chat");
    const automationId = automation?.id ?? "";

    // ---- Two runs while Sam's Agent section is open: each opens a new chat titled with its name (live in the list);
    // its answer, sent while that chat is open, arrives on the websocket and shows the readable chip
    const frames = recordFrames(page);
    await page.goto(`${BASE_URL}/agent/${nova.id}${mobile ? "" : `/c/${nova.dmId}`}`);
    await expect(page.getByTestId("agent-chat-row").first()).toBeVisible();
    const rows = page.getByTestId("agent-chat-row").filter({ hasText: name });
    const runChats: string[] = [];
    for (const n of [1, 2]) {
      const runId = await runNow(api, automationId);
      const delivered = await cell.waitFor(
        (e) =>
          e.type === "agent.automation_run.v1" &&
          (e.data as unknown as AutomationRunPayload).automationRun.runId === runId,
        20_000,
      );
      const run = delivered.data as unknown as AutomationRunPayload;
      await expect(rows).toHaveCount(n, { timeout: 15_000 });
      const chatId = run.conversation.id;
      expect(runChats).not.toContain(chatId);
      runChats.push(chatId);
      const row = rowOf(page, chatId);
      await expect(row).toContainText(name);
      await expect(row.locator('[data-chat-icon="calendar"]')).toBeVisible();
      await row.getByRole("link").click();
      await expect(page).toHaveURL(new RegExp(`/agent/${nova.id}/c/${chatId}$`));
      await expect(page.getByTestId("agent-chat-title")).toHaveText(name);
      await expect(page.getByTestId("agent-chat-intro")).toContainText("Your assistant opened this chat.");
      await cell.replyToRun(run, MORNING_TEXT);
      await cell.turnDone(run, "replied");
      await waitRun(api, automationId, runId, (r) => r.status === "answered");
      const reply = agentMessages(page, MORNING_TEXT);
      await expect(reply).toHaveCount(1, { timeout: 15_000 });
      const chip = reply.getByTestId("origin-chip");
      await expect(chip).toHaveText(`From scheduled task «${name}»`, { timeout: 15_000 });
      await expect(chip).toHaveAttribute("data-readable", "true");
      await expect(chip).toHaveAttribute("href", `/bots/automations?edit=${automationId}`);
      if (mobile) await page.getByTestId("agent-back").click();
    }
    const listedChats = (await chatsOf(api, nova.id)).filter((c) => c.title === name);
    expect(listedChats.map((c) => c.id).sort()).toEqual([...runChats].sort());
    expect(listedChats.every((c) => c.openedByAgent && c.emoji === "calendar")).toBe(true);

    // ---- Realtime carried the answers' origin as ids only (Pitfall 10): no origin in any frame names the source (nor
    // its trigger: the chip got both from `GET /origins`), and no message frame of an answer from the task carries its
    // name (the run card, the platform's own message, does). The one other frame that names it is Sam's own
    // `notification.created` on his `user:` topic, whose conversation label is the chat's title (the automation's name
    // by design, § 5.7): never a conversation topic, never the origin.
    const origins = originsIn(frames);
    expect(
      origins.filter((o) => o.kind === "automation").length,
      "automation origins on realtime",
    ).toBeGreaterThan(0);
    for (const o of origins) expect(Object.keys(o).sort(), JSON.stringify(o)).toEqual(["kind", "refId"]);
    const answerFrames = frames
      .filter((f) => f.includes(MORNING_TEXT))
      .map((f) => JSON.parse(f) as { topic: string; type: string; data: Record<string, unknown> });
    const messageFrames = answerFrames.filter((f) => f.type.startsWith("message."));
    expect(messageFrames.length, "message frames of the answers").toBeGreaterThan(0);
    for (const f of messageFrames) expect(JSON.stringify(f)).not.toContain(name);
    for (const f of answerFrames.filter((x) => !x.type.startsWith("message."))) {
      if (!JSON.stringify(f).includes(name)) continue;
      expect(f.topic, f.type).toMatch(/^user:/);
      expect(f.type).toBe("notification.created");
      const n = f.data.notification as { conversation: { label: string } };
      expect(n.conversation.label).toBe(name);
      expect(JSON.stringify({ ...n, conversation: { ...n.conversation, label: "" } })).not.toContain(name);
    }
    // REST, read as Sam (the automation's owner), names it and says how it ran.
    const replies = (await messagesOf(api, runChats[0] ?? "")).filter((m) => m.authorKind === "agent");
    expect(replies.at(-1)?.origin).toEqual({
      kind: "automation",
      refId: automationId,
      trigger: "schedule",
      name,
    });
  } finally {
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});

// ---------------------------------------------------------------- Task 3: Stop

test("Stop: Working… · Stop, then Stopped; the turn's late tool call and post are refused and nothing more arrives", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const { sam: api, samId } = await samApi();
  const nova = await freshNamedAgent(api, samId, "Nova", "rose");
  const LATE = "A late line the stopped turn must never post.";
  const cell = await startCell({ holdAgents: new Set([nova.id]), afterStop: { text: LATE } });
  const sam = await openAs(browser, SAM, info.project.name);
  let keepTyping: ReturnType<typeof setInterval> | undefined;
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
    await send(page, "Count slowly to one hundred");
    const held = await cell.waitFor(
      (e) =>
        e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).conversation.id === nova.dmId,
      20_000,
    );
    const turn = held.data as unknown as MentionPayload;
    // The held turn keeps typing (the web's typing line lives 12 s per ping) until it is stopped.
    keepTyping = setInterval(() => void cell.typing(turn).catch(() => undefined), 4_000);

    // ---- Working… · Stop (the header's line at 1440, the strip under the header at 390)
    const activity = page.getByTestId("agent-activity");
    await expect(activity).toContainText("Working…", { timeout: 15_000 });
    const stop = activity.getByTestId("turn-stop");
    await expect(stop).toHaveAccessibleName("Stop Nova");
    await expect(stop).toHaveAttribute("data-event-id", turn.eventId);
    const agentCount = await page.locator('[data-testid="message"][data-author-kind="agent"]').count();
    await reviewScreen(page, "0723-agent-working");

    // ---- Stop: the line says Stopped at once (3 s), the screen is captured inside that window
    await stop.click();
    clearInterval(keepTyping);
    keepTyping = undefined;
    await expect(page.getByTestId("turn-stopped")).toBeVisible({ timeout: 3_000 });
    await expect(page.getByTestId("turn-stop")).toHaveCount(0);
    await reviewScreen(page, "0723-agent-stopped", { skipChecks: true });
    await screenChecks(page, "0723-agent-stopped");

    // ---- The API refused the turn's late tool call and post; the cell reported it done `stopped`
    await expect.poll(() => cell.stopProbes().length, { timeout: 15_000 }).toBe(1);
    const probe = cell.stopProbes()[0];
    expect(probe?.eventId).toBe(turn.eventId);
    expect(probe?.toolCall.body?.reason).toBe("turn_stopped");
    expect(probe?.post.status).toBe(409);
    expect(JSON.stringify(probe?.post.body)).toContain("turn_stopped");
    await expect
      .poll(() => cell.doneReports.find((d) => d.eventId === turn.eventId)?.outcome, { timeout: 10_000 })
      .toBe("stopped");

    // ---- Nothing more of that turn reaches Sam; the activity line is gone; the turn is stored as stopped
    await page.waitForTimeout(5_000);
    await expect(page.locator('[data-testid="message"][data-author-kind="agent"]')).toHaveCount(agentCount);
    await expect(agentMessages(page, LATE)).toHaveCount(0);
    await expect(page.getByTestId("agent-activity")).toHaveCount(0);
    const stored = await turnRow(turn.eventId);
    expect(stored.stopped_at).not.toBeNull();
    expect((await messagesOf(api, nova.dmId)).some((m) => m.body.includes(LATE))).toBe(false);
  } finally {
    if (keepTyping) clearInterval(keepTyping);
    await sam.context.close();
    await cell.stop();
    await api.dispose();
  }
});

test("the first page opens private work, negotiates a deadline and returns the result to its requester", async ({
  browser,
}, info) => {
  const { sam: api, samId } = await samApi();
  const admin = await apiAs(ADMIN);
  const agent = await freshNamedAgent(api, samId, "Nova", "rose");
  const sam = await openAs(browser, SAM, info.project.name);
  const { page } = sam;
  const route = "/api/v1/coordination";
  const subject = `Review delivery ${crypto.randomUUID().slice(0, 8)}`;
  try {
    const response = await admin.post(route, {
      data: {
        requestId: crypto.randomUUID(),
        recipientId: samId,
        subject,
        kind: "request",
        dueAt: new Date(Date.now() + 6 * 3600000).toISOString(),
      },
    });
    expect(response.status()).toBe(201);
    const { id } = await response.json();
    await page.goto(BASE_URL);
    await expect(page).toHaveURL(/\/agent$/);
    const desk = page.getByTestId("agent-today");
    const composer = page.getByTestId("composer");
    const say = async (text: string, expected: RegExp) => {
      await composer.fill(text);
      await composer.press("Enter");
      await expect(desk.getByRole("log").getByText(expected).last()).toBeVisible();
      await expect(composer).toBeInViewport();
    };
    await expect(desk).toContainText(subject);
    await expect(desk.getByRole("button")).toHaveCount(0);
    await say("Me encargo", /Aceptarías el encargo/);
    await say("Confirmo", /Te comprometiste/);
    await say("Propongo cambiar la fecha por retraso del proveedor", /nueva fecha/);
    await say("Mañana a las 17", /Solicitarías/);
    await say("Confirmo", /Has propuesto/);
    const decide = async (action: string, version: number) => {
      const result = await admin.post(`${route}/${id}`, { data: { action, version } });
      expect(result.ok()).toBeTruthy();
    };
    await decide("approve", 3);
    await expect(
      desk
        .locator("p")
        .filter({ hasText: /Te comprometiste/ })
        .first(),
    ).toBeVisible();
    await page.goto(`${BASE_URL}/agent?request=${id}`);
    await expect(desk).toContainText("You agreed to handle");
    await say("Entrega el resultado. Albarán 491", /Compartirías/);
    await say("Confirmo", /Enviaste el resultado/);
    await decide("verify", 5);
    await expect(desk).toContainText("Resultado verificado", { timeout: 12000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // An ordinary turn belongs to the agent (.planning/debug/agent-led-conversations.md, c919b17c4): the desk gives no
    // canned answer and the message opens a private chat with the agent, which drafts any notice for review.
    const ordinary = "Oye, avisa a Nacho de que llega mañana";
    await composer.fill(ordinary);
    await composer.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/agent/${agent.id}/c/[0-9a-f-]{36}$`));
    await expect(page.getByTestId("agent-chat").getByText(ordinary).first()).toBeVisible();
    await expect(page.getByText(/A quién te refieres|Avisaré/)).toHaveCount(0);
  } finally {
    await sam.context.close();
    await admin.dispose();
    await api.dispose();
  }
});
