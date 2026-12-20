import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import {
  type MessagingDetail,
  MessagingInbox,
  MessagingPreviewResult,
  type MessagingProfile,
  type MessagingRule,
} from "../../packages/contracts/src/messaging";
import type { NoticeList } from "../../packages/contracts/src/notices";
import { BASE_URL } from "../support/actors";
import { button, capture, fixture, inbox, member, noOverflow, root, step } from "../support/messaging";
import { peer } from "../support/messaging-control";
import {
  access,
  assign,
  botConnection,
  cell,
  chooseAssignment,
  consent,
  enable,
  openThread,
  operator,
  personalBot,
  profile,
  selectAccount,
  teamBot,
  threads,
  waitThread,
} from "../support/messaging-profiles";

type Kind = MessagingRule["kind"];
const names = {
  pin: "Pinned contact",
  owner: "Contact owner",
  keyword: "Exact keyword",
  menu: "Menu choice",
  default: "Default",
};
async function rule(page: Page, kind: Kind, p: MessagingProfile, match = "") {
  await page.getByRole("combobox", { name: "New rule" }).selectOption(kind);
  await button(page, "Add rule").click();
  const row = page.getByRole("group", { name: new RegExp("Priority . · " + names[kind]) });
  if (kind === "pin" || kind === "owner")
    await row.getByRole("combobox", { name: "Contact", exact: true }).selectOption(match);
  else if (kind !== "default") await row.getByLabel(names[kind], { exact: true }).fill(match);
  await row
    .getByRole("combobox", {
      name: kind === "owner" ? "Owner and public profile" : "Public profile",
      exact: true,
    })
    .selectOption(p.id);
}
async function preview(page: Page, kind: Kind, p: MessagingProfile, text: string, id?: string) {
  await button(page, "Preview route").click();
  if (id) await page.getByRole("combobox", { name: "Masked contact" }).selectOption(id);
  const sample = page.getByLabel("Sample text");
  await sample.fill(text);
  const submit = button(page, "Preview route");
  await expect(submit).toBeEnabled();
  if (kind === "default") {
    await sample.press("Tab");
    await expect(submit).toBeFocused();
  }
  const decision = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/routing/preview"),
    { timeout: 20_000 },
  );
  if (kind === "default") await page.keyboard.press("Enter");
  else await submit.click();
  const response = await decision;
  expect(response.status()).toBe(200);
  const selected = MessagingPreviewResult.parse(await response.json());
  expect(selected.kind === kind && selected.profileId === p.id).toBe(true);
  await expect(page.getByText(p.scope.name + " · " + names[kind], { exact: true })).toBeVisible({
    timeout: 10_000,
  });
  await button(page, "Close preview").click();
}
async function notices(api: APIRequestContext, id: string) {
  const response = await api.get("/api/v1/me/notices?tab=open");
  expect(response.ok()).toBe(true);
  const list = (await response.json()) as NoticeList;
  return list.items.filter((n) => n.link?.kind === "messaging_thread" && n.link.threadId === id);
}
test("private routing, claim race, assignment and a fresh release", async ({ browser }, info) => {
  const f = await fixture(browser, info);
  const { page, admin } = f;
  const first = await operator(admin),
    second = await operator(admin);
  const a = await f.as(first),
    b = await f.as(second),
    other = await f.as(await member(admin));
  const reception = await teamBot(admin),
    personal = await personalBot(b.api);
  const bridge = await cell();
  try {
    await page.goto(BASE_URL + "/settings/messaging");
    const link = await step("Create a shared inbox", () => f.create("telegram"));
    await step("Choose operators", () => access(page, [first, second]));
    const bot = await step("Connect the synthetic bot", () => botConnection(page, admin, link.id));
    const owned = await step("Request owner approval", () =>
      profile(page, personal, "Owner desk", { personal: true }),
    );
    await step("Grant the public revision independently", async () => {
      await consent(b.page, link.label);
      await selectAccount(page, link.label);
    });
    const desk = await step("Publish a team profile", () => profile(page, reception, "Ticket desk"));
    const start = await peer.modelStats();
    const contact = await step("Reject unsupported and accept direct contacts", async () => {
      await peer.events(bot.id, ["unsupported", "ticket", "tickets"]);
      const item = await waitThread(admin, link.id, (t) => t.waiting);
      expect((await threads(admin, link.id)).length).toBe(1);
      expect(item.route).toBe("unassigned");
      expect(item.contact).toMatch(/^Contact · [A-F0-9]{8}$/);
      expect((await other.api.get(root + "/threads")).status()).toBe(403);
      expect((await other.api.get(root + "/threads/" + item.id)).status()).toBe(404);
      expect((await admin.get(root + "/threads/" + item.id)).status()).toBe(404);
      return item;
    });
    await step("Preview each routing priority without sending", async () => {
      await selectAccount(page, link.label);
      await rule(page, "default", desk);
      await preview(page, "default", desk, "example", contact.id);
      await rule(page, "keyword", desk, "ticket");
      await preview(page, "keyword", desk, "Ticket", contact.id);
      await rule(page, "menu", owned, "1");
      await preview(page, "menu", owned, "1", contact.id);
      await rule(page, "owner", owned, contact.id);
      await preview(page, "owner", owned, "ticket", contact.id);
      await rule(page, "pin", desk, contact.id);
      await preview(page, "pin", desk, "1", contact.id);
      await capture(page, info, "messaging-routing", page.getByRole("list", { name: "Routing priority" }));
      const saved = page.waitForResponse(
        (r) => r.request().method() === "PATCH" && r.url().endsWith("/routing"),
      );
      await button(page, "Save rules").click();
      expect((await saved).ok()).toBe(true);
      expect((await peer.stats(bot.id)).sends).toBe(0);
      expect((await peer.modelStats()).calls).toBe(start.calls);
      await selectAccount(page, link.label);
      await enable(page, admin, link.id);
    });
    const path = root + "/threads/" + contact.id;
    await step("Keep current assignment and show metadata only", async () => {
      const updates = (await peer.stats(bot.id)).updates;
      await peer.events(bot.id, ["menu"]);
      await expect.poll(async () => (await peer.stats(bot.id)).updates).toBeGreaterThan(updates);
      expect((await threads(admin, link.id))[0]?.route).toBe("unassigned");
      const loaded = a.page.waitForResponse(
        (r) => r.request().method() === "GET" && new URL(r.url()).pathname === root + "/threads",
        { timeout: 25_000 },
      );
      await a.page.goto(inbox);
      const response = await loaded;
      expect(response.status()).toBe(200);
      const queue = MessagingInbox.parse(await response.json());
      expect(queue.items.some((item) => item.id === contact.id && item.waiting && !item.canReadThread)).toBe(
        true,
      );
      const region = a.page.getByRole("region", { name: "Conversations" });
      await expect(region.getByText(contact.contact)).toBeVisible({ timeout: 12_000 });
      await expect(region.getByText("ticket", { exact: true })).toHaveCount(0);
      const width = () => region.evaluate((element) => Math.round(element.getBoundingClientRect().width));
      if (info.project.name === "mobile") {
        await expect.poll(width).toBe(390);
        await a.page.setViewportSize({ width: 320, height: 740 });
        await expect.poll(width).toBe(320);
        await noOverflow(a.page);
        await a.page.setViewportSize({ width: 390, height: 844 });
        await expect.poll(width).toBe(390);
      } else {
        await expect.poll(width).toBe(320);
      }
      await capture(a.page, info, "messaging-queue", region);
      await openThread(a.page, contact.id);
      await openThread(b.page, contact.id);
      await expect(a.page.getByText("Only the current assignee can open private messages.")).toBeVisible();
    });
    const { winner, recipient, target } = await step("Race independent claims", async () => {
      await openThread(page, contact.id);
      const dispatcher = await chooseAssignment(page, "Assign", first.userId);
      await expect(dispatcher).toBeEnabled();
      const confirmA = await chooseAssignment(a.page, "Claim");
      const confirmB = await chooseAssignment(b.page, "Claim");
      const accepts = [a, b].map(({ page }) =>
        page.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/transfer")),
      );
      await Promise.all([confirmA.click(), confirmB.click()]);
      const statuses = (await Promise.all(accepts)).map((r) => r.status());
      expect(statuses.slice().sort()).toEqual([200, 409]);
      const stale = page.getByRole("dialog", { name: /Assign/ });
      await expect(stale.getByText("Already assigned or changed. Refresh the inbox.")).toBeVisible({
        timeout: 12_000,
      });
      await expect(dispatcher).toBeDisabled();
      await expect(dispatcher).toHaveCSS("opacity", "1");
      const aligned = await stale.getByRole("alert").evaluate((node) => {
        const icon = node.querySelector("svg")?.getBoundingClientRect();
        const text = node.querySelector("span span")?.getBoundingClientRect();
        return !!icon && !!text && Math.abs(icon.top - text.top) < 6 && icon.right <= text.left;
      });
      expect(aligned).toBe(true);
      await expect(stale.getByRole("combobox")).toHaveCount(0);
      await capture(page, info, "messaging-takeover", stale);
      await button(stale, "Cancel").press("Enter");
      await expect(stale).toHaveCount(0);
      const [winner, recipient, target] =
        statuses[0] === 200 ? ([a, b, second] as const) : ([b, a, first] as const);
      await recipient.page.goto(inbox);
      expect((await recipient.api.get(path)).status()).toBe(404);
      await expect(winner.page.getByLabel("Private reply")).toBeEnabled({ timeout: 10_000 });
      if (info.project.name === "mobile")
        await expect(winner.page.getByRole("region", { name: "Conversations" })).toBeHidden();
      return { winner, recipient, target };
    });
    const cursor = await step("Replay a human submission exactly once", async () => {
      const before = await winner.api.get(path + "?limit=1");
      const data = (await before.json()) as MessagingDetail;
      expect(!!data.nextCursor).toBe(true);
      await winner.page.getByLabel("Private reply").fill("Fixture acknowledgment.");
      const sent = winner.page.waitForResponse(
        (r) => r.request().method() === "POST" && r.url().endsWith("/replies"),
      );
      await button(winner.page, "Send reply").press("Enter");
      const response = await sent;
      expect(response.ok()).toBe(true);
      const repeat = await winner.api.post(path + "/replies", { data: response.request().postDataJSON() });
      expect(repeat.ok()).toBe(true);
      expect((await repeat.json()).id === (await response.json()).id).toBe(true);
      await expect.poll(async () => (await peer.stats(bot.id)).sends, { timeout: 15_000 }).toBe(1);
      await expect(winner.page.getByText("Submitted", { exact: true }).first()).toBeVisible({
        timeout: 12_000,
      });
      return data.nextCursor ?? "";
    });
    await step("Transfer and invalidate draft and cursor", async () => {
      await winner.page.getByLabel("Private reply").fill("DRAFT_PRIVATE_CANARY");
      await openThread(page, contact.id);
      const transfer = await assign(page, "Transfer", target.userId);
      const repeat = await admin.post(path + "/transfer", { data: transfer.postDataJSON() });
      expect(repeat.ok()).toBe(true);
      await expect(winner.page.getByLabel("Private reply")).toHaveCount(0, { timeout: 12_000 });
      await expect(winner.page.getByText("ticket", { exact: true })).toHaveCount(0);
      expect((await winner.api.get(path + "?cursor=" + encodeURIComponent(cursor))).status()).toBe(404);
      expect((await recipient.api.get(path + "?cursor=" + encodeURIComponent(cursor))).status()).toBe(400);
      expect((await notices(winner.api, contact.id)).length).toBe(0);
      expect((await notices(recipient.api, contact.id)).length).toBe(1);
      expect((await notices(other.api, contact.id)).length).toBe(0);
      await recipient.page.goto(BASE_URL + "/agent/notices");
      await recipient.page.getByRole("link", { name: /A conversation needs your attention/ }).click();
      await expect(recipient.page).toHaveURL(inbox + "?thread=" + contact.id);
      await expect(recipient.page.getByLabel("Private reply")).toHaveValue("");
      await button(recipient.page, "Back").click();
      await expect(recipient.page.locator("#thread-" + contact.id)).toBeFocused();
      await noOverflow(recipient.page);
    });
    await step("Require a new event after release", async () => {
      await assign(page, "Release to bot", desk.id);
      await waitThread(
        admin,
        link.id,
        (t) => t.id === contact.id && !t.fresh && !t.assignee && t.profileId === desk.id,
      );
      expect((await peer.stats(bot.id)).sends).toBe(1);
      expect((await peer.modelStats()).calls).toBe(start.calls);
      await peer.events(bot.id, ["ticket"]);
      await expect.poll(async () => (await peer.stats(bot.id)).sends, { timeout: 18_000 }).toBe(2);
      expect((await peer.stats(bot.id)).disclosures).toBe(1);
    });
    await step("Transfer during generation and discard late output", async () => {
      await peer.model("pause");
      await peer.events(bot.id, ["ticket"], 2);
      const hot = await waitThread(admin, link.id, (t) => t.id !== contact.id && t.route === "keyword");
      await expect.poll(async () => (await peer.modelStats()).held, { timeout: 12_000 }).toBe(1);
      await openThread(page, hot.id);
      const confirm = await chooseAssignment(page, "Assign");
      await expect(confirm).toBeDisabled();
      await page.getByRole("dialog").getByRole("combobox").selectOption(first.userId);
      await confirm.click();
      await waitThread(admin, link.id, (t) => t.id === hot.id && t.assignee?.id === first.userId);
      await peer.model("ok");
      await expect.poll(async () => (await peer.modelStats()).held).toBe(0);
      expect((await notices(a.api, hot.id)).length).toBe(1);
      expect((await peer.stats(bot.id)).sends).toBe(2);
      expect((await peer.modelStats()).leaks).toBe(0);
      expect(bridge.toolCallRequests.length).toBe(0);
    });
  } finally {
    await peer.model("ok");
    await bridge.stop();
    await f.close();
  }
});
