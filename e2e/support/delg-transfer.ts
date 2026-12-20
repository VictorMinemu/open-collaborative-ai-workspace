import { expect, type Page } from "@playwright/test";
import { TransferResult } from "../../packages/contracts/src/transfers";
import { BASE_URL } from "./actors";
import { openAgentChatMenu } from "./bot-tools";
import { recordState } from "./delg-evidence";

export async function openDraft(page: Page, mode: "invite" | "handoff", recipient: string) {
  const menu = await openAgentChatMenu(page);
  await menu
    .getByText(mode === "invite" ? "Invite a colleague" : "Hand off to a team bot", { exact: true })
    .click();
  const dialog = page.getByTestId("transfer-dialog");
  await expect(dialog.getByRole("textbox", { name: "Message to share" })).toHaveValue("");
  await expect(dialog.getByRole("combobox")).toHaveValue("");
  await dialog.getByRole("combobox").selectOption(recipient);
  return dialog;
}
export async function reviewDraft(
  page: Page,
  mode: "invite" | "handoff",
  text: string,
  links?: { shown?: string; omitted: string[] },
) {
  const dialog = page.getByTestId("transfer-dialog");
  await dialog.getByRole("textbox", { name: "Message to share" }).fill(text);
  await dialog
    .getByRole("button", { name: mode === "invite" ? "Review invitation" : "Review hand-off" })
    .click();
  await expect(dialog.getByTestId("transfer-text")).toHaveText(text);
  const root = '[data-testid="transfer-dialog"]';
  await recordState(page, "transfer", mode, root, async () => {
    await expect(dialog.getByTestId("transfer-text")).toHaveText(text);
    if (links?.shown) await expect(dialog.getByText(links.shown, { exact: true })).toBeVisible();
    for (const label of links?.omitted ?? []) await expect(dialog).not.toContainText(label);
  });
}
export async function confirmDraft(page: Page, invite: boolean) {
  const path = "/api/v1/transfers/confirm";
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === path && r.request().method() === "POST",
  );
  const dialog = page.getByTestId("transfer-dialog");
  await dialog.getByRole("button", { name: invite ? "Create chat and invite" : "Send to team bot" }).click();
  const res = await response;
  expect(res.status()).toBe(200);
  const result = TransferResult.parse(await res.json());
  const replay = await page.request.post(res.url(), {
    data: res.request().postDataJSON(),
    headers: { origin: BASE_URL },
  });
  expect(replay.status()).toBe(200);
  expect(TransferResult.parse(await replay.json())).toEqual(result);
  await expect(
    dialog.getByRole("link", { name: invite ? "Open new chat" : "View team thread" }),
  ).toBeVisible();
  return result;
}
