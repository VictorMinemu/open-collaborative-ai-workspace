import { expect, test } from "@playwright/test";
import { AiUsageReport } from "../../packages/contracts/src/ai-chat";
import { ApprovalDetail } from "../../packages/contracts/src/approvals";
import { BASE_URL, openAs } from "../support/actors";
import { openPersonalAgentChat } from "../support/bot-tools";
import { messageRow } from "../support/chat";
import { memoryReadPath, readStoredFile } from "../support/growth-file-controls";
import {
  askOwnerAgent,
  consentFixture,
  growthTrace,
  pasteInChat,
  pendingConsent,
  personalScope,
  releaseGrowth,
  reviewHistory,
  reviewOptions,
  reviewRootSelector,
  scopeLink,
  setupTeamChat,
  traceLabels,
  typedEdit,
} from "../support/growth-night";
import { growthScreen } from "../support/growth-screens";
import { putMemoryFile } from "../support/memory";
import { growthSession, received, sendTyped } from "../support/memory-growth";

// Keep a missing control from occupying the shared browser slot for the entire journey.
test.use({ actionTimeout: 30000 });

const starting = "# Project notes\n\nKeep a short list of weekly priorities.\n";
const common = "# Team updates\n\nWe meet on Thursday afternoons.\n";
const automatic = "Lead with the next step in a project update.";
const shared = "Start team updates with a short summary.";
const personalEdit = "Use one short sentence, then tell me what I need to decide.";

test("a phone opens the requested week and falls back to the file title for a missing week", async ({
  browser,
}) => {
  test.setTimeout(90000);
  const s = await growthSession("journal");
  try {
    const scope = await personalScope(s);
    await putMemoryFile(
      s.owner,
      scope,
      "weekly-log.md",
      "## 2026-W49\n\nConfirmed schedule.\n\n## 2026-W50\n\nShared menu.\n",
    );
    const before = (await growthTrace()).length;
    const { context, page } = await openAs(browser, s.accounts.owner, "desktop");
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      const link = (week: string) => `${BASE_URL}/memory/${scope}/weekly-log.md?week=${week}#week-${week}`;
      await page.goto(link("2026-W50"));
      await expect(page.getByTestId("memory-shell")).toHaveAttribute("data-layout", "stacked");
      const selected = page.locator("#week-2026-W50");
      await expect(selected).toHaveText("2026-W50");
      await expect(selected).toBeFocused();
      await page.reload();
      await expect(selected).toBeFocused();
      await page.goto(link("2026-W51"));
      await expect(page.getByRole("heading", { name: "Weekly journal", exact: true })).toBeFocused();
      await expect(page.locator("#week-2026-W51")).toHaveCount(0);
      expect(await growthTrace()).toHaveLength(before);
    } finally {
      await context.close();
    }
  } finally {
    await s.close();
  }
});

