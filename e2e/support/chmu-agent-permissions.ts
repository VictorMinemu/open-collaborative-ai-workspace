import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { API_URL } from "../tests/env";
import { BASE_URL } from "./actors";
import { heldTurn } from "./agent-dock";
import { seedChatAttachment } from "./agent-files";
import { setApprovalPolicy } from "./approvals";
import { FAKE_MCP_HOST, FAKE_URL, freshTeamBot } from "./bot-tools";
import { cellToken } from "./cell-token";
import { botChat, sendText } from "./chat-ergonomics";
import { agentProfiles, observed, profileName } from "./chmu-agent-world";
import { applyProfile, expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";
import { FakeCellPlugin } from "./fake-cell-plugin";
import { workspace } from "./files-activity";
import { twelvePagePdf } from "./pdf-fixtures";
import { ERP_TOKEN, ERP_URL } from "./watched";

export function permissionScenarios() {
  test("read a PDF from the personal chat file card and back out of search and the viewer", async ({
    browser,
  }, info) => {
    const f = await botChat(browser, { autoDone: true });
    const { page, nova, cell, sam } = f;
    page.setDefaultTimeout(15000);
    try {
      const file = await seedChatAttachment(sam, nova.dmId, {
        name: "Launch.pdf",
        bytes: twelvePagePdf(),
        contentType: "application/pdf",
      });
      const inbound = await heldTurn(cell, nova.id, file.messageId);
      await cell.completeHeld(inbound, "I can read the launch plan.");
      const card = page.locator(`[data-testid="file-card"][data-attachment-id="${file.attachmentId}"]`);
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          await page.setViewportSize({ width: profile.width, height: profile.height });
          await f.goto();
          await applyProfile(page, profile);
          await expectAgentFit(page, card);
          await expect(card.locator('p[title="Launch.pdf"]')).toBeVisible();
          const open = card.getByTestId("file-open");
          await open.press("Enter");
          const dialog = page.getByTestId("file-viewer-dialog");
          const viewer = dialog.getByTestId("file-viewer");
          await expect(viewer).toHaveAttribute("data-type", "pdf");
          // The PDF toolbar is a container query. Its search field can already
          // be open inside a phone dialog, and enlarged text changes the cutoff.
          await expect(viewer.getByTestId("pdf-toolbar")).toContainText("of 12");
          const search = viewer.getByTestId("pdf-search");
          if (!(await search.isVisible())) {
            const toggle = viewer.getByRole("button", { name: "Search in this PDF" });
            await expect(toggle).toBeEnabled();
            await toggle.press("Enter");
            await expectAgentFocus(search);
          }
          await expect(search).toBeVisible();
          await search.fill("total");
          await expect(viewer.getByTestId("pdf-match-count")).toHaveText("1 of 14");
          await search.press("Enter");
          await expect(viewer.getByTestId("pdf-match-count")).toHaveText("2 of 14");
          await expectAgentFit(page, dialog);
          await search.press("Escape");
          await expect(dialog).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(dialog).toHaveCount(0);
          await expectAgentFocus(open);
          await expect(open).toBeInViewport({ ratio: 1 });
          observed(info, profile, "file-card");
        });
    } finally {
      await f.finish();
    }
  });

  test("choose an allowed duration in a real review and revoke the exact permission from Agent", async ({
    browser,
  }, info) => {
    const s = await workspace(browser, "chmu-permission");
    const { page, api, admin } = s;
    const key = randomUUID().slice(-6);
    const bot = await freshTeamBot(admin, "Review desk " + key);
    const cell = new FakeCellPlugin({
      apiUrl: API_URL,
      token: cellToken(),
      autoAck: true,
      autoReply: true,
      autoDone: true,
      hostMap: { [FAKE_MCP_HOST]: new URL(FAKE_URL).host },
    });
    page.setDefaultTimeout(18000);
    await cell.start();
    try {
      const added = await admin.post("/api/v1/mcp-servers", {
        data: {
          name: "Records " + key,
          url: ERP_URL,
          transport: "streamable-http",
          headers: [{ name: "Authorization", value: "Bearer " + ERP_TOKEN }],
        },
      });
      expect(added.ok()).toBe(true);
      const server = (await added.json()) as { id: string; safeName: string };
      await expect
        .poll(
          async () => {
            const catalog = (await (await admin.get("/api/v1/mcp-servers")).json()) as {
              servers: { id: string; status: string; tools: { name: string }[] }[];
            };
            return catalog.servers.some(
              (row) =>
                row.id === server.id &&
                row.status === "ready" &&
                row.tools.some((entry) => entry.name === "add_note"),
            );
          },
          { timeout: 30000 },
        )
        .toBe(true);
      const tool = server.safeName + "__add_note";
      const grant = await admin.patch("/api/v1/agents/" + bot + "/capabilities", {
        data: { tools: [{ sourceKind: "mcp", sourceId: server.id, tool }] },
      });
      expect(grant.ok()).toBe(true);
      await setApprovalPolicy(admin, {
        scopeUnitId: null,
        toolPattern: tool,
        mode: "always",
        approverKind: "requester",
        reusableScopes: ["hour"],
      });
      const dm = await api.post("/api/v1/agents/" + bot + "/dm");
      expect(dm.ok()).toBe(true);
      const { dmId } = (await dm.json()) as { dmId: string };
      let n = 0;
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          await page.setViewportSize({ width: profile.width, height: profile.height });
          await page.goto(BASE_URL + "/chat/dm/" + dmId);
          await applyProfile(page, profile);
          const note = "Delivery by noon " + String(++n);
          await sendText(page, `Save this [[call add_note {"id":"SO-10442","text":"${note}"}]]`);
          const card = page
            .locator('[data-testid="agent-card"][data-kind="approval"]')
            .filter({ hasText: note })
            .last();
          await expect(card.getByTestId("agent-card-status")).toHaveText("Pending");
          const open = card.getByTestId("agent-card-approve");
          const dialog = page.getByTestId("agent-card-confirm");
          await open.press("Enter");
          await expect(dialog.getByRole("radio", { name: "Once" })).toBeChecked();
          await expectAgentFit(page, dialog);
          await page.keyboard.press("Escape");
          await expectAgentFocus(open);
          await open.click();
          await dialog.getByText("For 1 hour", { exact: true }).click();
          await expect(dialog.getByRole("radio", { name: "For 1 hour" })).toBeChecked();
          await dialog.getByTestId("agent-card-confirm-submit").click();
          await expect(card.getByTestId("agent-card-status")).toHaveText("Used", { timeout: 25000 });
          await page.goto(BASE_URL + "/agent/approvals");
          await applyProfile(page, profile);
          const tab = page.getByRole("tab", { name: "Permissions", exact: true });
          await tab.click();
          const permissions = page.getByTestId("my-approval-permissions");
          const revoke = permissions.getByRole("button", { name: /Revoke add_note/ });
          await expect(revoke).toHaveCount(1);
          await expectAgentFit(page, permissions);
          await revoke.focus();
          await keyboardRoundTrip(page, revoke);
          await revoke.press("Enter");
          await expect(revoke).toHaveCount(0);
          await expect(permissions).toContainText("You have no active approvals for repeat actions.");
          await expect(permissions.getByRole("heading", { name: "Remembered approvals" })).toBeFocused();
          await page.reload();
          await applyProfile(page, profile);
          await tab.click();
          await expect(permissions).toContainText("You have no active approvals for repeat actions.");
          observed(info, profile, "remembered-permissions", "permission-revoked");
        });
    } finally {
      await cell.stop();
      await s.close();
    }
  });
}
