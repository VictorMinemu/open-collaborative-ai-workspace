import { expect, type Page } from "@playwright/test";

/** The fixed navigation for an owner with a selected personal agent, in reading order. */
export async function expectAgentShortcuts(page: Page, agentId: string) {
  const shortcuts = page.getByTestId("agent-fixed-entries");
  const selected = `/agent/${agentId}`;
  const expected = [
    ["approvals", /^Approvals/, "/agent/approvals"],
    ["notices", /^Notices/, "/agent/notices"],
    ["meetings", /^Meetings$/, "/agent/meetings"],
    ["usage", /^Your usage$/, "/agent/usage"],
    ["scheduled", /^Scheduled$/, `${selected}/scheduled`],
    ["files", /^Files$/, `${selected}/files`],
    ["follow-ups", /^Follow-ups$/, `${selected}/follow-ups`],
    ["missions", /^Missions$/, `${selected}/missions`],
    ["public-replies", /^Public replies$/, "/agent/public-replies"],
  ] as const;
  await expect(shortcuts).toHaveCount(1);
  await expect(shortcuts.locator('[data-testid^="agent-entry-"]')).toHaveCount(expected.length, {
    timeout: 15_000,
  });
  const links = shortcuts.getByRole("link");
  await expect(links).toHaveText(expected.map(([, label]) => label));
  for (const [index, [id, label, url]] of expected.entries()) {
    const link = links.nth(index);
    await expect(link).toHaveAttribute("data-testid", `agent-entry-${id}`);
    await expect(link).toHaveAccessibleName(label);
    await expect(link).toHaveAttribute("href", url);
  }
  return shortcuts;
}