test("only a confirmed review sees the owner’s sent writing, separates style and team input, and preserves the decision trail", async ({
  browser,
}) => {
  test.setTimeout(520000);
  const s = await growthSession("night", { replyText: () => traceLabels.agent });
  try {
    const { accounts, owner, reviewer, outsider, nova } = s;
    const scope = await personalScope(s);
    const { scopeId: team, channelId } = await setupTeamChat(s);
    await putMemoryFile(owner, scope, "MEMORY.md", starting);
    await putMemoryFile(s.admin, team, "MEMORY.md", common);
    const initial = await readStoredFile(owner, scope);
    const beforeTeam = await readStoredFile(reviewer, team);
    await consentFixture(s);
    const settings = await s.settings();
    expect(settings).toMatchObject({
      enabled: false,
      state: "disabled",
      allowMetered: false,
      model: null,
      revision: 0,
      nextRun: null,
      latest: null,
    });
    expect(settings.teams.map((t) => t.scopeId)).toContain(team);
    const beforeTrace = (await growthTrace()).length;
    for (const api of [s.admin, reviewer, outsider]) {
      expect((await api.get(s.root)).status()).toBe(404);
      expect((await api.get(memoryReadPath(scope, "MEMORY.md"))).status()).toBe(404);
    }
    const advance = "/api/v1/test/memory-growth/advance";
    expect((await owner.post(advance, { data: { agentId: nova.id, expectedVersion: 1 } })).status()).toBe(
      409,
    );
    expect(await growthTrace()).toHaveLength(beforeTrace);
    const { context, page } = await openAs(browser, accounts.owner, "desktop");
    let teamApproval = "";
    let runId = "";
    try {
      await page.goto(scopeLink(scope));
      const panel = await reviewOptions(page);
      const switches = panel.getByRole("switch");
      await expect(switches).toHaveCount(6);
      for (const toggle of await switches.all()) await expect(toggle).not.toBeChecked();
      await expect(panel.getByRole("button", { name: "Save settings" })).toBeDisabled();
      await panel.getByRole("button", { name: "Review history" }).click();
      await expect(panel.getByText("No reviews yet")).toBeVisible();
      await panel.getByRole("button", { name: "Review history" }).click();
      const consent = panel.getByRole("checkbox", { name: "Allow metered calls" });
      await growthScreen(page, "consent", {
        root: reviewRootSelector,
        anchor: consent,
        ready: async () => {
          await pendingConsent(page, team, settings.payer);
        },
      });
      expect((await s.settings()).revision).toBe(0);
      await pendingConsent(page, team, settings.payer);
      await consent.check();
      await expect(panel.getByRole("button", { name: "Save settings" })).toBeEnabled();
      await panel.getByRole("switch", { name: "Suggest a writing style", exact: true }).click();
      await expect(consent).not.toBeChecked();
      await panel.getByRole("switch", { name: "Suggest a writing style", exact: true }).click();
      const zone = panel.getByTestId("growth-review-zone");
      await consent.check();
      await zone.fill("Not/AZone");
      await zone.blur();
      await expect(consent).not.toBeChecked();
      await expect(panel.getByRole("button", { name: "Save settings" })).toBeDisabled();
      await expect(panel.getByText("Pick a time zone from the list", { exact: true })).toBeVisible();
      await zone.fill("America/Bogota");
      await zone.blur();
      const choice = panel.getByRole("combobox", { name: /^Model/ });
      await choice.selectOption({ label: "mock · mock-1 · Local mock" });
      await expect(consent).toHaveCount(0);
      await panel.getByRole("button", { name: "Save settings" }).click();
      await expect.poll(async () => (await s.settings()).enabled).toBe(true);
      const enrolled = await s.settings();
      expect(enrolled).toMatchObject({
        enabled: true,
        revision: 1,
        sharedScopeId: team,
        timeZone: "America/Bogota",
        memory: true,
        style: true,
        patterns: false,
        skills: false,
        allowMetered: false,
        model: { backend: "mock" },
      });
      expect(enrolled.nextRun).toBeTruthy();
      expect(await growthTrace()).toHaveLength(beforeTrace);
      await openPersonalAgentChat(page, nova.id, nova.dmId);
      await askOwnerAgent(s, page, traceLabels.lead);
      await askOwnerAgent(s, page, traceLabels.personal);
      const previous = await askOwnerAgent(s, page, traceLabels.old);
      await typedEdit(page, previous, traceLabels.edit);
      await page.goto(`${BASE_URL}/chat/${channelId}`);
      await pasteInChat(page, channelId, traceLabels.paste);
      await sendTyped(page, channelId, traceLabels.team);
      runId = await s.tick();
      const result = await s.finished(runId);
      expect(result).toMatchObject({
        trigger: "nightly",
        state: "completed",
        calls: 3,
        reason: null,
        model: { backend: "mock" },
      });
      expect(result.steps.map((x) => x.purpose).sort()).toEqual(["private", "shared", "style"]);
      expect(result.steps.every((x) => x.state === "completed")).toBe(true);
      const trace = (await growthTrace()).slice(beforeTrace);
      expect(trace.map((item) => item.purpose).sort()).toEqual(["private", "shared", "style"]);
      for (const call of trace) {
        expect(call.held).toBe(false);
        expect(call.signals.toSorted()).toEqual(
          call.purpose === "shared" ? ["n5"] : ["n1", "n2", "n5", "n7"],
        );
      }
      const usage = AiUsageReport.parse(
        await (await received(owner.get("/api/v1/me/ai-usage/report"), "Read billed model usage")).json(),
      );
      const rows = usage.rows.filter((row) => row.kind === "memory_review");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ backend: "mock", generations: 0 });
      expect(rows[0]!.inputTokens).toBeGreaterThan(0);
      expect(rows[0]!.outputTokens).toBeGreaterThan(0);
      expect(result.changes.map((c) => c.path).sort()).toEqual(["MEMORY.md", "weekly-log.md"]);
      const revised = await readStoredFile(owner, scope);
      expect(revised.version).toBe(initial.version + 1);
      expect(revised.content).toContain(automatic);
      expect(revised.content).toContain(starting.trim());
      const week = result.changes.find((c) => c.path === "weekly-log.md")!.week;
      const journal = await readStoredFile(owner, scope, "weekly-log.md");
      expect(journal.content).toContain(week);
      expect(journal.content).toContain("Reviewed the latest project updates");
      expect((await owner.get(memoryReadPath(scope, "PROFILE.md"))).status()).toBe(404);
      expect(await readStoredFile(reviewer, team)).toEqual(beforeTeam);
      expect(result.suggestions.map((x) => x.action).sort()).toEqual(["memory", "style"]);
      teamApproval = result.suggestions.find((x) => x.action === "memory")!.approvalId!;
      const style = result.suggestions.find((x) => x.action === "style")!;
      expect(style).toMatchObject({ state: "pending", conversationId: nova.dmId });
      expect((await reviewer.get(`${s.root}/runs/${runId}`)).status()).toBe(404);
      expect((await reviewer.get(`/api/v1/cards/${style.messageId}`)).status()).toBe(404);
      expect(
        (
          await owner.post(advance, { data: { agentId: nova.id, expectedVersion: enrolled.revision } })
        ).status(),
      ).toBe(409);
      for (const hidden of [traceLabels.paste, traceLabels.old, traceLabels.agent]) {
        expect(JSON.stringify(result) + journal.content + revised.content).not.toContain(hidden);
      }

      await page.goto(scopeLink(scope));
      await page.reload();
      const weekLink = panel.getByRole("link", { name: `Weekly log · ${week}` });
      await growthScreen(page, "history", {
        root: reviewRootSelector,
        anchor: weekLink,
        ready: async () => {
          const history = await reviewHistory(page);
          await expect(history.getByRole("link", { name: "Review profile" })).toBeVisible();
          await expect(history.getByRole("link", { name: "Review proposal" })).toBeVisible();
          for (const hidden of [traceLabels.agent, traceLabels.paste, traceLabels.personal, traceLabels.old])
            await expect(history).not.toContainText(hidden);
        },
      });
      await reviewHistory(page);
      await weekLink.click();
      const weekHeading = page.locator(`#week-${week}`);
      await expect(weekHeading).toBeFocused();
      await page.reload();
      await expect(weekHeading).toBeVisible();
      await growthScreen(page, "journal", {
        root: '[data-testid="memory-file"]',
        anchor: weekHeading,
        ready: async (width) => {
          await expect(page.getByTestId("memory-shell")).toHaveAttribute(
            "data-layout",
            width === 390 ? "stacked" : "wide",
          );
          await expect(weekHeading).toBeFocused();
        },
      });
      await page.goto(scopeLink(scope));
      await reviewHistory(page);
      await panel.getByRole("link", { name: "Review profile" }).click();
      const decision = messageRow(page, style.messageId!).getByTestId("agent-card");
      const card = decision.getByTestId("profile-card");
      await expect(card.getByText("From your own sent messages")).toBeVisible({ timeout: 30000 });
      await expect(card.getByText("How to talk to you")).toBeVisible();
      await expect(card).toContainText("Lead with a brief summary.");
      await card.getByTestId("profile-card-edit").click();
      const dialog = page.getByTestId("profile-edit-dialog");
      await expect(dialog.getByRole("heading", { name: "Edit writing style" })).toBeVisible();
      await expect(dialog.getByTestId("profile-edit-name")).toHaveCount(0);
      await expect(dialog).toContainText("From your own sent messages");
      const editor = dialog.getByRole("textbox", { name: "Your profile, Markdown" });
      await expect(editor).toContainText("How to talk to you");
      await editor.click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.insertText(`## How to talk to you\n\n${personalEdit}\n`);
      await expect(editor).toContainText(personalEdit);
      await growthScreen(page, "style", { root: '[data-testid="profile-edit-dialog"]', anchor: editor });
      await expect(editor).toContainText(personalEdit);
      expect((await owner.get(memoryReadPath(scope, "PROFILE.md"))).status()).toBe(404);
      await dialog.getByTestId("profile-edit-save").click();
      await expect(dialog).toHaveCount(0);
      // The private draft disappears on settlement. The same card keeps only the decision.
      await expect(decision).toHaveAttribute("data-approval-status", "applied", { timeout: 30000 });
      await expect(decision.getByRole("status")).toHaveText("Applied");
      await expect(decision).toContainText(`Approved by ${accounts.owner.name}`);
      await expect(card).toHaveCount(0);
      await expect(decision).not.toContainText("Lead with a brief summary.");
      const profile = await readStoredFile(owner, scope, "PROFILE.md");
      expect(profile.content).toBe(`## How to talk to you\n${personalEdit}\n`);
      expect(profile.content).not.toContain("Lead with a brief summary");
      expect((await outsider.get(memoryReadPath(scope, "PROFILE.md"))).status()).toBe(404);

      await page.goto(scopeLink(scope));
      await reviewHistory(page);
      await panel.getByRole("link", { name: "Review previous version" }).first().click();
      const label = `Restore version ${initial.version}`;
      await page.getByRole("button", { name: label, exact: true }).click();
      await page
        .getByRole("dialog", { name: `${label}?` })
        .getByRole("button", { name: label })
        .click();
      await expect.poll(async () => (await readStoredFile(owner, scope)).version).toBe(revised.version + 1);
      expect((await readStoredFile(owner, scope)).content).toBe(starting);
      expect((await readStoredFile(owner, scope, "weekly-log.md")).content).toBe(journal.content);
    } finally {
      await context.close();
    }

    const r = await openAs(browser, accounts.reviewer, "desktop");
    try {
      const url = `/api/v1/approvals/${teamApproval}`;
      expect((await outsider.get(url)).status()).toBe(404);
      const pending = ApprovalDetail.parse(
        await (await received(reviewer.get(url), "Read the team proposal")).json(),
      );
      expect(pending.viewerCan).toContain("decide");
      for (const hidden of [
        traceLabels.agent,
        traceLabels.paste,
        traceLabels.personal,
        traceLabels.old,
        personalEdit,
        automatic,
      ])
        expect(JSON.stringify(pending)).not.toContain(hidden);
      await r.page.goto(`${BASE_URL}/memory/proposals/${teamApproval}`);
      const pane = r.page.getByTestId("proposal-review");
      await expect(pane).toContainText(shared);
      await growthScreen(r.page, "shared-proposal", {
        root: '[data-testid="proposal-review"]',
        anchor: pane.getByRole("heading", { name: "Changes" }),
      });
      await pane.getByRole("button", { name: "Approve…" }).click();
      expect(await readStoredFile(reviewer, team)).toEqual(beforeTeam);
      await r.page
        .getByRole("dialog", { name: "Approve and apply?" })
        .getByRole("button", { name: "Approve and apply", exact: true })
        .click();
      await expect
        .poll(async () => (await readStoredFile(reviewer, team)).version)
        .toBe(beforeTeam.version + 1);
      expect((await readStoredFile(owner, team)).content).toContain(shared);
      const closed = await s.detail(runId);
      expect(closed.suggestions.map((x) => x.state)).toEqual(["applied", "applied"]);
      expect(closed.suggestions.every((x) => x.approvalId === null && x.messageId === null)).toBe(true);
      expect((await growthTrace()).slice(beforeTrace)).toHaveLength(3);
    } finally {
      await r.context.close();
    }
  } finally {
    await s.close();
  }
});

