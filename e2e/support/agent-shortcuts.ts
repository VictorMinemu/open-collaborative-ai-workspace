import { expect, type Page } from "@playwright/test";

/** The fixed navigation for an owner with a selected personal agent, in reading order. */
export async function expectAgentShortcuts(page: Page, agentId: string) {
  const shortcuts = page.getByTestId("agent-fixed-entries");
  const selected = `/agent/${agentId}`;
  const expected = [
    ["approvals", /^Approvals/, "/agent/approvals"],
    ["files", /^Docs$/, `${selected}/files`],
    ["scheduled", /^Jobs$/, `${selected}/scheduled`],
    ["meetings", /^Meetings$/, "/agent/meetings"],
    ["usage", /^Your usage$/, "/agent/usage"],
    ["follow-ups", /^Follow-ups$/, `${selected}/follow-ups`],
    ["missions", /^Missions$/, `${selected}/missions`],
    ["public-replies", /^Public replies$/, "/agent/public-replies"],
  ] as const;
  await expect(shortcuts).toHaveCount(1);
  await expect(shortcuts.locator('[data-testid^="agent-entry-"]')).toHaveCount(expected.length, {
    timeout: 15_000,
  });
  await expect(shortcuts.getByTestId("agent-entry-notices")).toHaveCount(0);
  const toggle = shortcuts.getByTestId("agent-more-tools");
  await expect(shortcuts.getByRole("link")).toHaveCount(2);
  await toggle.press("Enter");
  const links = shortcuts.getByRole("link");
  await expect(links).toHaveText(expected.map(([, label]) => label));
  for (const [index, [id, label, url]] of expected.entries()) {
    const link = links.nth(index);
    await expect(link).toHaveAttribute("data-testid", `agent-entry-${id}`);
    await expect(link).toHaveAccessibleName(label);
    await expect(link).toHaveAttribute("href", url);
  }
  await toggle.press("Enter");
  await expect(links).toHaveCount(2);
  return shortcuts;
}
