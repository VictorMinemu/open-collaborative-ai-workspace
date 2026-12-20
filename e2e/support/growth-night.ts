import { expect, type Page } from "@playwright/test";
import { BASE_URL } from "./actors";
import { messageRow, openMessageActions } from "./chat";
import { type GrowthSession, growthTeam, localGrowthFake, received, sendTyped } from "./memory-growth";

export const traceLabels = {
  lead: "Lead each update with one sentence.",
  edit: "Put the due date on the last line.",
  paste: "This pasted example is for reference only.",
  agent: "Here is the agent's proposed outline.",
  team: "Write the team summary in a single paragraph.",
  old: "Use the earlier deadline.",
  personal: "Carry over my private note.",
} as const;

export const reviewRootSelector = '[data-testid="growth-review-options"]';
export const scopeLink = (scope: string) => `${BASE_URL}/memory/${scope}/MEMORY.md`;
export async function personalScope(s: GrowthSession) {
  const res = await received(
    s.owner.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: s.nova.id } }),
    "Open the personal notebook",
  );
  return ((await res.json()) as { id: string }).id;
}
export async function setupTeamChat(s: GrowthSession, team?: { unitName: string; channelName: string }) {
  const { scopeId, unitId } = await growthTeam(s, team?.unitName);
  const channel = await received(
    s.admin.post("/api/v1/channels", {
      data: { name: team?.channelName ?? "project-handoff", visibility: "private", unitId },
    }),
    "Create a private team channel",
  );
  const { id } = (await channel.json()) as { id: string };
  for (const userId of [s.ids.owner, s.ids.reviewer]) {
    await received(
      s.admin.post(`/api/v1/channels/${id}/members`, { data: { kind: "user", id: userId } }),
      "Add the project member",
    );
  }
  return { scopeId, unitId, channelId: id };
}

type ModelReceipt = { purpose: string; signals: string[]; held: boolean };
export async function growthTrace() {
  const response = await fetch(`${localGrowthFake()}/__fake/growth`);
  expect(response.ok).toBe(true);
  return (await response.json()) as ModelReceipt[];
}
export async function releaseGrowth() {
  expect((await fetch(`${localGrowthFake()}/__fake/growth/release`, { method: "POST" })).status).toBe(204);
}
export async function consentFixture(s: GrowthSession) {
  // The metered entry is for disclosure only. Every actual scheduling tick uses
  // the separate no-charge mock and refuses a key-backed model.
  await received(
    s.admin.post("/api/v1/model-providers", {
      data: {
        provider: "anthropic",
        apiKey: "local-fixture-never-forward-this-value",
        baseUrl: localGrowthFake(),
        allowedModels: ["claude-sonnet-5-5"],
        enabled: true,
      },
    }),
    "Configure a loopback-only provider",
  );
}

export async function reviewOptions(page: Page) {
  // Resizing remounts the sheet as a disclosure. Read its current state after the
  // new layout is mounted so a click cannot inadvertently close an open review.
  const width = page.viewportSize()?.width;
  if (width)
    await expect(page.getByTestId("memory-shell")).toHaveAttribute(
      "data-layout",
      width < 1024 ? "stacked" : width < 1280 ? "split" : "wide",
      { timeout: 30000 },
    );
  const controls = page.locator(reviewRootSelector);
  const launch = page.getByRole("button", { name: "Memory review", exact: true, includeHidden: true });
  if (!(await controls.isVisible()) && (await launch.getAttribute("aria-expanded")) !== "true")
    await launch.click();
  await expect(controls).toBeVisible({ timeout: 30000 });
  await expect(controls.getByRole("heading", { name: "Review history", level: 3 })).toBeVisible();
  return controls;
}
export async function pendingConsent(page: Page, teamScope: string, payer: string) {
  const panel = await reviewOptions(page);
  for (const name of ["Review personal memory", "Suggest a writing style", "Propose changes for a team"]) {
    const toggle = panel.getByRole("switch", { name, exact: true });
    if (!(await toggle.isChecked())) await toggle.click();
  }
  await panel.getByRole("combobox", { name: /^Team/ }).selectOption(teamScope);
  await panel
    .getByRole("combobox", { name: /^Model/ })
    .selectOption({ label: "anthropic · claude-sonnet-5-5 · Organization key" });
  await expect(panel.getByText(payer, { exact: true })).toBeVisible();
  await expect(panel.getByText("3 calls", { exact: true })).toBeVisible();
  const consent = panel.getByRole("checkbox", { name: "Allow metered calls" });
  await expect(consent).not.toBeChecked();
  await expect(panel.getByRole("button", { name: "Save settings" })).toBeDisabled();
  return panel;
}
export async function reviewHistory(page: Page) {
  const panel = await reviewOptions(page);
  const history = panel.getByRole("button", { name: "Review history", exact: true });
  if ((await history.getAttribute("aria-expanded")) !== "true") await history.click();
  const latest = panel.getByRole("button", { name: /Nightly review/ }).first();
  if ((await latest.getAttribute("aria-expanded")) !== "true") await latest.click();
  await expect(panel.getByRole("link", { name: /Weekly log/ })).toBeVisible({ timeout: 30000 });
  return panel;
}

export async function typedEdit(page: Page, id: string, replacement: string) {
  const actions = await openMessageActions(page, id, "desktop");
  await actions.getByTestId("edit-message").click();
  const row = messageRow(page, id);
  const editor = row.getByTestId("edit-input");
  await expect(editor).toBeFocused();
  await editor.press("ControlOrMeta+a");
  await editor.pressSequentially(replacement);
  await row.getByTestId("edit-save").click();
  await expect(row.getByTestId("edited-marker")).toBeVisible();
  await expect(row).toContainText(replacement);
}
export async function askOwnerAgent(s: GrowthSession, page: Page, text: string) {
  const before = s.cell.doneReports.length;
  const message = await sendTyped(page, s.nova.dmId, text);
  await expect
    .poll(() => s.cell.doneReports.slice(before).filter((x) => x.agentId === s.nova.id), { timeout: 45000 })
    .toHaveLength(1);
  const report = s.cell.doneReports[before]!;
  expect(report.outcome).toBe("replied");
  expect(report.status).toBeLessThan(300);
  return message;
}
export async function pasteInChat(page: Page, conversationId: string, text: string) {
  const editor = page.getByTestId("composer");
  await editor.click();
  await page
    .context()
    .grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE_URL).origin });
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await editor.press("ControlOrMeta+v");
  const sent = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === `/api/v1/conversations/${conversationId}/messages` &&
      r.request().method() === "POST",
  );
  await editor.press("Enter");
  const res = await sent;
  expect(res.ok()).toBe(true);
  await expect(messageRow(page, ((await res.json()) as { id: string }).id)).toContainText(text);
}
