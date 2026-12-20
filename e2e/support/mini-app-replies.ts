import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import type { MiniAppScope } from "../../packages/contracts/src/mini-app-api";
import { AgentChannelAsk, AgentChannelAskResponse } from "../../packages/contracts/src/questions";
import { BASE_URL } from "./actors";
import type { AppWorkspace } from "./mini-apps";

type Cell = Awaited<ReturnType<AppWorkspace["agent"]>>;
export function agentChat(cell: Cell) {
  return BASE_URL + "/agent/" + cell.bot.id + "/c/" + cell.bot.dmId;
}
export async function askShift(agent: Cell) {
  const { turn, done } = await agent.ask("Ask which shift to book for my inspection.");
  const body = AgentChannelAsk.parse({
    eventId: turn.eventId,
    agentId: agent.bot.id,
    question: "Which inspection shift?",
    options: ["Early shift", "Late shift"],
  });
  const asked = AgentChannelAskResponse.parse((await agent.cell.request("POST", "/questions", body)).body);
  if (!asked.ok) throw new Error("Question refused.");
  await done();
  return asked;
}
export async function linkApp(page: Page, agent: Cell, scope: MiniAppScope) {
  await page.goto(agentChat(agent));
  await expect(page.getByTestId("composer")).toBeVisible();
  const { tools, done } = await agent.ask("Link this reviewed app for my next visit.");
  const result = await tools.draft({ kind: "reference", scope });
  if (!result.ok || result.kind !== "reference" || result.releaseId !== scope.releaseId)
    throw new Error("Expected a released reference.");
  await done();
  const card = page.locator(
    '[data-message-id="' + result.messageId + '"] [data-testid="agent-card"][data-kind="mini_app"]',
  );
  await expect(card.getByRole("button", { name: "Open app", exact: true })).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
  return card;
}
export async function showChart(page: Page, agent: Cell) {
  const chart = await readFile(join(import.meta.dirname, "fixtures/chart.html"));
  const { attachmentId } = await agent.attachChart(chart);
  await page.goto(agentChat(agent));
  const file = page.locator('[data-testid="file-card"][data-attachment-id="' + attachmentId + '"]');
  await file.getByTestId("file-open").click();
  const dialog = page.getByTestId("file-viewer-dialog");
  await expect(dialog.getByTestId("file-viewer")).toHaveAttribute("data-type", "html");
  const holder = dialog.getByTestId("html-preview");
  await expect(holder).toHaveAttribute("sandbox", "allow-scripts");
  await expect(holder.contentFrame().locator("#status")).toHaveText("Chart ready", { timeout: 20_000 });
  await expect(holder.contentFrame().locator("canvas#chart")).toBeVisible();
  return holder;
}
