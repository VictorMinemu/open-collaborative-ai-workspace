import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN, API_URL, shot } from "./env";

/**
 * Settings › Work Zone policy (Phase 03.2, D-02, D-11; WZC-03, WZC-04). An organization admin governs what
 * every Work Zone session of the organization may use: Full access (off by default, and only one of the three
 * legs of ADR-0012), the permission modes, the models per runtime, a maximum effort per runtime and fast mode.
 * One Save; the API (Plan 04) stores, audits and enforces it. Members without `work_zone.manage` do not see the
 * section and get a read-only notice at its URL.
 */

/** What an organization without a policy row gets (`DEFAULT_WORK_ZONE_POLICY`). */
const DEFAULT_POLICY = {
  allowedPermissionModes: ["plan", "default", "acceptEdits", "auto"],
  allowFullAccess: false,
  allowedModels: { "claude-code": [], codex: [] },
  maxEffort: { "claude-code": null, codex: null },
  allowFastMode: false,
};

type ArtifactMode = "enabled" | "encrypted_only" | "disabled";
interface PolicyView {
  artifactStorageMode: ArtifactMode;
  artifactRetentionDays: number;
  artifactPolicyRevision: number;
  scratchRetentionDays: number;
  botFileMaxBytes: number;
  allowedPermissionModes: string[];
  allowFullAccess: boolean;
  allowedModels: Record<"claude-code" | "codex", string[]>;
  maxEffort: Record<"claude-code" | "codex", string | null>;
  allowFastMode: boolean;
  updatedAt: string | null;
}

async function resetPolicy(admin: APIRequestContext) {
  const res = await admin.put("/api/v1/work-zone-policy", { data: DEFAULT_POLICY });
  expect(res.ok(), "reset the Work Zone policy").toBe(true);
}

async function readPolicy(admin: APIRequestContext): Promise<PolicyView> {
  const res = await admin.get("/api/v1/work-zone-policy");
  expect(res.ok(), "read the Work Zone policy").toBe(true);
  return (await res.json()) as PolicyView;
}

async function bothThemes(page: Page, name: string) {
  await shot(page, name);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, `${name}-dark`);
  await page.emulateMedia({ colorScheme: "light" });
}

/** Opens the settings navigation (the drawer on phones). */
async function openSettingsNav(page: Page, mobile: boolean) {
  await page.goto(`${BASE_URL}/settings`);
  if (mobile) await page.getByTestId("mobile-nav-trigger").click();
  await expect(page.getByTestId("settings-nav-profile").filter({ visible: true }).first()).toBeVisible();
}

test.describe.configure({ mode: "serial" });

test("admin: Settings › Work Zone policy turns Full access on with one Save, the API returns it, a developer cannot", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const tag = mobile ? "390" : "1440";

  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "developer");
  await resetPolicy(admin);
  try {
    // ---- the admin: Settings → Work Zone policy through the navigation
    const boss = await openAs(browser, ADMIN, project);
    await openSettingsNav(boss.page, mobile);
    const entry = boss.page.getByTestId("settings-nav-work-zone-policy").filter({ visible: true }).first();
    await expect(entry).toHaveText("Work Zone policy");
    await entry.click();
    await expect(boss.page).toHaveURL(/\/settings\/work-zone-policy$/);

    const form = boss.page.getByTestId("work-zone-policy-settings");
    await expect(form).toBeVisible();
    const fullAccess = form.getByTestId("allow-full-access");
    await expect(fullAccess).not.toBeChecked();
    await expect(
      form.getByText(
        "Runs Claude Code and Codex in their bypass mode, with no approval prompts. It also needs the device owner to enable it on the device and the member to have Full access on that device.",
      ),
    ).toBeVisible();
    const save = form.getByTestId("save-policy");
    await expect(save).toBeDisabled();
    await bothThemes(boss.page, `wz-policy-${tag}`);

    // ---- Full access on → one Save → toast; the API returns it
    await fullAccess.click();
    await expect(fullAccess).toBeChecked();
    await expect(save).toBeEnabled();
    await save.click();
    await expect(boss.page.getByText("Work Zone policy saved")).toBeVisible();
    await expect(save).toBeDisabled();
    const saved = await readPolicy(admin);
    expect(saved.allowFullAccess).toBe(true);
    expect(saved.updatedAt).not.toBeNull();

    // ---- it survives a reload
    await boss.page.reload();
    await expect(boss.page.getByTestId("allow-full-access")).toBeChecked();
    await boss.context.close();

    // ---- Sam (developer): no entry, and a read-only notice at the URL
    const dev = await openAs(browser, SAM, project);
    await openSettingsNav(dev.page, mobile);
    await expect(dev.page.getByTestId("settings-nav-work-zone-policy")).toHaveCount(0);
    await dev.page.goto(`${BASE_URL}/settings/work-zone-policy`);
    await expect(dev.page.getByText("Only workspace admins can change the Work Zone policy.")).toBeVisible();
    await expect(dev.page.getByTestId("work-zone-policy-settings")).toHaveCount(0);
    await expect(dev.page.getByTestId("artifact-storage")).toHaveCount(0);
    const denied = await dev.context.request.put(`${API_URL}/api/v1/work-zone-policy`, {
      headers: { origin: BASE_URL },
      data: { artifactStorageMode: "enabled", expectedArtifactPolicyRevision: saved.artifactPolicyRevision },
    });
    expect(denied.status()).toBe(403);
    expect((await readPolicy(admin)).artifactPolicyRevision).toBe(saved.artifactPolicyRevision);
    await shot(dev.page, `wz-policy-denied-${tag}`);
    await dev.context.close();
  } finally {
    await resetPolicy(admin);
    await admin.dispose();
  }
});