test("a pause while the mock is answering accounts for the single dispatched review and writes no file", async ({
  browser,
}) => {
  test.setTimeout(200000);
  const s = await growthSession("pause");
  try {
    const scope = await personalScope(s);
    await putMemoryFile(s.owner, scope, "MEMORY.md", starting);
    const before = await readStoredFile(s.owner, scope);
    const offset = (await growthTrace()).length;
    await s.enroll({ style: true });
    const { page, context } = await openAs(browser, s.accounts.owner, "desktop");
    try {
      await openPersonalAgentChat(page, s.nova.id, s.nova.dmId);
      await askOwnerAgent(s, page, `${traceLabels.lead} [[growth:hold]]`);
      await page.goto(scopeLink(scope));
      const panel = await reviewOptions(page);
      const pause = panel.getByRole("button", { name: "Pause reviews", exact: true });
      await expect(pause).toBeEnabled();
      const id = await s.tick();
      try {
        await expect
          .poll(
            async () => (await growthTrace()).slice(offset).some((x) => x.purpose === "private" && x.held),
            { timeout: 40000 },
          )
          .toBe(true);
        await pause.click();
        await expect.poll(async () => (await s.settings()).state).toBe("paused");
      } finally {
        await releaseGrowth();
      }
      await expect.poll(async () => (await s.detail(id)).calls, { timeout: 60000 }).toBe(1);
      expect(await s.detail(id)).toMatchObject({
        state: "stale",
        reason: "consent_changed",
        changes: [],
        suggestions: [],
        calls: 1,
      });
      expect((await growthTrace()).slice(offset)).toEqual([
        { purpose: "private", signals: ["n1"], held: false },
      ]);
      expect(await readStoredFile(s.owner, scope)).toEqual(before);
      expect((await s.owner.get(memoryReadPath(scope, "weekly-log.md"))).status()).toBe(404);
      await page.reload();
      await expect((await reviewOptions(page)).getByRole("button", { name: "Resume reviews" })).toBeVisible();
    } finally {
      await context.close();
    }
  } finally {
    await s.close();
  }
});
