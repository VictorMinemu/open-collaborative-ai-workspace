import { type APIRequestContext, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { openAs, SAM } from "../support/actors";
import { seedChatAttachment } from "../support/agent-files";
import { type AgentRef, freshNamedAgent, samApi, startCell } from "../support/agent-section";
import { cellToken, openPersonalAgentChat } from "../support/bot-tools";
import type { FakeCellPlugin } from "../support/fake-cell-plugin";
import { twelvePagePdf } from "../support/pdf-fixtures";
import { API_URL } from "./env";

/**
 * The shared file viewer over a chat (07.25 D-17, D-18, D-21, D-42; AGS3-05, AGS3-07; UI-SPEC § 3.3.5, § 7, § 10.1).
 * On the real stack: Sam's personal agent Nova has a 12-page PDF in its DM; the file card's body opens the viewer
 * dialog (`file-open`, never the Download link), the PDF search finds the 14 matches of "total" one after the other,
 * Escape closes the search, then the dialog, and focus is back on the card. On a phone the dialog is the whole screen
 * and the compact toolbar's Search button opens the same search. Plan 36 adds the other types to this file.
 */

test.describe.configure({ mode: "serial" });

const PDF_NAME = "q3-report.pdf";

let sam: APIRequestContext;
let nova: AgentRef;
let cell: FakeCellPlugin | null = null;
const open: BrowserContext[] = [];

test.beforeAll(async () => {
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const s = await samApi();
  sam = s.sam;
  // The cell acks Nova and answers Sam's file message, so the DM is a normal, ready chat.
  cell = await startCell();
  nova = await freshNamedAgent(sam, s.samId, "Nova", "rose");
});

test.afterAll(async () => {
  for (const c of open.splice(0)) await c.close();
  await cell?.stop();
  await sam?.dispose();
});

async function signIn(browser: Parameters<typeof openAs>[0], project: string): Promise<Page> {
  const s = await openAs(browser, SAM, project);
  open.push(s.context);
  return s.page;
}

test("a PDF attachment in Sam's DM opens in the viewer dialog; searching total shows 1 of 14, next shows 2 of 14", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const mobile = info.project.name === "mobile";
  const { attachmentId } = await seedChatAttachment(sam, nova.dmId, {
    name: PDF_NAME,
    bytes: twelvePagePdf(),
    contentType: "application/pdf",
  });

  const page = await signIn(browser, info.project.name);
  await openPersonalAgentChat(page, nova.id, nova.dmId);

  // ---- The card: Open (its body), then the menu, then the unchanged Download link
  const card = page.locator(`[data-testid="file-card"][data-attachment-id="${attachmentId}"]`);
  await expect(card).toBeVisible({ timeout: 15_000 });
  const openButton = card.getByTestId("file-open");
  await expect(openButton).toHaveAccessibleName(`Open ${PDF_NAME}`);
  const menuButton = card.getByTestId("file-card-menu");
  await expect(menuButton).toHaveAccessibleName(`Actions for ${PDF_NAME}`);
  const download = card.getByTestId("file-download");
  await expect(download).toHaveAttribute("href", `${API_URL}/api/v1/attachments/${attachmentId}/download`);
  const order = await card.evaluate((el) =>
    [...el.querySelectorAll("[data-testid]")]
      .map((n) => n.getAttribute("data-testid"))
      .filter((id) => id === "file-open" || id === "file-card-menu" || id === "file-download"),
  );
  expect(order).toEqual(["file-open", "file-card-menu", "file-download"]);

  // ---- The body opens the shared viewer in the dialog
  await openButton.click();
  const dialog = page.getByTestId("file-viewer-dialog");
  await expect(dialog).toBeVisible();
  const viewer = dialog.getByTestId("file-viewer");
  await expect(viewer).toHaveAttribute("data-type", "pdf");
  await expect(viewer.getByTestId("file-viewer-name")).toHaveText(PDF_NAME);
  if (mobile) {
    // Full screen below 768: the dialog's box is the viewport.
    await expect
      .poll(async () => {
        const box = await dialog.boundingBox();
        return box
          ? [Math.round(box.x), Math.round(box.y), Math.round(box.width), Math.round(box.height)]
          : null;
      })
      .toEqual([0, 0, 390, 844]);
  }

  // ---- Search: 14 matches of "total", the first one current, Enter moves to the next
  if (mobile) await viewer.getByRole("button", { name: "Search in this PDF" }).click();
  const search = viewer.getByTestId("pdf-search");
  await expect(search).toBeEnabled({ timeout: 20_000 });
  await search.fill("total");
  const count = viewer.getByTestId("pdf-match-count");
  await expect(count).toHaveText("1 of 14", { timeout: 20_000 });
  await search.press("Enter");
  await expect(count).toHaveText("2 of 14");

  // ---- Escape closes the search first, then the dialog; focus is back on the card's Open button
  await search.press("Escape");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(openButton).toBeFocused();
  // Download still goes through its own link, unchanged.
  await expect(download).toHaveAttribute("href", `${API_URL}/api/v1/attachments/${attachmentId}/download`);
});
