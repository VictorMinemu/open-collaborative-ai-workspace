import { expect, type Locator, type Page, test } from "@playwright/test";
import { BASE_URL, openAs } from "../support/actors";
import { exchange } from "../support/agent-section";
import { TASK_CARD } from "../support/bot-tasks";
import { TASK_EVENT, type TaskEventPayload } from "../support/fake-cell-plugin";
import {
  bothSearchWidths,
  revealSearchAnchor,
  searchActors,
  searchScreen,
  searchSession,
} from "../support/search";
import {
  patchWebSettings,
  researchSteps,
  startResearch,
  stopResearch,
  waitForResearchPhase,
  webSettings,
} from "../support/web-research";

const reportRow = '[data-testid="message"]:has([data-testid="research-report-header"])';

async function captureCard(
  page: Page,
  card: Locator,
  name: "research-card" | "research-card-ended",
  state?: string,
) {
  const taskId = await card.locator("[data-task-id]").first().getAttribute("data-task-id");
  expect(taskId).toBeTruthy();
  const root = `${TASK_CARD}:has([data-task-id="${taskId}"])`;
  await bothSearchWidths(page, async () => {
    await revealSearchAnchor(card);
    await expect(card.getByTestId("agent-card-title")).toBeInViewport();
    await searchScreen(page, name, root, card, { state });
  });
}

/** Pause slightly above the end of the conversation so auto-follow is not mistaken for scroll preservation. */
async function scrollOffset(card: Locator, position = false) {
  return card.evaluate((el, move) => {
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      if (
        !/(?:auto|scroll)/u.test(getComputedStyle(parent).overflowY) ||
        parent.scrollHeight <= parent.clientHeight
      )
        continue;
      if (move) parent.scrollTop = Math.max(0, parent.scrollHeight - parent.clientHeight - 140);
      return parent.scrollTop;
    }
    return null;
  }, position);
}

async function followCitation(report: Locator) {
  const cite = report.getByTestId("research-cite").first();
  await expect(cite).toHaveAccessibleName(/^Source 1: /u);
  await cite.focus();
  await cite.press("Enter");
  const source = report.locator('[data-testid="research-source"][data-n="1"]');
  await expect(source).toBeFocused();
  await expect(source).toBeInViewport();
}

async function reportFrom(page: Page, card: Locator, count: number, slug: string) {
  await expect(card.getByTestId("task-stop")).toHaveCount(0);
  await expect(card.getByTestId("research-summary")).toContainText("Report posted");
  const reports = page.locator(reportRow);
  await expect(reports).toHaveCount(count, { timeout: 30_000 });
  const report = reports.nth(count - 1);
  await card.getByTestId("research-view-report").click();
  await expect(report).toBeInViewport({ timeout: 15_000 });
  await expect
    .poll(() => report.evaluate((row) => row.contains(document.activeElement)), {
      message: "View report focuses the newly published report",
    })
    .toBe(true);
  await expect(report.getByTestId("research-report-header")).toContainText("Research report");
  // The tile shortens long names visually. Both controls must retain the complete filename.
  const file = report.getByTestId("file-card");
  const name = `research-${slug}.md`;
  await expect(file.getByRole("button", { name: `Open ${name}`, exact: true })).toBeVisible();
  await expect(file.getByRole("link", { name: `Download ${name}`, exact: true })).toHaveAttribute(
    "href",
    new RegExp(`/api/v1/attachments/${await file.getAttribute("data-attachment-id")}/download$`),
  );
  return report;
}

