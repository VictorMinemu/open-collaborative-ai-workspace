import { expect, type Page, test } from "@playwright/test";
import { apiAs, BASE_URL, createChannel, ensureMember, openAs, SAM } from "../support/actors";
import { messageRow, openMessageActions, postAs } from "../support/chat";
import { ADMIN, shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
async function action(page: Page, id: string, project: string, key: string) {
  page.setDefaultTimeout(10000);
  const actions = await openMessageActions(page, id, project);
  if (project === "mobile") await actions.getByTestId(key).click();
  else {
    await actions.getByTestId("message-more").press("Enter");
    await page.getByTestId("message-menu").getByTestId(key).press("Enter");
  }
}
test("authorized copy uses current visible Markdown and rejects a withdrawn grant", async ({
  browser,
}, info) => {
  test.setTimeout(90_000);
  const admin = await apiAs(ADMIN);
  const member = await ensureMember(admin, SAM, "developer");
  const channel = await createChannel(admin, `copy-${Date.now()}`, "private");
  const members = `/api/v1/channels/${channel}/members`;
  expect((await admin.post(members, { data: { kind: "user", id: member } })).ok()).toBe(true);
  const source = await postAs(admin, channel, "**Release**");
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    // An in-browser clipboard keeps the host clipboard untouched.
    await page.addInitScript(() => {
      let text = "";
      Object.defineProperty(navigator, "clipboard", {
        value: {
          write: async (items: ClipboardItem[]) => {
            text = await (await items[0]!.getType("text/plain")).text();
          },
          writeText: async (value: string) => {
            text = value;
          },
          readText: async () => text,
        },
      });
    });
    await page.goto(`${BASE_URL}/chat/${channel}`);
    await expect(messageRow(page, source.id)).toContainText("Release", { timeout: 20_000 });
    await action(page, source.id, info.project.name, "copy-markdown");
    await expect(page.getByText("Copied", { exact: true })).toBeVisible();
    await shot(page, `Q/copied-${info.project.name}`);
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    expect(await clipboard()).toBe("**Release**");
    const path = `/api/v1/messages/${source.id}/copy-message`;
    await page.route(`**${path}`, async (route) => {
      expect((await admin.delete(`${members}/user/${member}`)).ok()).toBe(true);
      await route.continue();
    });
    const denied = page.waitForResponse((res) => res.url().endsWith(path));
    await action(page, source.id, info.project.name, "copy-text");
    expect((await denied).status()).toBe(404);
    expect(await clipboard()).toBe("**Release**");
  } finally {
    await context.close();
    await admin.dispose();
  }
});

import { heldTurn } from "../support/agent-dock";
import { botChat, holdFirst, mentionsOf, sendText } from "../support/chat-ergonomics";
import { chmuFixtures } from "../support/chmu-fixtures";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";

async function reply(page: Page, conversationId: string, box = "composer") {
  await expect(page.getByTestId(`${box}-send`)).toBeEnabled();
  const response = page.waitForResponse(
    (r) => r.url().endsWith(`/conversations/${conversationId}/messages`) && r.request().method() === "POST",
    { timeout: 10000 },
  );
  await page.getByTestId(box).press("Enter");
  const r = await response;
  expect(r.ok()).toBe(true);
  return (await r.json()) as {
    id: string;
    body: string;
    authorId: string;
    threadId: string | null;
    quote: { id: string; state: string };
  };
}
test("the channel reply keeps its author through edits, jump and delete, and Escape keeps typed text", async ({
  browser,
}, info) => {
  test.setTimeout(100_000);
  const f = await chmuFixtures();
  const channel = await createChannel(f.owner, `quoted-${Date.now()}`, "private");
  const add = await f.owner.post(`/api/v1/channels/${channel}/members`, {
    data: { kind: "user", id: f.peerId },
  });
  expect(add.ok()).toBe(true);
  const source = await postAs(f.owner, channel, `Friday release ${"👩‍🔬".repeat(70)}`);
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    await page.goto(`${BASE_URL}/chat/${channel}`);
    const box = page.getByTestId("composer");
    await box.fill("I can review");
    if (info.project.name === "mobile") {
      const sheet = await openMessageActions(page, source.id, info.project.name);
      await expectTouchTargets(page, sheet);
      await shot(page, "Q/action-sheet-mobile");
      await sheet.getByTestId("quote-message").click();
    } else await action(page, source.id, info.project.name, "quote-message");
    await expect(page.getByTestId("quote-preview")).toContainText("Friday release");
    await expect(box).toBeFocused();
    await expectNoSidewaysScroll(page);
    if (info.project.name === "mobile") await expectTouchTargets(page, page.getByTestId("quote-preview"));
    await shot(page, `Q/draft-${info.project.name}`);
    await box.press("Escape");
    await expect(page.getByTestId("quote-preview")).toHaveCount(0);
    await expect(box).toHaveValue("I can review");
    await action(page, source.id, info.project.name, "quote-message");
    await expect(page.getByRole("button", { name: "Remove quote" })).toBeVisible();
    const sent = await reply(page, channel);
    expect(sent.authorId === f.peerId && sent.quote.id === source.id && sent.threadId === null).toBe(true);
    const row = messageRow(page, sent.id);
    const quote = row.getByTestId("quote-preview");
    await expect(quote).toContainText("Friday release");
    await expect(row).toContainText("I can review");
    const path = `/api/v1/messages/${source.id}`;
    expect((await f.owner.patch(path, { data: { body: "Monday release" } })).ok()).toBe(true);
    await expect(quote).toContainText("Monday release");
    await shot(page, `Q/edited-${info.project.name}`);
    await expect(quote).toContainText("Edited");
    await quote.getByRole("link", { name: "Jump to message" }).click();
    await expect.poll(() => new URL(page.url()).searchParams.get("m")).toBe(source.id);
    await expect(quote).toContainText("Monday release");
    expect((await f.owner.delete(path)).ok()).toBe(true);
    await expect(quote).toHaveText("Original message unavailable");
    await expect(quote.locator("a")).toHaveCount(0);
    await expectNoSidewaysScroll(page);
    await shot(page, `Q/unavailable-${info.project.name}`);
    await page.reload();
    await expect(quote).toHaveText("Original message unavailable");
    await expectNoSidewaysScroll(page);
  } finally {
    await context.close();
    await f.close();
  }
});

