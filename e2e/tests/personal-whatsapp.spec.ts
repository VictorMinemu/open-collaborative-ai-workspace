import { expect, type Page, test } from "@playwright/test";
import type { PersonalChatsPage } from "../../packages/contracts/src/personal-whatsapp";
import { expectNoSeriousA11y } from "../support/a11y";
import { BASE_URL } from "../support/actors";
import type { FakeCellPlugin, MentionPayload } from "../support/fake-cell-plugin";
import { button, fixture, noOverflow, settings, step } from "../support/messaging";
import { peer } from "../support/messaging-control";
import { cell as startCell } from "../support/messaging-profiles";
import {
  agentCall,
  assertNoNumber,
  bothThemes,
  enablePersonal,
  linkId,
  ME,
  memberWithAgent,
  type Owner,
  ownerTurn,
  personalStatus,
  screenshot,
  testNumber,
  watchRequests,
} from "../support/personal-whatsapp";

/**
 * Phase 34-20 (PWA-01..PWA-11, D-01..D-06): the whole personal WhatsApp feature in a browser on the isolated messaging
 * stack, against the synthetic phone (`apps/messaging-whatsapp/src/testing-peer.ts`) and the synthetic cell. The admin
 * turns the organization switch on; the member's agent offers the link card; the member links by QR (desktop) or by
 * number (mobile), saves the chats the agent suggests, the agent reads the synthetic messages, a follow-up is created
 * through its proposal card, one reply is approved and sent, and Disconnect returns the page to not linked. The pairing
 * number is checked after every step; the `0034-*` review screenshots go outside the repository.
 */

// The messaging stack only: outside an isolated messaging run there is no synthetic phone or cell.
test.skip(process.env.OCW_E2E_MESSAGING !== "1", "Runs only on the isolated messaging stack");

const FOLLOW_UP = "Fixture follow-up";
const REPLY = "On my way, see you soon.";
const RULE = "Tell me when a chosen chat waits for my answer.";
const isMobile = () => test.info().project.name === "mobile";

/** A peer signal once the worker attached the link (the synthetic phone answers 404 before). */
async function signal(id: string, items: Parameters<typeof peer.events>[1], slot = 1) {
  await expect(async () => {
    await peer.events(id, items, slot);
  }).toPass({ timeout: 20_000, intervals: [250, 500, 1000] });
}

/** Ends the agent's turn the way the real bridge does: one reply, then done. */
async function finish(cell: FakeCellPlugin, turn: MentionPayload, text: string) {
  await cell.reply(turn, text);
  await cell.turnDone(turn, "replied");
}