test("Ana sees live research, a checked report, a two-search partial report and a user stop", async ({
  browser,
}, info) => {
  test.setTimeout(440_000);
  const steps = researchSteps();
  const session = await searchSession({ beforeResearchStep: steps.beforeResearchStep });
  const { ana, sam, nova, cell } = session;
  const owner = await openAs(browser, searchActors.ana, info.project.name);
  const page = owner.page;
  try {
    const original = await webSettings(sam);
    // The first delivery has an actual scrollable history, even on a tall desktop viewport.
    await exchange(
      ana,
      nova.dmId,
      [
        "Coastal planning review",
        "We are preparing the briefing for the planning team.",
        "Keep the public sources separate from our working notes.",
        "Start with the publication date.",
        "Record which passages were checked.",
        "Use the original wording for quotations.",
        "Compare each archived version with the published record.",
        "Flag gaps where an older edition is unavailable.",
        "Keep historical dates next to their sources.",
        "Separate national provisions from local decisions.",
        "We still need to confirm which authority is responsible.",
        "Use plain language in the summary.",
        "The team will review any assumptions before sharing the findings.",
        "Questions for the source review",
        "Which public documents are available?",
        "Is there an official publication?",
        "Can we read the archived text?",
        "Where does the measure apply?",
        "Which details are confirmed?",
        "Do the sources agree?",
        "What changed between editions?",
        "What remains uncertain?",
        "Please include the source links in the final report.",
        "A short Markdown file would help the team review the findings.",
      ].join("\n\n"),
    );
    await page.goto(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
    const plan = steps.hold("plan");
    const sources = steps.hold("sources");
    const finish = steps.hold("finish");
    const full = await startResearch(page, "ley de costas");
    await waitForResearchPhase(full, "planning");
    await expect(full.getByTestId("research-planning")).toBeVisible();
    await expect(full.getByTestId("research-plan")).toHaveCount(0);
    await expect(full.getByTestId("research-caption")).toContainText("Deep · asked by Ana Gil");
    await plan.reached;
    const liveCard = await full.elementHandle();
    const stop = full.getByTestId("task-stop");
    await stop.focus();
    const offset = await scrollOffset(full, true);
    expect(offset).toBeGreaterThan(0);
    plan.release();
    await waitForResearchPhase(full, "researching");
    await expect(full.getByTestId("research-subq")).toHaveCount(2);
    await expect(stop).toBeFocused();
    expect(await liveCard.evaluate((element) => element.isConnected)).toBe(true);
    const after = await scrollOffset(full);
    expect(after).not.toBeNull();
    expect(Math.abs(Number(after) - Number(offset))).toBeLessThanOrEqual(2);
    await sources.reached;
    for (const field of ["turns", "searches", "reads", "minutes"] as const) {
      const meter = full.getByTestId(`research-meter-${field}`);
      await expect(meter).toHaveRole("progressbar");
      await expect(meter).toHaveAttribute("aria-valuemax", String(original.research.limits.deep[field]));
      await expect(meter).toHaveAttribute("aria-valuetext", /^\d+ of \d+$/u);
    }
    for (const row of await full.getByTestId("research-subq").all())
      await expect(row).toHaveAttribute("data-state", /^(?:pending|active)$/u);
    await expect(stop).toHaveAccessibleName("Stop research: ley de costas");
    await captureCard(page, full, "research-card");

    const mia = await openAs(browser, searchActors.mia, info.project.name);
    try {
      const denied = await session.mia.get(`/api/v1/conversations/${nova.dmId}/messages`);
      expect([403, 404]).toContain(denied.status());
      await mia.page.goto(`${BASE_URL}/chat/dm/${nova.dmId}`);
      await expect(mia.page.getByTestId("research-caption")).toHaveCount(0);
      await expect(mia.page.getByTestId("task-stop")).toHaveCount(0);
    } finally {
      await mia.context.close();
    }

    sources.release();
    await finish.reached;
    await expect(full.getByTestId("research-meter-searches")).toHaveAttribute("aria-valuenow", "2", {
      timeout: 20_000,
    });
    expect(cell.searchRequests.find((r) => r.tool === "ocw_research_note")).toMatchObject({
      status: 200,
      body: { ok: true },
    });
    const scheduled = cell.events
      .filter((e) => e.type === TASK_EVENT)
      .map((e) => e.data as unknown as TaskEventPayload);
    expect(scheduled.length).toBeGreaterThanOrEqual(3);
    for (const event of scheduled) {
      expect(event.turn?.task?.research).toBeDefined();
      expect(event.turn?.tools).toEqual(
        expect.arrayContaining(["ocw_web_search", "ocw_web_read", "ocw_research_note"]),
      );
      expect(event.turn?.tools.some((name) => /^ocw_(?:browser|task)_/u.test(name))).toBe(false);
    }
    finish.release();
    await waitForResearchPhase(full, "done");
    await captureCard(page, full, "research-card-ended");
    const report = await reportFrom(page, full, 1, "ley-de-costas");
    await expect(report.getByTestId("research-report-header")).toContainText(
      /Deep.*\d+ sources.*\d+ verified/u,
    );
    await expect(report.getByTestId("research-partial")).toHaveCount(0);
    for (const level of ["verified", "supported", "inferred", "unresolved"]) {
      await expect(
        report.locator(`[data-testid="research-level"][data-level="${level}"]`).first(),
      ).toBeVisible();
    }
    await expect(report.getByTestId("research-unverified")).toContainText("Unverified quote");
    await expect(report.getByTestId("research-removed-links")).toContainText(/1 link/u);
    await expect(report).not.toContainText("unverified.invalid");
    await expect(report.getByTestId("research-source").filter({ hasText: "archived copy of" })).toHaveCount(
      1,
    );
    await expect(report.getByTestId("file-card")).toContainText("research-ley-de-costas.md");
    await followCitation(report);
    await bothSearchWidths(page, async () => {
      await revealSearchAnchor(report.getByTestId("research-report-header"));
      await searchScreen(page, "research-report", reportRow, report);
    });

    const limits = original.research.limits;
    const lowered = { ...limits, deep: { ...limits.deep, searches: 2 } };
    const updated = await patchWebSettings(sam, { researchLimits: lowered });
    expect(updated.research.limits.deep.searches).toBe(2);
    try {
      const previous = cell.searchRequests.length;
      const limited = await startResearch(page, "ley de costas under a search limit");
      await waitForResearchPhase(limited, "partial");
      await expect(limited.getByTestId("research-end-reason")).toContainText("The search limit ran out.");
      await expect(limited.getByTestId("research-meter-searches")).toHaveAttribute(
        "aria-valuetext",
        "2 of 2",
      );
      expect(cell.searchRequests.slice(previous).filter((r) => r.tool === "ocw_web_search")).toHaveLength(2);
      expect(cell.searchRequests.slice(previous).some((r) => r.tool === "ocw_research_finish")).toBe(false);
      await captureCard(page, limited, "research-card-ended", "search-limit");
      const partial = await reportFrom(page, limited, 2, "ley-de-costas-under-a-search-limit");
      await expect(partial.getByTestId("research-partial")).toContainText(/search limit/iu);
      await expect(partial).toContainText("Unresolved");
      await expect(partial).toContainText("Which details can the archive confirm?");
      await bothSearchWidths(page, async (width) => {
        await revealSearchAnchor(partial.getByTestId("research-partial"));
        await searchScreen(
          page,
          "research-partial",
          `${reportRow}:has([data-testid="research-partial"])`,
          partial,
          {
            beforeCapture: width === 1440 ? () => followCitation(partial) : undefined,
          },
        );
      });
    } finally {
      await patchWebSettings(sam, { researchLimits: limits });
    }

    // Hold after the first verified note so Stop must deliver the partial findings through the API.
    const hold = steps.hold("finish");
    const stopped = await startResearch(page, "ley de costas before the deadline");
    await hold.reached;
    await stopResearch(stopped);
    await expect(stopped.getByTestId("research-end-reason")).toContainText("Stopped by Ana Gil.");
    hold.release();
    const stoppedReport = await reportFrom(page, stopped, 3, "ley-de-costas-before-the-deadline");
    await expect(stoppedReport.getByTestId("research-partial")).toContainText(/stopp/iu);
    await expect(stoppedReport.getByTestId("research-source").first()).toBeVisible();
    await expect(page.locator(reportRow)).toHaveCount(3);
  } finally {
    steps.releaseAll();
    await owner.context.close();
    await session.close();
  }
});