test("a direct and a group conversation share the same reply action, and a thread keeps its root", async ({
  browser,
}, info) => {
  test.setTimeout(130_000);
  const f = await chmuFixtures();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    for (const people of [[f.peerId], [f.peerId, f.revokedId]]) {
      const response = await f.owner.post("/api/v1/dms", {
        data: { participants: people.map((id) => ({ kind: "user", id })) },
      });
      expect(response.ok()).toBe(true);
      const id = String((await response.json()).id);
      const source = await postAs(f.owner, id, "Quarterly report");
      await page.goto(`${BASE_URL}/chat/dm/${id}`);
      await action(page, source.id, info.project.name, "quote-message");
      await expect(page.getByRole("button", { name: "Remove quote" })).toBeVisible();
      await page.getByTestId("composer").fill("The report is ready");
      const sent = await reply(page, id);
      expect(sent.quote.id === source.id && sent.authorId === f.peerId).toBe(true);
      await expect(messageRow(page, sent.id).getByTestId("quote-preview")).toContainText("Quarterly report");
    }
    const channel = await createChannel(f.owner, `thread-${Date.now()}`, "private");
    expect(
      (
        await f.owner.post(`/api/v1/channels/${channel}/members`, { data: { kind: "user", id: f.peerId } })
      ).ok(),
    ).toBe(true);
    const root = await postAs(f.owner, channel, "Planning");
    const source = await postAs(f.peer, channel, "My question", { threadRootId: root.id });
    await page.goto(`${BASE_URL}/chat/${channel}?thread=${root.id}`);
    await action(page, source.id, info.project.name, "quote-message");
    await expect(page.getByRole("button", { name: "Remove quote" })).toBeVisible();
    await page.getByTestId("thread-composer").fill("Found a solution");
    const sent = await reply(page, channel, "thread-composer");
    expect(sent.threadId === root.id && sent.quote.id === source.id).toBe(true);
    await expect(messageRow(page, sent.id).getByTestId("quote-preview")).toContainText("My question");
  } finally {
    await context.close();
    await f.close();
  }
});

test("an active personal agent queues one quoted message, with no extra wake or projection in the payload", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const f = await botChat(browser, { steerCaps: true, autoDone: true });
  try {
    const first = await holdFirst(f, "Collect the outstanding questions");
    await action(f.page, first.message.id, info.project.name, "quote-message");
    await expect(f.page.getByRole("button", { name: "Remove quote" })).toBeVisible();
    await expect(f.page.getByTestId("quote-preview")).toContainText("Collect the outstanding questions");
    await sendText(f.page, "Include the next steps");
    await expect(f.page.getByTestId("bot-queue-line")).toContainText("1 queued");
    expect(mentionsOf(f.cell, f.nova.id)).toHaveLength(1);
    await f.cell.completeHeld(first, "I found the questions.");
    const next = await heldTurn(f.cell, f.nova.id, "Include the next steps");
    expect(next.message.text === "Include the next steps").toBe(true);
    expect(Object.hasOwn(next.message, "quote")).toBe(false);
    await f.cell.completeHeld(next, "The next steps are included.");
    await expect(messageRow(f.page, next.message.id).getByTestId("quote-preview")).toContainText(
      "Collect the outstanding questions",
    );
    expect(mentionsOf(f.cell, f.nova.id)).toHaveLength(2);
  } finally {
    await f.finish();
  }
});

