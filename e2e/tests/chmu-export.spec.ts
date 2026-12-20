import { expect, type Page, test } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { BASE_URL, createChannel, openAs, SAM } from "../support/actors";
import { freshPersonalAgent } from "../support/agent-section";
import { lastAssistant, openNewAiChat, sendAi } from "../support/ai-chat";
import { postAs } from "../support/chat";
import { chmuFixtures } from "../support/chmu-fixtures";
import { expectNoSidewaysScroll } from "../support/layout";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(150000);

async function show(page: Page, trigger = "channel-menu") {
  await page.getByTestId(trigger).click();
  await page.getByText("Export conversation", { exact: true }).click();
  const panel = page.getByTestId("export-dialog");
  await expect(panel).toContainText("Includes current messages and readable thread replies.");
  await expectNoSidewaysScroll(page);
  return panel;
}
test("portable copies include thread replies and reopen in Files with the exact downloaded bytes", async ({
  browser,
}, info) => {
  const f = await chmuFixtures();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  page.setDefaultTimeout(30000);
  try {
    await freshPersonalAgent(SAM, f.peerId);
    const id = await createChannel(f.owner, `notes-${Date.now()}`, "private");
    const path = `/api/v1/conversations/${id}/export`;
    const members = `/api/v1/channels/${id}/members`;
    expect((await f.owner.post(members, { data: { kind: "user", id: f.peerId } })).ok()).toBe(true);
    const root = await postAs(f.owner, id, "Product review");
    await postAs(f.owner, id, "Review the release checklist.", { threadRootId: root.id });
    expect((await f.revoked.post(path, { data: { format: "pdf", destination: "download" } })).status()).toBe(
      404,
    );
    const visit = async () => {
      await page.goto(`${BASE_URL}/chat/${id}`);
      await expect(page.locator(`[data-testid="message"][data-message-id="${root.id}"]`)).toBeVisible();
    };
    for (const format of ["Markdown", "PDF"]) {
      await visit();
      let panel = await show(page);
      await panel.getByLabel(format, { exact: true }).check();
      await shot(page, `E/picker-${info.project.name}-${format.toLowerCase()}`);
      // Observe the real HTTP decision, the UI completion and the browser download separately.
      // Each failure exposes only a protected source location, never the export or its URL.
      const download = page.waitForEvent("download", { timeout: 30000 }).catch(() => null);
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === "POST"),
        panel.getByTestId("export-confirm").click(),
      ]);
      expect(response.status()).toBe(200);
      await expect(panel.getByRole("status")).toHaveText("Your download is ready.");
      const file = await download;
      if (!file) throw new Error("Missing browser download");
      const chunks: Buffer[] = [];
      for await (const c of await file.createReadStream()) chunks.push(Buffer.from(c));
      const bytes = Buffer.concat(chunks);
      if (format === "Markdown") {
        expect(bytes.toString().includes("Reply to #1")).toBe(true);
        expect(bytes.toString().includes("Review the release checklist.")).toBe(true);
      } else expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
      await file.delete();
      await panel.getByText("Done", { exact: true }).click();
      await expect(page.getByTestId("channel-menu")).toBeFocused();
      panel = await show(page);
      await panel.getByLabel(format, { exact: true }).check();
      await panel.getByLabel("Save to Files", { exact: true }).check();
      await expect(panel).toContainText("It stays in Files");
      const name = `Review-${Date.now()}`;
      await panel.getByTestId("export-name").fill(name);
      await shot(page, `E/private-copy-${info.project.name}-${format.toLowerCase()}`);
      const [result] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === "POST"),
        panel.getByTestId("export-confirm").click(),
      ]);
      expect(result.status()).toBe(200);
      expect(result.headers()["content-type"]).toContain("application/json");
      // The user sees this receipt only after the client has read and validated the entire response.
      // A debugger's second request for the same body can race its eviction.
      await expect(panel.getByRole("status")).toHaveText("Private copy saved in Files.");
      const open = panel.locator("a").filter({ hasText: /^Open in Files$/u });
      await expect(open).toBeVisible();
      const href = await open.getAttribute("href");
      const match = /^\/agent\/([^/]+)\/files\/saved\/([^/]+)$/u.exec(href ?? "");
      Id.parse(match?.[1]);
      const savedFileId = Id.parse(match?.[2]);
      const item = `/api/v1/me/saved-files/${savedFileId}`;
      const link = await f.peer.get(item + "/link");
      expect(link.status()).toBe(200);
      const url = new URL(((await link.json()) as { url: string }).url);
      expect(url.origin).toBe(`http://127.0.0.1:${process.env.OCW_E2E_STORAGE_PORT}`);
      const truth = await fetch(url, {
        redirect: "error",
        credentials: "omit",
        signal: AbortSignal.timeout(15000),
      });
      expect(truth.ok && bytes.equals(Buffer.from(await truth.arrayBuffer()))).toBe(true);
      expect((await f.owner.get(item)).status()).toBe(404);
      await shot(page, `E/saved-${info.project.name}-${format.toLowerCase()}`);
      await open.click();
      await expect(page).toHaveURL(new RegExp(`/files/saved/${savedFileId}$`, "u"));
      await expect(page.getByText(name, { exact: false }).first()).toBeVisible();
      await visit();
      panel = await show(page);
      await panel.getByLabel(format, { exact: true }).check();
      await panel.getByLabel("Save to Files", { exact: true }).check();
      await panel.getByTestId("export-name").fill(name);
      await panel.getByTestId("export-confirm").click();
      await expect(panel.getByRole("alert")).toContainText("different name");
      await expect(panel.getByTestId("export-confirm")).toBeDisabled();
      await shot(page, `E/conflict-${info.project.name}-${format.toLowerCase()}`);
      await panel.getByRole("button", { name: "Cancel" }).click();
    }
    const panel = await show(page);
    let denied = 0;
    await page.route(`**${path}`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      expect((await f.owner.delete(`${members}/user/${f.peerId}`)).ok()).toBe(true);
      // Losing the channel in realtime may unmount the dialog and cancel the
      // browser fetch. Forward its exact request once and check the API result.
      const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 12000 });
      denied = response.status();
      await route.fulfill({ response });
    });
    await panel.getByTestId("export-confirm").click();
    await expect.poll(() => denied, { timeout: 15000 }).toBe(404);
    expect(await page.getByText("Open in Files").count()).toBe(0);
  } finally {
    await context.close();
    await f.close();
  }
});
test("the shared dialog is reachable in direct, personal and AI conversations only while readable", async ({
  browser,
}, info) => {
  const f = await chmuFixtures();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    const agent = await freshPersonalAgent(SAM, f.peerId);
    const personal = `${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`;
    const direct: string[] = [];
    for (const people of [[f.peerId], [f.peerId, f.revokedId]]) {
      const r = await f.owner.post("/api/v1/dms", {
        data: { participants: people.map((id) => ({ kind: "user", id })) },
      });
      expect(r.ok()).toBe(true);
      const dm = String((await r.json()).id);
      await postAs(f.owner, dm, "Preview the document.");
      direct.push(`${BASE_URL}/chat/dm/${dm}`);
    }
    for (const [path, trigger] of [
      ...direct.map((d) => [d, "conversation-notify-menu"] as const),
      [personal, "agent-chat-menu-button"] as const,
    ]) {
      await page.goto(path);
      const panel = await show(page, trigger);
      await panel.getByRole("button", { name: "Cancel" }).click();
      await expect(page.getByTestId(trigger)).toBeFocused();
    }
    await openNewAiChat(page);
    await sendAi(page, "A synthetic release note");
    await expect(lastAssistant(page)).toBeVisible();
    const ai = await show(page, "ai-chat-menu-button");
    await ai.getByRole("button", { name: "Cancel" }).click();
    await page.goto(`${BASE_URL}/chat/ai/incognito`);
    await expect(page.getByText("Export conversation", { exact: true })).toHaveCount(0);
  } finally {
    await context.close();
    await f.close();
  }
});
