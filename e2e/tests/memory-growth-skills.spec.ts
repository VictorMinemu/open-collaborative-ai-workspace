import { expect, test } from "@playwright/test";
import { openAs } from "../support/actors";
import { growthTrace } from "../support/growth-night";
import { growthScreen } from "../support/growth-screens";
import {
  checkUsage,
  comparison,
  exerciseSkill,
  heldDecision,
  improvements,
  readVersions,
  saveImprovement,
  skillRoot,
} from "../support/growth-skill-cases";
import { growthSession, received } from "../support/memory-growth";

// Keep a missing control from occupying the shared browser slot for the entire journey.
test.use({ actionTimeout: 30000 });

// Keep each decision on its own person's real single-use nightly window.
for (const outcome of ["regress", "missing", "incomplete", "stale", "improve"] as const) {
  test(`owner skill feedback and saved examples · ${outcome}`, async ({ browser }) => {
    test.setTimeout(250000);
    const s = await growthSession(`examples-${outcome}`);
    try {
      const { page, context } = await openAs(browser, s.accounts.owner, "desktop");
      try {
        const first = (await growthTrace()).length;
        const { runId, skillId, initial, report, saved } = await exerciseSkill(
          s,
          page,
          outcome === "stale" ? "improve" : outcome,
        );
        const arms =
          outcome === "missing" ? [] : outcome === "incomplete" ? ["baseline"] : ["baseline", "candidate"];
        const trace = (await growthTrace()).slice(first);
        expect(trace.map((t) => t.purpose)).toEqual(["private", ...arms]);
        expect(trace[0]!.signals).toEqual(["w1"]);
        for (const call of trace.slice(1))
          expect(call.signals).toEqual(outcome === "incomplete" ? [] : ["w3"]);
        await checkUsage(s, runId, arms);

        if (outcome === "improve") {
          expect(report.evaluation).toMatchObject({
            status: "complete",
            wins: 1,
            regressions: 0,
            cases: [{ id: saved.examples[0]!.id, baseline: false, candidate: true }],
          });
          await saveImprovement(s, page, report);
          return;
        }
        const panel = await comparison(page, report);
        if (outcome === "stale") {
          const decide = await heldDecision(s, report);
          await expect(panel.getByRole("link", { name: "Open save card" })).toBeVisible();
          await received(
            s.owner.put(`${skillRoot(skillId)}/examples`, {
              data: {
                expectedVersion: saved.revision,
                examples: saved.examples.map((item) => ({ ...item, required: ["changed"] })),
              },
            }),
            "Replace examples while the recommendation is open",
          );
          expect((await decide()).status()).toBeGreaterThanOrEqual(400);
          expect((await s.owner.get(`${skillRoot(skillId)}/improvements/${report.id}`)).status()).toBe(404);
          expect(await improvements(s.owner, skillId)).toMatchObject([{ id: report.id, state: "stale" }]);
          await page.reload();
          await expect(panel).toContainText("Out of date");
        } else {
          expect(report.approvalId).toBeNull();
          expect(report.messageId).toBeNull();
          const result = panel.getByRole("status", { name: "Evaluation result", exact: true });
          if (outcome === "regress") {
            expect(report.evaluation).toMatchObject({
              status: "complete",
              wins: 1,
              regressions: 1,
              cases: [
                { id: saved.examples[0]!.id, baseline: false, candidate: true },
                { id: saved.examples[1]!.id, baseline: true, candidate: false },
              ],
            });
            const table = panel.getByRole("table", { name: "Example results" });
            for (const [index, item] of saved.examples.entries()) {
              const row = table.getByRole("row").filter({ hasText: item.label });
              await expect(row.getByRole("cell")).toHaveText(
                index === 0 ? ["Fail", "Pass"] : ["Pass", "Fail"],
              );
            }
            await expect(panel).toContainText("Wins 1 · Regressions 1");
            await expect(result).toContainText("Regressions");
            await growthScreen(page, "comparison", {
              root: '[data-testid="growth-comparison"]',
              anchor: table,
            });
          } else {
            expect(report.evaluation).toMatchObject({
              status: outcome === "missing" ? "no_examples" : "incomplete",
              cases: [],
              wins: 0,
              regressions: 0,
            });
            await expect(panel.getByRole("table")).toHaveCount(0);
            await expect(result).toContainText(
              outcome === "missing" ? "No examples" : "Comparison incomplete",
            );
          }
        }
        await expect(panel.getByRole("link", { name: "Open save card" })).toHaveCount(0);
        await expect(panel.getByRole("button", { name: "Request review" })).toHaveCount(0);
        expect(await readVersions(s.owner, skillId)).toEqual(initial);
      } finally {
        await context.close();
      }
    } finally {
      await s.close();
    }
  });
}
