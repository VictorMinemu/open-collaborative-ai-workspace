import { expect, type Locator, type Page, test } from "@playwright/test";
import { MemoryFile } from "../../packages/contracts/src/memory";
import { BASE_URL, openAs } from "../support/actors";
import { filesUrl } from "../support/agent-files";
import { growthScreen } from "../support/growth-screens";
import { putMemoryFile } from "../support/memory";
import { growthSession, received } from "../support/memory-growth";
import { revealSearchAnchor } from "../support/search";

// Keep a missing control from occupying the shared browser slot for the entire journey.
test.use({ actionTimeout: 30000 });

// The opening and handoff sections stay readable in both previews. Pad only
// the last partial log line, so the accent crosses the exact UTF-8 threshold.
const opening = `# Cafe opening notes

We open the garden room on Friday. Keep this handoff short enough to read before the first shift.

## What we agreed

- Open the side door at eight for the bakery delivery.
- Keep the front table free for guests with mobility aids.
- Trial a smaller breakfast menu for the first week.

## First shift

Morgan will meet the delivery driver. Jordan will set up the counter and check the orders before we open.

### Follow up this week

1. Confirm the shade cloth fits the courtyard.
2. Ask the opening team which labels were hard to read.
3. Count cups and filters at closing time.

`;
const checks = [
  ["Bakery delivery", "Count the trays with the driver. Note any substitutions on the paper order."],
  ["Menu cards", "Place a large-print copy beside the till and collect spare copies after lunch."],
  ["Garden seating", "Leave a clear route between the door and the planters. Check the ramp before service."],
  ["Closing routine", "Return the key to the office, record outstanding orders and brief the next shift."],
  [
    "Stock review",
    "Bring the morning team a count of filters and cups. Move spare cartons away from the entrance.",
  ],
  ["Feedback", "Summarize the two most common requests. Agree on one small change for the next service."],
] as const;
function sized(prefix: string, bytes: number) {
  let text = prefix;
  for (let shift = 1; Buffer.byteLength(text) < bytes; shift++) {
    const [title, body] = checks[(shift - 1) % checks.length]!;
    const entry = `### Shift ${shift} / ${title}\n\n${body}\n\n`;
    if (Buffer.byteLength(text + entry) > bytes) break;
    text += entry;
  }
  const remaining = bytes - Buffer.byteLength(text);
  const note =
    "Write down changes for the next shift and give the closing checklist to the morning team. Record any extra work in the handoff log.";
  const partial = remaining >= note.length ? note : note.slice(0, remaining).replace(/\s+\S*$/u, "");
  return text + partial.padEnd(remaining, " ");
}
async function replace(page: Page, editor: Locator, content: string) {
  await editor.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(content);
}