test("a blocked clipboard keeps the old value until the member retries with a fresh authorized projection", async ({
  browser,
}, info) => {
  const f = await chmuFixtures();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    const channel = await createChannel(f.owner, "plain-" + Date.now(), "private");
    expect(
      (
        await f.owner.post("/api/v1/channels/" + channel + "/members", {
          data: { kind: "user", id: f.peerId },
        })
      ).ok(),
    ).toBe(true);
    const msg = await postAs(f.owner, channel, "[Before](https://fixture.invalid/internal)");
    await page.addInitScript(() => {
      let value = "untouched";
      let refuse = true;
      const writeText = async (text: string) => {
        if (refuse) {
          refuse = false;
          throw new DOMException("Denied", "NotAllowedError");
        }
        value = text;
      };
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText,
          write: async (items: ClipboardItem[]) =>
            writeText(await (await items[0]!.getType("text/plain")).text()),
          readText: async () => value,
        },
      });
    });
    await page.goto(BASE_URL + "/chat/" + channel);
    await expect(messageRow(page, msg.id)).toContainText("Before");
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    await action(page, msg.id, info.project.name, "copy-text");
    await expect(page.getByText("Clipboard access is unavailable.", { exact: true })).toBeVisible();
    await expect(page.getByText("Copied", { exact: true })).toHaveCount(0);
    expect(await clipboard()).toBe("untouched");
    expect(
      (
        await f.owner.patch("/api/v1/messages/" + msg.id, {
          data: { body: "**Review** [Monday](https://fixture.invalid/private)" },
        })
      ).ok(),
    ).toBe(true);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(page.getByText("Copied", { exact: true })).toBeVisible();
    expect(await clipboard()).toBe("Review Monday");
  } finally {
    await context.close();
    await f.close();
  }
});

test("pinned and saved replies recheck edited and removed sources across a reconnect and return", async ({
  browser,
}, info) => {
  test.setTimeout(90_000);
  const f = await chmuFixtures();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    const channel = await createChannel(f.owner, "pin-return-" + Date.now(), "private");
    expect(
      (
        await f.owner.post("/api/v1/channels/" + channel + "/members", {
          data: { kind: "user", id: f.peerId },
        })
      ).ok(),
    ).toBe(true);
    const original = await postAs(f.owner, channel, "Thursday review");
    const url = BASE_URL + "/chat/" + channel;
    await page.goto(url);
    await expect(messageRow(page, original.id)).toContainText("Thursday review");
    await action(page, original.id, info.project.name, "quote-message");
    await page.getByTestId("composer").fill("The agenda is ready");
    const sent = await reply(page, channel);
    const pin = "/api/v1/conversations/" + channel + "/pins/" + sent.id;
    expect((await f.owner.put(pin)).ok()).toBe(true);
    const actions = await openMessageActions(page, sent.id, info.project.name);
    await actions.getByTestId("save-message").click();
    await expect(messageRow(page, sent.id).getByTestId("saved-label")).toBeVisible();
    const pins = page.getByTestId("pinned-button");
    const sheet = page.getByTestId("pinned-sheet");
    await pins.press("Enter");
    const item = sheet.getByTestId("pinned-item");
    await expect(item.getByTestId("quote-preview")).toContainText("Thursday review");
    await expect(item.getByTestId("pinned-unpin")).toHaveCount(0);
    expect((await f.peer.delete(pin)).status()).toBe(403);
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(pins).toBeFocused();
    await context.setOffline(true);
    const ref = "/api/v1/messages/" + original.id;
    expect((await f.owner.patch(ref, { data: { body: "Friday review" } })).ok()).toBe(true);
    await context.setOffline(false);
    const preview = messageRow(page, sent.id).getByTestId("quote-preview");
    await expect(preview).toContainText("Friday review", { timeout: 20_000 });
    await pins.click();
    await expect(item.getByTestId("quote-preview")).toContainText("Friday review");
    await item.getByRole("button", { name: "Jump to message" }).click();
    await expect(sheet).toBeHidden();
    await expect.poll(() => new URL(page.url()).searchParams.get("m")).toBe(original.id);
    const saved = page.getByTestId("saved-item").filter({ hasText: "The agenda is ready" });
    const savedUrl = BASE_URL + "/chat/saved";
    await page.goto(savedUrl);
    await expect(saved.getByTestId("quote-preview")).toContainText("Friday review");
    await saved.getByRole("button", { name: "Jump to message" }).press("Enter");
    await expect.poll(() => new URL(page.url()).searchParams.get("m")).toBe(original.id);
    expect((await f.owner.delete(ref)).ok()).toBe(true);
    await expect(preview).toContainText("Original message unavailable");
    await pins.click();
    await expect(item.getByTestId("quote-preview")).toHaveText("Original message unavailable");
    await expect(item.getByRole("button", { name: "Jump to message" })).toHaveCount(0);
    await page.goto(savedUrl);
    await expect(saved.getByTestId("quote-preview")).toHaveText("Original message unavailable");
    await expect(saved).not.toContainText("Friday review");
    await saved.getByTestId("saved-remove").click();
    await expect(saved).toHaveCount(0);
    expect((await f.owner.delete(pin)).ok()).toBe(true);
  } finally {
    await context.close();
    await f.close();
  }
});