test("admin: governs permission modes, models per runtime, maximum effort and fast mode with one Save", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const tag = mobile ? "390" : "1440";

  const admin = await apiAs(ADMIN);
  await resetPolicy(admin);
  let device: FakeDeviceHandle | null = null;
  try {
    // A REAL daemon in fake-runtime mode reports its catalog: the page offers only those models.
    device = await startFakeDevice(admin, { name: `E2E Policy ${tag}`, projectName: `policy-${tag}` });
    // An id saved earlier that no device reports any more stays listed so it can be removed.
    const seeded = await admin.put("/api/v1/work-zone-policy", {
      data: { allowedModels: { "claude-code": ["opus", "claude-retired-3"], codex: [] } },
    });
    expect(seeded.ok(), "seed allowed models").toBe(true);

    const boss = await openAs(browser, ADMIN, project);
    await boss.page.goto(`${BASE_URL}/settings/work-zone-policy`);
    const form = boss.page.getByTestId("work-zone-policy-settings");
    await expect(form).toBeVisible();

    // ---- permission modes: all four allowed by default, each explained
    for (const mode of ["plan", "default", "acceptEdits", "auto"]) {
      await expect(form.getByTestId(`mode-allow-${mode}`)).toBeChecked();
    }
    // The plain names every mode picker uses (07.22 D-11), never the runtimes' own words.
    // Each beside its own checkbox (the Runtime updates select also reads "Automatic").
    for (const [mode, label] of [
      ["plan", "Plan only"],
      ["default", "Ask first"],
      ["acceptEdits", "Edit without asking"],
      ["auto", "Automatic"],
    ] as const) {
      const row = form.getByTestId(`mode-allow-${mode}`).locator("xpath=ancestor::label[1]");
      await expect(row.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(form.getByText("Supervised", { exact: true })).toHaveCount(0);

    // ---- models: Claude Code restricted to the chosen list, Codex any model
    const claude = form.getByTestId("models-claude-code");
    await expect(claude.getByRole("radio", { name: "Chosen models" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    const claudeOptions = claude.getByTestId("model-option");
    await expect(claudeOptions).toHaveCount(6);
    await expect(claudeOptions.filter({ hasText: "Claude Opus 5.5" }).getByRole("checkbox")).toBeChecked();
    await expect(
      claudeOptions.filter({ hasText: "Claude Sonnet 5.5" }).getByRole("checkbox"),
    ).not.toBeChecked();
    const retired = claudeOptions.filter({ hasText: "claude-retired-3" });
    await expect(retired).toContainText(/not reported by any device/i);
    await expect(retired.getByRole("checkbox")).toBeChecked();
    const codex = form.getByTestId("models-codex");
    await expect(codex.getByRole("radio", { name: "Any model the device reports" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(codex.getByTestId("model-option")).toHaveCount(0);

    // ---- maximum effort: no limit; fast mode off with its cost stated
    await expect(form.getByTestId("max-effort-claude-code")).toContainText("No limit");
    await expect(form.getByTestId("max-effort-codex")).toContainText("No limit");
    await expect(form.getByTestId("allow-fast-mode")).not.toBeChecked();
    await expect(
      form.getByText(
        "Claude: billed from paid usage credits. Codex: uses ChatGPT plan limits at about 2.5x.",
      ),
    ).toBeVisible();

    // ---- review captures: every section, scrolled
    await bothThemes(boss.page, `wz-policy-full-${tag}`);
    await claude.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await bothThemes(boss.page, `wz-policy-full-${tag}-models`);
    // The bottom of the page: maximum effort and fast mode above the sticky Save bar.
    await form.evaluate((el) => el.closest(".overflow-y-auto")?.scrollTo({ top: el.scrollHeight }));
    await bothThemes(boss.page, `wz-policy-full-${tag}-limits`);

    // ---- at least one mode must stay allowed
    const save = form.getByTestId("save-policy");
    for (const mode of ["auto", "plan", "default", "acceptEdits"]) {
      await form.getByTestId(`mode-allow-${mode}`).click();
    }
    await expect(save).toBeDisabled();
    await expect(form.getByText("Keep at least one permission mode allowed.")).toBeVisible();
    for (const mode of ["plan", "default", "acceptEdits"]) {
      await form.getByTestId(`mode-allow-${mode}`).click();
    }
    await expect(form.getByTestId("mode-allow-auto")).not.toBeChecked();

    // ---- remove the retired id, cap Claude at Medium, allow fast mode → one Save
    await retired.getByRole("checkbox").click();
    await form.getByTestId("max-effort-claude-code").click();
    await boss.page.getByRole("option", { name: "Medium", exact: true }).click();
    await expect(form.getByTestId("max-effort-claude-code")).toContainText("Medium");
    await form.getByTestId("allow-fast-mode").click();
    await expect(form.getByTestId("allow-fast-mode")).toBeChecked();
    await save.click();
    await expect(boss.page.getByText("Work Zone policy saved")).toBeVisible();
    await expect(save).toBeDisabled();

    const saved = await readPolicy(admin);
    expect([...saved.allowedPermissionModes].sort()).toEqual(["acceptEdits", "default", "plan"]);
    expect(saved.maxEffort["claude-code"]).toBe("medium");
    expect(saved.maxEffort.codex).toBeNull();
    expect(saved.allowFastMode).toBe(true);
    expect(saved.allowedModels["claude-code"]).toEqual(["opus"]);
    expect(saved.allowedModels.codex).toEqual([]);
    expect(saved.allowFullAccess).toBe(false);

    // ---- the saved policy comes back after a reload; the retired id is gone
    await boss.page.reload();
    await expect(form.getByTestId("mode-allow-auto")).not.toBeChecked();
    await expect(form.getByTestId("max-effort-claude-code")).toContainText("Medium");
    await expect(form.getByTestId("models-claude-code").getByTestId("model-option")).toHaveCount(5);
    await expect(form.getByText("claude-retired-3")).toHaveCount(0);
    await boss.context.close();
  } finally {
    await device?.stop();
    await resetPolicy(admin);
    await admin.dispose();
  }
});

const policyPath = "/api/v1/work-zone-policy";
const policyUrl = `${BASE_URL}/settings/work-zone-policy`;

async function writeArtifacts(admin: APIRequestContext, mode: ArtifactMode, days: number, scratch?: number) {
  const current = await readPolicy(admin);
  const response = await admin.put(policyPath, {
    data: {
      artifactStorageMode: mode,
      artifactRetentionDays: days,
      expectedArtifactPolicyRevision: current.artifactPolicyRevision,
      ...(scratch === undefined ? {} : { scratchRetentionDays: scratch }),
    },
  });
  expect(response.status()).toBe(200);
  return readPolicy(admin);
}

async function savePolicy(page: Page, status = 200) {
  const received = page.waitForResponse(
    (response) => response.request().method() === "PUT" && new URL(response.url()).pathname === policyPath,
  );
  const button = page.getByTestId("save-policy");
  await expect(button).toBeEnabled();
  await button.click();
  const response = await received;
  expect(response.status()).toBe(status);
  if (status === 200) {
    await expect(page.getByText("All changes saved", { exact: true })).toBeVisible();
    await expect(button).toBeDisabled();
  }
  return response.request().postDataJSON() as Record<string, unknown>;
}

async function expectStorage(page: Page, mode: ArtifactMode, days: number) {
  const storage = page.getByRole("region", { name: "Cloud Artifact Storage" });
  await expect(storage).toBeVisible();
  await expect(storage.getByTestId(`artifact-mode-${mode}`)).toBeChecked();
  const preset = [7, 30, 90].includes(days);
  await expect(storage.getByTestId(`artifact-retention-${preset ? days : "custom"}`)).toBeChecked();
  if (!preset) await expect(storage.getByLabel("Custom retention in days")).toHaveValue(String(days));
}

test("admin saves all artifact modes and periods without touching unrelated controls", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const admin = await apiAs(ADMIN);
  const before = await readPolicy(admin);
  const { page, context } = await openAs(browser, ADMIN, info.project.name);
  try {
    let saved = await writeArtifacts(admin, "disabled", 30);
    await page.goto(policyUrl);
    await expectStorage(page, "disabled", 30);
    const storage = page.getByTestId("artifact-storage");
    await expect(storage.getByText(/blocks access to existing copies/)).toBeVisible();
    for (const [mode, days] of [
      ["enabled", 7],
      ["encrypted_only", 90],
      ["encrypted_only", 13],
      ["disabled", 30],
    ] as const) {
      if (mode !== saved.artifactStorageMode) await storage.getByTestId(`artifact-mode-${mode}`).check();
      if (days === 13) {
        await storage.getByRole("radio", { name: "Custom", exact: true }).check();
        const field = storage.getByLabel("Custom retention in days");
        await field.fill("3651");
        await expect(field).toHaveAttribute("aria-invalid", "true");
        await expect(storage.getByRole("alert")).toContainText("1 to 3650");
        await expect(page.getByTestId("save-policy")).toBeDisabled();
        await field.fill("13");
      } else {
        await storage.getByTestId(`artifact-retention-${days}`).check();
      }
      const sent = await savePolicy(page);
      expect(sent).toEqual({
        ...(mode === saved.artifactStorageMode ? {} : { artifactStorageMode: mode }),
        artifactRetentionDays: days,
        expectedArtifactPolicyRevision: saved.artifactPolicyRevision,
      });
      const previousRevision = saved.artifactPolicyRevision;
      saved = await readPolicy(admin);
      expect(saved.artifactPolicyRevision).toBe(previousRevision + 1);
      expect(saved.artifactStorageMode).toBe(mode);
      expect(saved.artifactRetentionDays).toBe(days);
      expect(saved.botFileMaxBytes).toBe(before.botFileMaxBytes);
      expect(saved.scratchRetentionDays).toBe(before.scratchRetentionDays);
      await page.reload();
      await expectStorage(page, mode, days);
    }
    const scratch = saved.scratchRetentionDays === 16 ? 17 : 16;
    await page.getByTestId("policy-scratch-days").fill(String(scratch));
    expect(await savePolicy(page)).toEqual({ scratchRetentionDays: scratch });
    const after = await readPolicy(admin);
    expect(after.scratchRetentionDays).toBe(scratch);
    expect(after.artifactPolicyRevision).toBe(saved.artifactPolicyRevision);
    await page.reload();
    await expectStorage(page, "disabled", 30);
    await expect(page.getByTestId("policy-scratch-days")).toHaveValue(String(scratch));
  } finally {
    await context.close();
    await writeArtifacts(
      admin,
      before.artifactStorageMode,
      before.artifactRetentionDays,
      before.scratchRetentionDays,
    );
    await admin.dispose();
  }
});

test("a conflicting restriction refreshes the editor and removing management cancels a pending edit", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const admin = await apiAs(ADMIN);
  const before = await readPolicy(admin);
  const editor = {
    name: "Policy reviewer",
    email: `policy-${randomUUID()}@ocw.test`,
    password: randomUUID(),
  };
  const member = await ensureMember(admin, editor, "standard");
  async function role(value: "admin" | "standard") {
    const changed = await admin.patch(`/api/v1/members/${member}/role`, { data: { role: value } });
    expect(changed.status()).toBe(200);
  }

  const loaded = Promise.withResolvers<void>();
  const attempted = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let state: "load" | "offline" | "normal" | "hold" = "load";
  let pendingReleased = false;
  let session: Awaited<ReturnType<typeof openAs>> | undefined;
  try {
    await role("admin");
    const initial = await writeArtifacts(admin, "enabled", 30);
    session = await openAs(browser, editor, info.project.name);
    const { page } = session;
    await page.route(`**${policyPath}`, async (route) => {
      const method = route.request().method();
      if (state === "load" && method === "GET") await loaded.promise;
      if (state === "offline" && method === "PUT") return route.abort("failed");
      if (state === "hold" && method === "PUT") {
        attempted.resolve();
        await resume.promise;
        // The editor may already have aborted the HTTP request.
        await route.continue().catch(() => {});
        pendingReleased = true;
        return;
      }
      await route.continue();
    });
    await page.goto(policyUrl);
    await expect(page.getByText("Loading Work Zone policy")).toHaveCount(1);
    await expect(page.getByTestId("save-policy")).toHaveCount(0);
    state = "normal";
    loaded.resolve();
    await expectStorage(page, "enabled", 30);

    const storage = page.getByTestId("artifact-storage");
    const modes = storage.getByRole("group", { name: "Storage mode" });
    const periods = storage.getByRole("group", { name: "Keep artifacts for" });
    const encrypted = modes.getByRole("radio", { name: "Encrypted only" });
    await modes.getByRole("radio", { name: "Enabled", exact: true }).focus();
    await page.keyboard.press("ArrowDown");
    await expect(encrypted).toBeFocused();
    await expect(encrypted).toBeChecked();
    await periods.getByRole("radio", { name: "Custom" }).press("Space");
    const custom = storage.getByLabel("Custom retention in days");
    await custom.fill("2.5");
    await expect(custom).toHaveAccessibleDescription("Enter a whole number from 1 to 3650.");
    await expect(page.getByTestId("save-policy")).toBeDisabled();
    await modes.getByRole("radio", { name: "Disabled", exact: true }).check();
    await expect(custom).toHaveValue("2.5");
    await encrypted.check();
    await custom.fill("11");
    await expect(custom).toHaveAttribute("aria-invalid", "false");
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await storage.scrollIntoViewIfNeeded();
      await expectTouchTargets(page, storage);
      await expectNoSeriousA11y(page, '[data-testid="artifact-storage"]', { requireAxe: true });
      const original = await page.evaluate(() => {
        const previous = document.documentElement.style.fontSize;
        document.documentElement.style.fontSize = "200%";
        return previous;
      });
      await expectNoSidewaysScroll(page);
      await expect(storage.getByText(/Retention starts at publication/)).toBeVisible();
      expect(await storage.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.evaluate((previous) => {
        document.documentElement.style.fontSize = previous;
      }, original);
    }

    // A transport failure leaves the editor's draft, including custom text, intact.
    const feedback = page.getByTestId("artifact-policy-feedback");
    const save = page.getByTestId("save-policy");
    state = "offline";
    await save.click();
    await expect(feedback).toContainText("Could not save storage settings");
    await expect(feedback).toBeFocused();
    await expect(custom).toHaveValue("11");
    expect((await readPolicy(admin)).artifactPolicyRevision).toBe(initial.artifactPolicyRevision);
    state = "normal";
    const restricted = await writeArtifacts(admin, "disabled", 7);
    const sent = await savePolicy(page, 409);
    expect(sent.expectedArtifactPolicyRevision).toBe(initial.artifactPolicyRevision);
    await expect(feedback).toContainText("Another admin changed storage settings");
    await expect(feedback).toBeFocused();
    await expectStorage(page, "disabled", 7);
    await expect(save).toBeDisabled();
    await expect(page.getByText("Work Zone policy saved")).toHaveCount(0);
    expect((await readPolicy(admin)).artifactPolicyRevision).toBe(restricted.artifactPolicyRevision);

    // Hold the actual request before dispatch. Changing role publishes a real member update.
    await encrypted.check();
    state = "hold";
    await save.click();
    await attempted.promise;
    await expect(save).toBeDisabled();
    await role("standard");
    const denied = page.getByText("Only workspace admins can change the Work Zone policy.");
    await expect(denied).toBeVisible({ timeout: 20_000 });
    await expect(denied).toBeFocused();
    await expect(storage).toHaveCount(0);
    await expect(save).toHaveCount(0);
    resume.resolve();
    await expect.poll(() => pendingReleased).toBe(true);
    const refusal = await session.context.request.put(`${API_URL}${policyPath}`, {
      headers: { origin: BASE_URL },
      data: {
        artifactStorageMode: "enabled",
        expectedArtifactPolicyRevision: restricted.artifactPolicyRevision,
      },
    });
    expect(refusal.status()).toBe(403);
    await expect(page.getByText("Work Zone policy saved")).toHaveCount(0);
    await expect(storage).toHaveCount(0);
    const current = await readPolicy(admin);
    expect(current.artifactStorageMode).toBe("disabled");
    expect(current.artifactRetentionDays).toBe(7);
    expect(current.artifactPolicyRevision).toBe(restricted.artifactPolicyRevision);
  } finally {
    loaded.resolve();
    resume.resolve();
    await session?.context.close();
    await role("standard");
    await writeArtifacts(admin, before.artifactStorageMode, before.artifactRetentionDays);
    await admin.dispose();
  }
});

// Ordinary policy runs have no storage rehearsal. Register the live transition
// only in the isolated artifact profile and validate its receipt before setup.
if (process.env.OCW_ART_PROOF === "1") {
  test("disabling storage while the host is verifying a reserved report retires that selection", async ({
    browser,
  }, info) => {
    const { assertArtifactProof } = await import("../support/artifact-proof");
    assertArtifactProof("web");
    test.setTimeout(180_000);
    const {
      artifactList,
      artifactPath,
      enterSession,
      openArtifactFiles,
      publishArtifact,
      selectArtifact,
      withArtifactBrowser,
    } = await import("../support/artifact-browser");
    const { withArtifactReadHeld } = await import("../support/artifact-pause");
    const { SessionArtifactTransferStatus } = await import("../../packages/contracts/src/session-artifacts");
    const width = info.project.name === "desktop" ? 1440 : 390;
    expect(["desktop", "mobile"]).toContain(info.project.name);
    await withArtifactBrowser(
      browser,
      width,
      async (f) => {
        const { admin, owner, alex } = f;
        const before = await readPolicy(admin);
        let owned = before.artifactPolicyRevision;
        f.defer(async () => {
          const current = await readPolicy(admin);
          expect(current.artifactPolicyRevision).toBe(owned);
          if (current.artifactStorageMode !== before.artifactStorageMode) {
            const restored = await admin.put(policyPath, {
              data: {
                artifactStorageMode: before.artifactStorageMode,
                expectedArtifactPolicyRevision: owned,
              },
            });
            expect(restored.status()).toBe(200);
            expect((await readPolicy(admin)).artifactStorageMode).toBe(before.artifactStorageMode);
          }
        });
        const { page, context } = await openAs(browser, ADMIN, info.project.name);
        f.defer(() => context.close());
        await page.goto(policyUrl);
        await expectStorage(page, before.artifactStorageMode, before.artifactRetentionDays);
        async function saveMode(mode: ArtifactMode) {
          await page.getByTestId(`artifact-mode-${mode}`).check();
          const sent = await savePolicy(page);
          expect(sent).toEqual({ artifactStorageMode: mode, expectedArtifactPolicyRevision: owned });
          owned++;
          const current = await readPolicy(admin);
          expect(current.artifactPolicyRevision).toBe(owned);
          expect(current.artifactStorageMode).toBe(mode);
          expect(current.artifactRetentionDays).toBe(before.artifactRetentionDays);
        }
        if (before.artifactStorageMode !== "encrypted_only") await saveMode("encrypted_only");
        await enterSession(f, owner);
        const confirm = await selectArtifact(f);
        const path = artifactPath(f);
        const id = await withArtifactReadHeld(1, async ({ held, release }) => {
          const pending = owner.page.waitForResponse(
            (r) => r.request().method() === "POST" && new URL(r.url()).pathname === path,
          );
          await confirm.press("Enter");
          const response = await pending;
          expect(response.status()).toBe(202);
          const transfer = SessionArtifactTransferStatus.parse(await response.json());
          expect(transfer.status).toBe("pending");
          await held();
          await saveMode("disabled");
          await release();
          return transfer.transferId;
        });
        const currentStatus = async () => {
          const response = await owner.api.get(`${path}/transfers/${id}`);
          expect(response.status()).toBe(200);
          const status = SessionArtifactTransferStatus.parse(await response.json());
          expect(status.transferId === id).toBe(true);
          return status.status;
        };
        await expect.poll(currentStatus, { timeout: 30_000 }).toBe("failed");
        await saveMode("encrypted_only");
        await enterSession(f, owner);
        const files = await openArtifactFiles(owner.page);
        await expect(files.getByText("No files shared yet.", { exact: true })).toBeVisible();
        expect((await artifactList(f, owner)).items.length).toBe(0);
        expect((await artifactList(f, alex)).items.length).toBe(0);
        expect(await currentStatus()).toBe("failed");
        const fresh = await publishArtifact(f);
        const visible = (await artifactList(f, alex)).items;
        expect(visible.length === 1 && visible[0]?.artifactId === fresh.artifactId).toBe(true);
        expect(await currentStatus()).toBe("failed");
      },
      { manageStorage: false },
    );
  });
}