async function chats(owner: Owner): Promise<PersonalChatsPage> {
  const r = await owner.api.get(`${ME}/chats`);
  expect(r.ok(), `GET ${ME}/chats: ${r.status()}`).toBe(true);
  return (await r.json()) as PersonalChatsPage;
}
async function chatNamed(owner: Owner, name: string) {
  let found: PersonalChatsPage["chats"][number] | undefined;
  await expect
    .poll(
      async () => {
        found = (await chats(owner)).chats.find((c) => c.name === name);
        return found !== undefined;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  if (!found) throw Error(`No chat ${name}`);
  return found;
}

const withoutIds = (s: string) =>
  s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, "");

const linkCard = (page: Page) => page.getByTestId("whatsapp-link-card").last();
const sendCard = (page: Page) => page.getByTestId("whatsapp-send-card").last();
const pickerDialog = (page: Page) => page.getByRole("dialog", { name: "Choose the chats Alter can read" });

/** The surface at a review width (`360`, `768` or the project's own width), then back. */
async function atWidth(page: Page, width: number, run: () => Promise<void>) {
  const before = page.viewportSize();
  if (!before) throw Error("No viewport");
  await page.setViewportSize({ width, height: width < 600 ? 780 : before.height });
  try {
    await run();
  } finally {
    await page.setViewportSize(before);
  }
}

/** The member's DM with their agent as its own chat (a phone shows the list at the agent's root). */
async function openDm(page: Page, owner: Owner) {
  await page.goto(
    `${BASE_URL}/agent/${encodeURIComponent(owner.agentId)}/c/${encodeURIComponent(owner.dmId)}`,
  );
}
async function openWhatsAppPage(page: Page, owner: Owner) {
  await page.goto(`${BASE_URL}/agent/${encodeURIComponent(owner.agentId)}/whatsapp`);
  await expect(page.getByTestId("whatsapp-page")).toBeVisible();
}
const pagePill = (page: Page, word: string) =>
  page.getByTestId("whatsapp-page").getByText(word, { exact: true }).first();

async function a11y(page: Page, selector: string) {
  await expectNoSeriousA11y(page, selector, { failOn: ["color-contrast"], requireAxe: true });
}

test("a member links their own WhatsApp for their agent, chooses chats, approves one send and disconnects", async ({
  browser,
}, info) => {
  const f = await fixture(browser, info);
  const cell = await startCell();
  const { admin } = f;
  let owner: Owner | undefined;
  const NUMBER = testNumber();
  try {
    await step("The admin turns personal WhatsApp on in Settings → Messaging", async () => {
      const page = f.page;
      await page.goto(settings);
      const section = page.getByTestId("whatsapp-org-switch");
      await expect(section).toBeVisible({ timeout: 20_000 });
      const toggle = section.getByRole("switch", { name: "Allow personal WhatsApp" });
      // The other project may have turned it on already: only an off switch is pressed.
      if ((await toggle.getAttribute("aria-checked")) !== "true") {
        const saved = page.waitForResponse(
          (r) => r.request().method() === "PUT" && r.url().endsWith("/messaging/personal-settings"),
        );
        await toggle.click();
        expect((await saved).ok()).toBe(true);
      }
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      expect((await enablePersonal(admin)).enabled).toBe(true);
      if (!isMobile()) await bothThemes(page, "admin-switch-1440", section);
    });

    owner = await memberWithAgent(admin);
    const me = owner;
    const { page } = await f.as(me);
    // Every request from here on is checked for the pairing number.
    watchRequests(page);

    await step("The agent offers the link card in the member's DM", async () => {
      const turn = await ownerTurn(cell, me, "Can you help me with my WhatsApp?");
      expect(turn.turn?.tools).toContain("ocw_whatsapp_draft");
      const posted = await agentCall<{ ok: boolean; status?: string }>(cell, turn, "ocw_whatsapp_draft", {
        action: "offer_link",
      });
      expect(posted).toMatchObject({ ok: true, status: "card_posted" });
      await finish(cell, turn, "Here is how to connect it.");
      await openDm(page, me);
      const card = linkCard(page);
      await expect(card).toHaveAttribute("data-state", "offer", { timeout: 20_000 });
      await expect(card.locator('[data-variant="band"]')).toHaveAttribute("data-motion", "off");
      await expect(button(card, "Connect my WhatsApp")).toBeVisible();
      await expect(button(card, "Not now")).toBeVisible();
      await a11y(page, '[data-testid="whatsapp-link-card"]');
      if (isMobile()) {
        await atWidth(page, 360, async () => {
          await noOverflow(page);
          for (const name of ["Connect my WhatsApp", "Not now"]) {
            const box = await button(card, name).boundingBox();
            expect(box?.height ?? 0, `${name} is a 44 px target`).toBeGreaterThanOrEqual(44);
          }
          // The card is taller than a phone: the review shot is the screen with its footer scrolled into reach (an
          // element shot would stitch the sticky header over the card).
          await button(card, "Connect my WhatsApp").scrollIntoViewIfNeeded();
          await bothThemes(page, "offer-360");
          // The context runs with reduced motion: the band is the same static frame.
          await page.emulateMedia({ reducedMotion: "reduce" });
          await screenshot(page, "offer-360-reduced-motion", "light");
        });
      } else {
        await bothThemes(page, "offer-1440", card);
        await atWidth(page, 768, () => bothThemes(page, "offer-768", card));
      }
      await assertNoNumber(page, NUMBER);
    });

    await step("The WhatsApp page says not linked before linking", async () => {
      await openWhatsAppPage(page, me);
      await expect(pagePill(page, "Not linked")).toBeVisible();
      await a11y(page, '[data-testid="whatsapp-page"]');
      if (isMobile()) await atWidth(page, 360, () => bothThemes(page, "page-not-linked-360"));
      else await bothThemes(page, "page-not-linked-1440");
      await openDm(page, me);
    });

    await step(isMobile() ? "The member links with their number" : "The member links by QR", async () => {
      const card = linkCard(page);
      await expect(card).toHaveAttribute("data-state", "offer", { timeout: 20_000 });
      await button(card, "Connect my WhatsApp").click();
      const flow = page.getByTestId("whatsapp-link-flow");
      await expect(flow).toBeVisible({ timeout: 20_000 });
      const id = await linkId(me.api);
      if (isMobile()) {
        await expect(flow).toHaveAttribute("data-method", "code");
        await page.getByLabel("Your WhatsApp number").fill(NUMBER);
        await assertNoNumber(page, NUMBER);
        const asked = page.waitForResponse(
          (r) => r.request().method() === "POST" && new URL(r.url()).pathname === `${ME}/pair-code`,
        );
        await button(flow, "Get code").click();
        expect((await asked).ok()).toBe(true);
        await expect(flow.getByRole("img", { name: /A\W*B\W*C\W*D/ })).toBeVisible({ timeout: 20_000 });
        await expect(button(flow, "Copy code")).toBeVisible();
        await assertNoNumber(page, NUMBER);
        await atWidth(page, 360, async () => {
          await noOverflow(page);
          await bothThemes(page, "flow-number-code-360");
        });
        await signal(id, ["pair_code"]);
      } else {
        await expect(flow).toHaveAttribute("data-method", "qr");
        await expect(flow.locator("canvas")).toHaveCount(1, { timeout: 20_000 });
        await screenshot(page, "flow-qr-1440", "dark", page.getByRole("dialog", { name: "Link WhatsApp" }));
        await signal(id, ["open"]);
      }
      await expect(flow).toHaveCount(0, { timeout: 20_000 });
      await expect
        .poll(async () => (await personalStatus(me.api)).link?.status ?? "none", { timeout: 20_000 })
        .toMatch(/^(connected|syncing)$/);
      await assertNoNumber(page, NUMBER);
    });

    let fixtureChat = "";
    await step("The phone's history arrives and the agent suggests the work chats", async () => {
      const id = await linkId(me.api);
      await signal(id, ["personal_history"]);
      const one = await chatNamed(me, "Fixture chat");
      const group = await chatNamed(me, "Fixture group");
      fixtureChat = one.id;
      const turn = await ownerTurn(cell, me, "Which of my chats are about work?");
      const names = await agentCall<{ ok: boolean; chats?: { chatRef: string; name: string | null }[] }>(
        cell,
        turn,
        "ocw_whatsapp_read",
        { action: "chats", scope: "names" },
      );
      expect(names.ok).toBe(true);
      expect(names.chats?.map((c) => c.chatRef).sort()).toEqual(
        expect.arrayContaining([one.id, group.id].sort()),
      );
      // No address or number: refs are ids (removed first, a UUID can hold a long run of digits).
      expect(withoutIds(JSON.stringify(names))).not.toMatch(/@s\.whatsapp\.net|@g\.us|\d{9,}/);
      const proposed = await agentCall<{ ok: boolean; status?: string }>(cell, turn, "ocw_whatsapp_draft", {
        action: "propose_chats",
        chatRefs: [one.id, group.id],
      });
      expect(proposed).toMatchObject({ ok: true, status: "card_posted" });
      await finish(cell, turn, "I suggested two chats.");
    });

    await step("The member saves the suggested chats in the picker", async () => {
      await openDm(page, me);
      const card = linkCard(page);
      await expect(button(card, "Choose chats")).toBeVisible({ timeout: 30_000 });
      await button(card, "Choose chats").click();
      const picker = pickerDialog(page);
      await expect(picker).toBeVisible();
      await expect(picker.getByText("Suggested", { exact: true })).toHaveCount(2);
      await a11y(page, '[role="dialog"]');
      if (isMobile()) await atWidth(page, 360, () => bothThemes(page, "picker-360", picker));
      else await bothThemes(page, "picker-1440", picker);
      for (const name of [/Fixture chat/, /Fixture group/])
        await picker.getByRole("checkbox", { name }).check();
      await button(picker, "Save (2)").click();
      await expect(page.getByText("Alter will read 2 chats.")).toBeVisible();
      await expect(picker).toHaveCount(0);
      await expect
        .poll(async () => (await chats(me)).chats.filter((c) => c.allowed).length, { timeout: 15_000 })
        .toBe(2);
      await assertNoNumber(page, NUMBER);
    });

    await step("A live message arrives and the agent reads it", async () => {
      await signal(await linkId(me.api), ["personal_text"]);
      await expect
        .poll(async () => (await chats(me)).chats.find((c) => c.id === fixtureChat)?.hasMessages, {
          timeout: 20_000,
        })
        .toBe(true);
      const turn = await ownerTurn(cell, me, "What did they write in the fixture chat?");
      let texts: string[] = [];
      await expect
        .poll(
          async () => {
            const read = await agentCall<{ ok: boolean; messages?: { text: string | null }[] }>(
              cell,
              turn,
              "ocw_whatsapp_read",
              { action: "read", chatRef: fixtureChat },
            );
            texts = (read.messages ?? []).map((m) => m.text ?? "");
            return read.ok && texts.includes("Personal fixture");
          },
          { timeout: 20_000, intervals: [1000, 2000, 3000] },
        )
        .toBe(true);
      expect(texts.join(" ")).not.toMatch(/\d{9,}/);
      await finish(cell, turn, "They wrote one message.");
    });

    await step("The WhatsApp page shows the link, and removing a chat with messages asks first", async () => {
      await openWhatsAppPage(page, me);
      await expect(pagePill(page, "Connected")).toBeVisible({ timeout: 20_000 });
      await a11y(page, '[data-testid="whatsapp-page"]');
      if (isMobile())
        await atWidth(page, 360, async () => {
          await noOverflow(page);
          await bothThemes(page, "page-linked-360");
        });
      else await bothThemes(page, "page-linked-1440");
      await page.getByTestId("whatsapp-choose-chats").click();
      const picker = pickerDialog(page);
      await expect(picker).toBeVisible();
      // Both saved chats read ticked (the picker lists rows only once it has read them), then one is unticked.
      const chatBox = picker.getByRole("checkbox", { name: /Fixture chat/ });
      await expect(chatBox).toBeChecked();
      await expect(picker.getByRole("checkbox", { name: /Fixture group/ })).toBeChecked();
      await chatBox.uncheck();
      await button(picker, "Save (1)").click();
      const confirm = page.getByRole("dialog", { name: "Remove 1 chats?" });
      await expect(confirm).toBeVisible();
      await expect(button(confirm, "Keep chats")).toBeFocused();
      await expect(button(confirm, "Remove and delete")).toBeVisible();
      if (isMobile()) await atWidth(page, 360, () => bothThemes(page, "picker-remove-confirm-360", confirm));
      else await bothThemes(page, "picker-remove-confirm-1440", confirm);
      await button(confirm, "Keep chats").click();
      await expect(confirm).toHaveCount(0);
      while ((await page.getByRole("dialog").count()) > 0) await page.keyboard.press("Escape");
      expect((await chats(me)).chats.filter((c) => c.allowed).length).toBe(2);
      await assertNoNumber(page, NUMBER);
    });

    await step("A follow-up created through its proposal card appears on the page", async () => {
      const turn = await ownerTurn(cell, me, "Tell me when the fixture chat waits for my answer.");
      const proposed = await agentCall<{ ok: boolean }>(cell, turn, "ocw_automation_propose", {
        name: FOLLOW_UP,
        instructions: RULE,
        schedule: { cron: "*/10 * * * *", timeZone: "Europe/Madrid" },
        target: { kind: "dm" },
        source: "personal_whatsapp",
      });
      expect(proposed.ok).toBe(true);
      await finish(cell, turn, "I proposed a follow-up.");
      await openDm(page, me);
      const card = page.getByTestId("agent-card").filter({ hasText: `Create “${FOLLOW_UP}”` });
      await expect(card).toBeVisible({ timeout: 20_000 });
      await card.getByTestId("agent-card-create").click();
      const dialog = page.getByTestId("agent-card-confirm");
      await expect(dialog).toBeVisible();
      await dialog.getByTestId("agent-card-confirm-submit").click();
      await expect(dialog).toBeHidden();
      await expect(card.getByTestId("agent-card-status")).toContainText("Created", { timeout: 15_000 });
      // The decision is the agent's next private turn; it ends before the member's next message can start one.
      const decided = await cell.waitFor((e) => e.type === "agent.card_action.v1", 20_000);
      await finish(cell, decided.data as unknown as MentionPayload, "The follow-up is on.");
      await openWhatsAppPage(page, me);
      await expect(page.getByTestId("whatsapp-follow-up-row").filter({ hasText: RULE })).toBeVisible({
        timeout: 15_000,
      });
    });

    await step("The member allows sending, approves one reply and the phone sends it once", async () => {
      const id = await linkId(me.api);
      const before = (await peer.stats(id)).sends;
      const toggle = page.getByTestId("whatsapp-send-switch");
      const saved = page.waitForResponse(
        (r) => r.request().method() === "PATCH" && new URL(r.url()).pathname === `${ME}/settings`,
      );
      await toggle.click();
      expect((await saved).ok()).toBe(true);
      await expect(toggle).toHaveAttribute("aria-checked", "true");
      const turn = await ownerTurn(cell, me, "Reply to the fixture chat that I'm on my way.");
      const drafted = await agentCall<{ ok: boolean; status?: string }>(cell, turn, "ocw_whatsapp_draft", {
        action: "reply",
        chatRef: fixtureChat,
        text: REPLY,
      });
      expect(drafted).toMatchObject({ ok: true, status: "card_posted" });
      await finish(cell, turn, "The reply waits for your approval.");
      await openDm(page, me);
      const card = sendCard(page);
      await expect(card).toHaveAttribute("data-state", "pending", { timeout: 20_000 });
      await expect(card).toContainText(REPLY);
      await expect(card).toContainText("Fixture chat");
      await a11y(page, '[data-testid="whatsapp-send-card"]');
      if (isMobile())
        await atWidth(page, 360, async () => {
          await noOverflow(page);
          await bothThemes(page, "send-pending-360", card);
        });
      expect((await peer.stats(id)).sends).toBe(before);
      await button(card, "Send message").click();
      await expect(card).toHaveAttribute("data-state", "sent", { timeout: 30_000 });
      await expect.poll(async () => (await peer.stats(id)).sends, { timeout: 15_000 }).toBe(before + 1);
      if (isMobile()) await atWidth(page, 360, () => bothThemes(page, "send-sent-360", card));
      await assertNoNumber(page, NUMBER);
    });

    await step("Disconnect returns the page to not linked", async () => {
      await openWhatsAppPage(page, me);
      await page.getByTestId("whatsapp-disconnect").click();
      const confirm = page.getByTestId("whatsapp-confirm");
      await expect(confirm).toBeVisible();
      await expect(page.getByTestId("whatsapp-confirm-keep")).toBeFocused();
      await page.getByTestId("whatsapp-confirm-action").click();
      await expect(page.getByTestId("whatsapp-disconnect-result")).toBeVisible({ timeout: 20_000 });
      await expect(pagePill(page, "Not linked")).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(async () => (await personalStatus(me.api)).link?.status ?? "disconnected", { timeout: 15_000 })
        .toBe("disconnected");
      expect((await chats(me)).chats).toEqual([]);
      await assertNoNumber(page, NUMBER);
    });
  } finally {
    // A link left by a failed step is removed with the member's own route; nothing else is touched.
    if (owner) {
      const left = await personalStatus(owner.api).catch(() => null);
      if (left?.link && !["setup", "disconnected"].includes(left.link.status))
        await owner.api
          .post(`${ME}/disconnect`, {
            headers: { origin: BASE_URL },
            data: { expectedRevision: left.link.revision },
          })
          .catch(() => {});
      await owner.api.dispose();
    }
    await cell.stop();
    await f.close();
  }
});
