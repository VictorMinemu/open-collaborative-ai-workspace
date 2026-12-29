import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { folderServer } from "../../apps/desktop/e2e/support/folder-service";
import { apiAs, BASE_URL, ensureMember } from "../support/actors";
import { captureFolder } from "../support/folder-capture";
import { ADMIN } from "./env";

// Never record network credentials or retain an unchecked failure screenshot.
test.use({ trace: "off", screenshot: "off" });
const sourceRegion = 'section[aria-label="Local folders on Synthetic workstation"]';
const serverStatus = sourceRegion + ' [data-testid="folder-session-status"]';
const settling = { timeout: 60000, intervals: [200, 500, 1000] };

test("an unpaired browser has no native folder access", async ({ page }) => {
  const admin = await apiAs(ADMIN);
  const user = {
    name: "Unpaired browser",
    email: randomUUID() + "@example.test",
    password: "Test-" + randomUUID(),
  };
  try {
    await ensureMember(admin, user, "developer");
  } finally {
    await admin.dispose();
  }
  const human = await apiAs(user);
  try {
    await page.context().addCookies((await human.storageState()).cookies);
    await page.goto("/settings/devices");
    await expect(page.getByTestId("app-shell")).toBeVisible();
    expect(await page.evaluate(() => "ocwDesktop" in window)).toBe(false);
    await expect(page.getByRole("button", { name: /Add folder|Review changes|Apply selected/ })).toHaveCount(
      0,
    );
    const list = await human.get("/api/v1/local-folders");
    expect(list.ok()).toBe(true);
    expect(await list.json()).toEqual({ folders: [] });
    expect((await human.get("/api/v1/local-folders/desktop/" + randomUUID())).status()).toBe(404);
    expect(
      (
        await human.post("/api/v1/runtime/local-folders/consent", {
          data: {
            folderId: randomUUID(),
            nonce: randomUUID(),
            alias: "Synthetic proposal",
            revision: 1,
            grants: [],
          },
        })
      ).status(),
    ).toBe(401);
  } finally {
    await human.dispose();
  }
});

