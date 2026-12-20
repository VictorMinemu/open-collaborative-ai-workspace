import { type Browser, expect, type Page, test } from "@playwright/test";
import { BASE_URL, openAs } from "../support/actors";
import { growthTrace } from "../support/growth-night";
import { growthScreen } from "../support/growth-screens";
import {
  draft,
  feedbackText,
  heldDecision,
  improvements,
  readVersions,
  saveExamples,
  saveImprovement,
  teamFeedback,
} from "../support/growth-skill-cases";
import {
  competingChange,
  completedReport,
  openWork,
  requestPublication,
  reviewDetails,
  sessionDetail,
  sessionPath,
  skillDetails,
  stopWork,
  submitWorkFeedback,
  teamComparison,
  teamCorrection,
  teamProcedure,
} from "../support/growth-work-cases";
import { type GrowthSession, growthSession, received } from "../support/memory-growth";
import { seedPersonalSkill } from "../support/skills";
import { startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

// Keep a missing control from occupying the shared browser slot for the entire journey.
test.use({ actionTimeout: 30000 });

async function session(
  browser: Browser,
  scene: string,
  work: (s: GrowthSession, page: Page) => Promise<void>,
) {
  const s = await growthSession(`work-${scene}`);
  try {
    const owner = await openAs(browser, s.accounts.owner, "desktop");
    try {
      await work(s, owner.page);
    } finally {
      await owner.context.close();
    }
  } finally {
    await s.close();
  }
}
test.beforeEach(() => {
  test.setTimeout(320000);
});

for (const outcome of ["save", "archive", "reopen"] as const) {
  test(`Work Zone uses an acknowledged version and the real session end · ${outcome}`, async ({
    browser,
  }) => {
    await session(browser, outcome, async (s, page) => {
      const { skillId } = await seedPersonalSkill(s.owner, draft("release-notes"));
      const [first] = await readVersions(s.owner, skillId);
      if (!first) throw Error("Missing the initial version");
      await saveExamples(page, s.owner, skillId, "improve");
      await s.enroll({ memory: false, skills: true, completions: true });
      const preferences = await received(
        s.owner.get("/api/v1/me/preferences"),
        "Check independent summary consent",
      );
      expect(await preferences.json()).toMatchObject({ autoProposeSessionSummaries: false });
      const from = (await growthTrace()).length;
      const device = await startFakeDevice(s.owner, {
        name: "Jordan’s laptop",
        projectName: `releases-${outcome}`,
      });
      try {
        const id = await openWork(s, page, device, skillId, first.id);
        await submitWorkFeedback(s, page, id, first.id, outcome === "save");
        expect((await s.settings()).latest).toBeNull();
        expect(await improvements(s.owner, skillId)).toHaveLength(0);
        expect((await growthTrace()).slice(from)).toEqual([]);
        if (outcome === "archive") {
          await received(
            s.owner.post(`${sessionPath(id)}/archive`, { data: {} }),
            "Archive the isolated session",
          );
          await expect.poll(async () => (await sessionDetail(s, id)).session.status).toBe("archived");
          await device.shutdown();
          const empty = await s.finished(await s.tick());
          expect(empty.calls).toBe(0);
          expect((await growthTrace()).slice(from)).toEqual([]);
          expect(await improvements(s.owner, skillId)).toHaveLength(0);
          return;
        }
        await stopWork(s, device, id);
        const report = await completedReport(s, skillId);
        expect(report.baseVersionId).toBe(first.id);
        expect(await readVersions(s.owner, skillId)).toEqual([first]);
        const calls = (await growthTrace()).slice(from);
        expect(calls.map((t) => [t.purpose, t.signals])).toEqual([
          ["completion", ["w1"]],
          ["baseline", ["w3"]],
          ["candidate", ["w3"]],
        ]);
        if (outcome === "save") {
          await saveImprovement(s, page, report);
        } else {
          const reuse = await heldDecision(s, report);
          await device.restart();
          await received(
            s.owner.post(`${sessionPath(id)}/prompts`, {
              data: { operationId: crypto.randomUUID(), body: "Read the approved changes." },
            }),
            "Reopen the session without new feedback",
          );
          await expect
            .poll(
              async () => {
                const current = await sessionDetail(s, id);
                return (
                  current.session.status === "idle" &&
                  current.prompts.filter((p) => p.status === "completed").length === 2
                );
              },
              { timeout: 45000 },
            )
            .toBe(true);
          expect((await reuse()).status()).toBeGreaterThanOrEqual(400);
          expect(await readVersions(s.owner, skillId)).toEqual([first]);
          await stopWork(s, device, id);
        }
        // A second trigger must not bill a reused correction or turn it into a second card.
        const later = await s.finished(await s.tick());
        expect(later.calls).toBe(0);
        expect((await growthTrace()).slice(from)).toEqual(calls);
        expect(await improvements(s.owner, skillId)).toHaveLength(1);
      } finally {
        await device.stop();
      }
    });
  });
}

for (const outcome of ["publish", "revoked", "candidate", "role"] as const) {
  test(`independent review of the channel procedure · ${outcome}`, async ({ browser }) => {
    await session(browser, outcome, async (s, page) => {
      const team = await teamProcedure(s, page, outcome);
      if (outcome === "publish") {
        await received(
          s.owner.put("/api/v1/me/preferences", { data: { autoProposeSessionSummaries: true } }),
          "Enable session summaries only",
        );
        expect((await s.settings()).completions).toBe(false);
        const first = (await growthTrace()).length;
        const device = await startFakeDevice(s.owner, {
          name: "Jordan’s laptop",
          projectName: "team-preview",
        });
        try {
          const id = await openWork(s, page, device, team.skillId, team.base.id);
          await submitWorkFeedback(s, page, id, team.base.id);
          await stopWork(s, device, id);
          expect((await growthTrace()).slice(first)).toEqual([]);
          expect((await s.settings()).latest).toBeNull();
          await teamCorrection(s, page, team);
          await stageTeam(browser, s, team, outcome);
          expect(
            (await growthTrace())
              .slice(first)
              .some((t) => t.purpose === "completion" || t.signals.includes("w1")),
          ).toBe(false);
        } finally {
          await device.stop();
        }
      } else {
        await teamCorrection(s, page, team);
        await stageTeam(browser, s, team, outcome);
      }
    });
  });
}
async function stageTeam(
  browser: Browser,
  s: GrowthSession,
  team: Awaited<ReturnType<typeof teamProcedure>>,
  outcome: "publish" | "revoked" | "candidate" | "role",
) {
  const pending = await teamComparison(s, team);
  const { skillId, base } = team;
  if (outcome === "candidate") {
    await competingChange(s, skillId);
    expect((await pending.request(s.reviewer)).status()).toBeGreaterThanOrEqual(400);
    const versions = await readVersions(s.owner, skillId);
    expect(versions).toHaveLength(2);
    expect(versions[0]!.manifestSha256).not.toBe(pending.report.candidateHash);
    expect((await skillDetails(s.owner, skillId)).stable?.seq).toBe(base.seq);
    return;
  }
  const lead = await openAs(browser, s.accounts.reviewer, "desktop");
  let held: Awaited<ReturnType<typeof requestPublication>>;
  try {
    held = await requestPublication(s, lead.page, team, pending);
  } finally {
    await lead.context.close();
  }
  const { approve, reviewId, staged } = held;
  if (outcome === "revoked" || outcome === "role") {
    await received(
      s.admin.delete(
        outcome === "revoked"
          ? `/api/v1/channels/${team.channelId}/members/user/${s.ids.owner}`
          : `/api/v1/units/${team.unitId}/members/${s.ids.reviewer}`,
      ),
      "Withdraw the source reader or the maintainer",
    );
    expect((await s.admin.get(`/api/v1/skill-reviews/${reviewId}`)).status()).toBe(404);
    expect((await approve(s.admin)).status()).toBeGreaterThanOrEqual(400);
    expect((await skillDetails(s.owner, skillId)).stable?.seq).toBe(base.seq);
    return;
  }
  const reviewer = await openAs(browser, ADMIN, "desktop");
  try {
    const page = reviewer.page;
    await page.goto(`${BASE_URL}/skills/${skillId}?review=${reviewId}`);
    const sheet = page.getByTestId("skill-review-sheet");
    await expect(sheet.getByRole("table", { name: "Example results" })).toBeVisible({ timeout: 30000 });
    await expect(sheet).toContainText("Wins 1 · Regressions 0");
    await expect(sheet).toContainText("Existing pins stay in place.");
    await expect(sheet).not.toContainText(feedbackText);
    await expect(sheet).not.toContainText(teamFeedback);
    const changes = sheet.getByRole("list", { name: "Changed files" });
    await expect(changes).toContainText("SKILL.md");
    const diff = sheet.getByTestId("memory-diff");
    await expect(diff).toHaveAttribute(
      "aria-label",
      `Changes in SKILL.md from ${staged.baseVersion} to ${staged.candidateVersion}`,
    );
    const approveButton = sheet.getByTestId("skill-review-approve");
    await approveButton.focus();
    await growthScreen(page, "reviewer", {
      root: '[data-testid="skill-review-sheet"]',
      anchor: diff,
      ready: async () => {
        await expect(approveButton).toBeEnabled();
        await expect(diff).toContainText("Lead with Done.", { timeout: 30000 });
        await diff.scrollIntoViewIfNeeded();
        await expect(diff).toBeInViewport({ ratio: 1 });
        await expect(approveButton).toBeInViewport({ ratio: 1 });
      },
    });
    const verdict = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === `/api/v1/skill-reviews/${reviewId}/decision`,
    );
    await approveButton.click();
    const response = await verdict;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toMatchObject({
      manifestSha: staged.candidateHash,
      outcome: "approve",
    });
    await page.reload();
    expect((await reviewDetails(s.admin, reviewId)).status).toBe("approved");
    expect((await approve(s.admin)).status()).toBeGreaterThanOrEqual(400);
    expect(await readVersions(s.admin, skillId)).toMatchObject([
      { seq: base.seq + 1, manifestSha256: staged.candidateHash, labels: expect.arrayContaining(["stable"]) },
      { seq: base.seq, manifestSha256: staged.baseHash },
    ]);
    const ownerView = await skillDetails(s.owner, skillId);
    expect(ownerView).toMatchObject({
      candidate: null,
      stable: { seq: base.seq + 1 },
      viewer: { pinnedVersion: { seq: base.seq } },
      running: { seq: base.seq },
    });
    await page.goto(`${BASE_URL}/skills/${skillId}`);
    await expect(page.getByText("Lead with Done.", { exact: false }).first()).toBeVisible();
  } finally {
    await reviewer.context.close();
  }
}