test("main memory counts Unicode, previews both parts and preserves every byte across save, conflict and restore", async ({
  browser,
}) => {
  test.setTimeout(420000);
  const s = await growthSession("meter");
  try {
    const { owner, nova } = s;
    const { id: scope } = (await (
      await received(
        owner.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: nova.id } }),
        "Open personal memory",
      )
    ).json()) as { id: string };
    const initial = sized(opening, 7167);
    const near = initial.replace("Cafe", "Café");
    const full = sized(`${near}\n\n## Handoff for the weekend\n\n`, 8192);
    const draft =
      full +
      "\n\n## Notes for Saturday\n\nBring the extra signs to the café by noon. Keep a spare copy of the menu. ☕\n";
    const href = `${BASE_URL}/memory/${scope}/MEMORY.md`;
    await putMemoryFile(owner, scope, "MEMORY.md", initial);
    const read = async (path = "MEMORY.md") =>
      MemoryFile.parse(
        await (
          await received(
            owner.get(`/api/v1/memory/scopes/${scope}/file?path=${encodeURIComponent(path)}`),
            "Read saved bytes",
          )
        ).json(),
      );
    const start = await read();
    const { page, context } = await openAs(browser, s.accounts.owner, "desktop");
    try {
      await page.goto(href);
      const root = '[data-testid="memory-file"]';
      const main = page.getByTestId("memory-file");
      const meter = main.getByLabel("Main memory usage");
      const edit = main.getByRole("tab", { name: "Edit", exact: true });
      const editor = main.getByRole("textbox", { name: "Markdown source of MEMORY.md" });
      const save = main.getByRole("button", { name: "Save", exact: true });
      await expect(meter).toContainText("7,167 of 8,192 bytes · 1,025 left");
      await expect(page.getByTestId("memory-file-version")).toContainText(String(start.version));
      await growthScreen(page, "capacity", { root, anchor: meter });
      await edit.click();
      await editor.focus();
      for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
      await page.keyboard.press("Delete");
      await expect(meter).toContainText("7,166 of 8,192 bytes · 1,026 left");
      await page.keyboard.insertText("é");
      await expect(meter).toContainText("7,168 of 8,192 bytes · 1,024 left");
      const warning = main.getByText("Main memory is nearly full.");
      await expect(warning).toHaveAttribute("aria-live", "polite");
      await growthScreen(page, "near-full", { root, anchor: warning });
      await replace(page, editor, full);
      await expect(meter).toContainText("8,192 of 8,192 bytes · 0 left");
      await expect(main.getByText("Main memory is full.")).toBeVisible();
      await expect(save).toBeEnabled();
      await replace(page, editor, draft);
      const move = main.getByRole("button", { name: "Preview move" });
      await expect(main.getByText(/The rest will move to Topics when you save/)).toBeVisible();
      await move.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Preview move" });
      await expect(dialog).toBeVisible();
      const parts = await dialog.locator("pre").allTextContents();
      expect(parts).toHaveLength(2);
      expect(parts.join("")).toBe(draft);
      const retained = dialog.getByRole("region", { name: "Main memory preview" });
      await retained.focus();
      await page.keyboard.press("PageDown");
      // Let native smooth scrolling settle before moving focus to the next region.
      await expect
        .poll(() =>
          retained.evaluate(async (el) => {
            const before = el.scrollTop;
            await new Promise<void>((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
            );
            return before > 0 && el.scrollTop === before;
          }),
        )
        .toBe(true);
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("region", { name: "Topic preview" })).toBeFocused();
      await retained.focus();
      await page.keyboard.press("PageUp");
      await expect.poll(() => retained.evaluate((el) => el.scrollTop)).toBe(0);
      expect(Buffer.byteLength(parts[0]!)).toBeLessThanOrEqual(8192);
      expect((await read()).version).toBe(start.version);
      await growthScreen(page, "split-preview", {
        root: '[role="dialog"]',
        anchor: dialog.getByRole("heading", { name: "Main memory" }),
        ready: async () => {
          await expect(dialog).toBeVisible();
        },
      });
      await expect(page.getByTestId("memory-shell")).toHaveAttribute("data-layout", "wide");
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(move).toBeFocused();
      await save.click();
      await expect(main).toHaveAttribute("data-mode", "view");
      await page.reload();
      const saved = await read();
      expect(saved.version).toBe(start.version + 1);
      expect(saved.content).toBe(parts[0]);
      const topic = saved.references?.find((link) => link.kind === "continuation");
      if (!topic) throw Error("The server did not return a readable topic.");
      const continuation = await read(topic.path);
      expect(saved.content + continuation.content).toBe(draft);
      const link = main.getByRole("link", { name: /Open topic/ }).filter({ hasText: topic.path });
      await expect(link).toBeVisible();
      const folderLink = main.getByRole("link", { name: "Open folder index", exact: true }).last();
      await growthScreen(page, "saved-topic", {
        root,
        anchor: folderLink,
        ready: async () => {
          // Resolve both links again after the wide pane becomes a phone view.
          await revealSearchAnchor(link);
          await revealSearchAnchor(folderLink);
          await expect(link).toBeInViewport({ ratio: 1 });
          await expect(folderLink).toBeInViewport({ ratio: 1 });
        },
      });
      await link.focus();
      await page.keyboard.press("Enter");
      await expect(page.locator("#memory-file-title")).toBeFocused();
      await expect(main).toContainText("Bring the extra signs to the café by noon.");
      await page.goBack();
      await expect(link).toBeVisible();
      await edit.click();
      await replace(page, editor, "# Saturday\n\nKeep the original notes.");
      await putMemoryFile(owner, scope, "MEMORY.md", "# New shift\n\nSeparate session.");
      await save.click();
      await expect(page.getByRole("heading", { name: "Choose what to keep" })).toBeFocused();
      await expect(page.getByTestId("memory-conflict")).toContainText("Keep the original notes.");
      await page.getByRole("button", { name: "Keep mine" }).click();
      await expect(main).toHaveAttribute("data-mode", "view");
      expect((await read()).content).toContain("Keep the original notes.");
      await page.goto(`${href}?tab=history&v=${start.version}`);
      const restore = `Restore version ${start.version}`;
      await page.getByRole("button", { name: restore, exact: true }).click();
      await page
        .getByRole("dialog", { name: `${restore}?` })
        .getByRole("button", { name: restore })
        .click();
      await expect(page.getByTestId("memory-file-version")).toHaveText(`Version ${start.version + 4}`);
      expect((await read()).content).toBe(initial);
      expect((await read(topic.path)).content).toBe(parts[1]);
    } finally {
      await context.close();
    }
    const phone = await openAs(browser, s.accounts.owner, "mobile");
    try {
      await phone.page.goto(BASE_URL + filesUrl(nova.id, "memory", `${scope}/MEMORY.md`));
      const viewer = phone.page.getByTestId("file-viewer");
      await viewer.getByTestId("file-mode-edit").tap();
      const editor = viewer.getByRole("textbox", { name: "Markdown source of MEMORY.md" });
      await expect(editor).toBeVisible();
      await editor.tap();
      await replace(phone.page, editor, draft);
      const preview = viewer.getByRole("button", { name: "Preview move" });
      await preview.tap();
      const modal = phone.page.getByRole("dialog", { name: "Preview move" });
      await expect(modal.getByLabel("Topic preview")).toContainText("Bring the extra signs");
      await modal.getByRole("button", { name: "Back to editing" }).tap();
      await expect(modal).toBeHidden();
      await viewer.getByRole("button", { name: "Cancel", exact: true }).tap();
      const stay = phone.page.getByRole("button", { name: "Keep editing", exact: true });
      await expect(stay).toBeVisible();
      await stay.tap();
      await expect(preview).toBeVisible();
      expect((await read()).content).toBe(initial);
      await replace(phone.page, editor, near);
      await expect(viewer.getByLabel("Main memory usage")).toContainText("7,168 of 8,192 bytes");
      await viewer.getByRole("button", { name: "Save", exact: true }).tap();
      await expect.poll(async () => (await read()).content).toBe(near);
      await phone.page.reload();
      await expect(viewer).toContainText("Café opening notes");
    } finally {
      await phone.context.close();
    }
  } finally {
    await s.close();
  }
});