test("owner and peer follow the real server handoff without a native bridge", async ({ page, browser }) => {
  // The shared browser-only CI stack has no paired desktop or private Linux guest.
  // Naming this spec or selecting the isolated project makes the proof mandatory.
  test.skip(
    !process.env.COMPOSE_PROJECT_NAME?.startsWith("ocw-folders-") &&
      !process.env.OCW_E2E_SCREENSHOT_SPECS?.split(",").includes("local-folders"),
    "Full native handoff needs the dedicated folder fixture. Run local-folders.spec.ts explicitly.",
  );
  test.setTimeout(330000);
  const width = page.viewportSize()!.width;
  expect([390, 1440]).toContain(width);
  const f = await folderServer("archive", test.info(), { grant: true });
  const { owner, peer } = f.users;
  try {
    await page.context().addCookies((await owner.api.storageState()).cookies);
    const peerContext = await browser.newContext({
      storageState: await peer.api.storageState(),
      baseURL: BASE_URL,
      viewport: page.viewportSize(),
    });
    try {
      const other = await peerContext.newPage();
      await other.goto("/settings/devices");
      await expect(other.getByTestId("app-shell")).toBeVisible();
      expect(await other.evaluate(() => "ocwDesktop" in window)).toBe(false);
      await expect(other.locator(sourceRegion)).toHaveCount(0);
      await expect(other.getByText("Release notes", { exact: true })).toHaveCount(0);
      const list = await peer.api.get("/api/v1/local-folders");
      expect(list.ok()).toBe(true);
      expect(await list.json()).toEqual({ folders: [] });
      expect((await peer.api.get("/api/v1/local-folders/desktop/" + f.originDeviceId)).status()).toBe(404);
    } finally {
      await peerContext.close();
    }
    const panel = page.locator(sourceRegion);
    const summary = panel.locator("summary").filter({ hasText: "Release notes" });
    const details = async () => {
      await page.goto("/settings/devices");
      await panel.getByRole("button", { name: "Local folders", exact: true }).click();
      await expect(summary).toBeVisible();
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(panel.getByRole("button", { name: "Edit access" })).toBeVisible();
      await expect(panel.getByRole("button", { name: "Add folder" })).toHaveCount(0);
      await expect(panel.getByText(/Open Tandem on this computer/)).toBeVisible();
    };
    await details();
    const edit = panel.getByRole("button", { name: "Edit access" });
    await captureFolder(
      page,
      "device-status",
      width,
      sourceRegion,
      edit,
      summary.getByText("Release notes", { exact: true }),
    );
    await edit.press("Enter");
    const rights = page.getByRole("dialog");
    await expect(rights).toBeVisible();
    await expect(rights.getByRole("button", { name: "Remove permissions" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(rights).toHaveCount(0);
    await expect(edit).toBeFocused();
    const text = "Proposed wording for the release notes.\n";
    const proposal = (
      await f.users.execute([
        {
          op: "write",
          folderId: f.folderId,
          path: "note.txt",
          before: { kind: "existing", sha256: createHash("sha256").update(f.original).digest("hex") },
          text,
        },
      ])
    ).results[0];
    if (proposal?.kind !== "approval") throw Error("Expected a one-time folder proposal");
    const id = proposal.approval.id;
    expect((await peer.api.get("/api/v1/approvals/" + id)).ok()).toBe(false);
    await page.goto("/approvals/" + id);
    await expect(page.getByTestId("approval-approve")).toBeDisabled();
    await page.getByRole("button", { name: "Review file" }).press("Enter");
    const comparison = page.getByTestId("folder-write-comparison");
    await expect(comparison.getByLabel("Original")).toHaveText(f.original);
    await expect(comparison.getByLabel("Proposed")).toHaveText(text);
    await expect(page.getByText(/For this task|For one hour|Always allow/)).toHaveCount(0);
    await captureFolder(
      page,
      "write-approval",
      width,
      '[data-testid="folder-write-comparison"]',
      comparison.getByLabel("Original"),
      comparison.getByRole("heading").first(),
    );
    await page.getByTestId("approval-deny").click();
    await page.getByTestId("approval-confirm-submit").click();
    await expect(page.getByTestId("approval-approve")).toHaveCount(0);
    const session = await f.executing(await f.start());
    await f.turn(session);
    await f.proveAudience(session);
    await details();
    const state = page.locator(serverStatus);
    await expect(state.getByRole("status")).toContainText("Server work is active");
    const finish = state.getByRole("button", { name: "Return changes", exact: true });
    await captureFolder(
      page,
      "server-busy",
      width,
      serverStatus,
      finish,
      state.getByText("In use on server", { exact: true }),
    );
    await finish.press("Enter");
    const dialog = page.getByTestId("folder-stop-dialog");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect((await f.status(session))?.phase).toBe("executing");
    f.linux.timing.holdNext("stop");
    await finish.click();
    await dialog.getByRole("button", { name: "Return changes", exact: true }).click();
    await expect.poll(() => f.linux.timing.waiting, settling).toBe(true);
    await expect(state.getByRole("status")).toContainText("Waiting for server to stop");
    await captureFolder(
      page,
      "awaiting-stop",
      width,
      serverStatus,
      state.getByRole("button", { name: "Stop and discard", exact: true }),
      state.getByText("In use on server", { exact: true }),
    );
    expect((await f.status(session))?.releasedAt).toBeNull();
    f.linux.timing.resume();
    const result = await f.released(session);
    expect(result.disposition).toBe("pending");
    await expect(state.getByRole("status")).toContainText("Changes ready", settling);
    await expect(state.getByText("Review on Synthetic workstation")).toBeVisible();
    await expect(page.getByRole("button", { name: /Review changes|Apply selected|Save a copy/ })).toHaveCount(
      0,
    );
    await captureFolder(
      page,
      "review-on-origin",
      width,
      serverStatus,
      summary,
      state.getByText("Changes ready", { exact: true }),
    );
    await f.proveRetirement();
  } finally {
    await f.close();
  }
});
