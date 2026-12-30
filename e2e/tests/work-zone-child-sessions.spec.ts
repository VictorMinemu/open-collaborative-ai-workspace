import { expect, type Page } from "@playwright/test";
import { apiAs } from "../support/actors";
import { test } from "../support/keys-test";
import { hideOptions, showOptions } from "../support/session-controls";
import { unfoldWorkZone } from "../support/sidebar";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, shot } from "./env";

/**
 * ADR-0158 with the REAL daemon in fake-runtime mode: a Claude Code session goes on as Codex and keeps its
 * conversation; its agent starts a child on the other agent, whose answer comes back by itself, and a person opens the
 * child from its parent and returns.
 */

test.use({ trace: "off", screenshot: "off", video: "off" });

async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(ADMIN.email);
  await page.getByLabel("Password", { exact: true }).fill(ADMIN.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expect(page).toHaveURL(/\/agent/);
}

test("a session changes agent, and starts a child session on the other one", async ({ page }, info) => {
  test.setTimeout(240_000);
  const mobile = info.project.name.includes("mobile");
  const tag = mobile ? "390" : "1440";
  const api = await apiAs(ADMIN);
  let device: FakeDeviceHandle | null = null;
  try {
    device = await startFakeDevice(api, { name: `E2E Children ${tag}`, projectName: `children-${tag}` });
    const created = await api.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: `Release ${tag}`,
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const { id } = (await created.json()) as { id: string };
    const ask = async (body: string) => {
      const sent = await api.post(`/api/v1/work-sessions/${id}/prompts`, {
        data: { operationId: crypto.randomUUID(), body },
      });
      expect(sent.ok(), await sent.text()).toBe(true);
    };

    await signIn(page);
    // The sidebar starts closed (ADR-0159); the child's row shows in its open repository.
    await unfoldWorkZone(page);
    await page.goto(`/work-zone/${id}`);
    const view = page.getByTestId("session-view");
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    await ask("Plan the release of the parser");
    await expect(page.getByTestId("assistant-message").first()).toBeVisible({ timeout: 30_000 });
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 30_000 });

    // ---- the other agent's models are one pick away
    await showOptions(page);
    await page.getByTestId("model-chip").click();
    const picker = page.getByTestId("model-picker");
    await picker.getByTestId("model-rail-codex").click();
    await expect(picker.getByTestId("model-provider-note")).toContainText("Codex continues this session");
    await shot(page, `switch-picker-${tag}`);
    await picker.getByTestId("model-option").first().click();
    await hideOptions(page);
    await expect(page.getByTestId("runtime-switch-line")).toBeVisible({ timeout: 30_000 });
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    await ask("Go on with the plan");
    await expect(page.getByTestId("assistant-message")).toHaveCount(2, { timeout: 30_000 });
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    await page.getByTestId("runtime-switch-line").scrollIntoViewIfNeeded();
    await shot(page, `switch-timeline-${tag}`);

    // ---- the agent starts a child on the other agent, and its answer comes back
    await ask(
      `session start_child {"task":"Review the parser and say what is missing","title":"Review the parser","agent":"claude-code"}`,
    );
    const child = page.getByTestId("child-session");
    await expect(child).toContainText("Review the parser", { timeout: 30_000 });
    const answer = page.getByTestId("sourced-prompt");
    await expect(answer).toContainText("“Review the parser” finished.", { timeout: 60_000 });
    await expect(page.getByTestId("prompt-source")).toContainText("Review the parser");
    await expect(view).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
    await answer.scrollIntoViewIfNeeded();
    await shot(page, `child-answer-${tag}`);
    await page.emulateMedia({ colorScheme: "dark" });
    await shot(page, `child-answer-${tag}-dark`);
    await page.emulateMedia({ colorScheme: "light" });
    if (!mobile)
      await expect(
        page.locator('[data-testid="session-row"][data-nested]').filter({ hasText: "Review the parser" }),
      ).toBeVisible();
    // The child's work went back to its parent, so it asks nothing of the person.
    if (!mobile) await expect(page.getByText("Your turn", { exact: true })).toHaveCount(0);
    // Nothing pushes the page sideways.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
    ).toBeLessThanOrEqual(0);

    await child.click();
    const parent = page.getByTestId("parent-session");
    await expect(parent).toContainText(`Release ${tag}`, { timeout: 30_000 });
    await expect(page.getByTestId("sourced-prompt")).toContainText(
      "Review the parser and say what is missing",
    );
    await shot(page, `child-session-${tag}`);
    await parent.click();
    await expect(page).toHaveURL(new RegExp(id));

    // ---- settling the parent leaves its child in the list, once, as a row of its own
    if (!mobile) {
      const childRow = page.locator('[data-testid="session-row"]').filter({ hasText: "Review the parser" });
      const settled = await api.post(`/api/v1/work-sessions/${id}/settle`, { data: {} });
      expect(settled.ok(), await settled.text()).toBe(true);
      await expect(
        page.locator('[data-testid="session-row"]').filter({ hasText: `Release ${tag}` }),
      ).toHaveCount(0, { timeout: 15_000 });
      await expect(childRow).toHaveCount(1);
      await expect(childRow).not.toHaveAttribute("data-nested", "true");
      await shot(page, `child-parent-settled-${tag}`);
    }
  } finally {
    await device?.stop();
    await api.dispose();
  }
});
