import { expect, type Page, test } from "@playwright/test";
import { openAs } from "../support/actors";
import { growthTrace, reviewRootSelector } from "../support/growth-night";
import {
  collection,
  decidePattern,
  expandSuggestion,
  makeSuggestion,
  openSuggestion,
  type PatternKind,
} from "../support/growth-patterns";
import { growthScreen } from "../support/growth-screens";
import { type GrowthSession, growthSession, received } from "../support/memory-growth";

// Keep a missing control from occupying the shared browser slot for the entire journey.
test.use({ actionTimeout: 30000 });

// Distinct owners have independent consent windows and daily admissions. Each
// attempted duplicate uses exactly the second real browser request's client id.
async function scenario(
  browser: Parameters<typeof openAs>[0],
  name: string,
  work: (s: GrowthSession, page: Page) => Promise<void>,
) {
  const s = await growthSession(name);
  try {
    const { context, page } = await openAs(browser, s.accounts.owner, "desktop");
    try {
      const count = (await growthTrace()).length;
      await work(s, page);
      expect((await growthTrace()).slice(count).map((call) => call.purpose)).toEqual(["private"]);
    } finally {
      await context.close();
    }
  } finally {
    await s.close();
  }
}

test.beforeEach(() => {
  test.setTimeout(270000);
});
test("two observations and a retry do not generate a proposal", async ({ browser }) => {
  await scenario(browser, "below", async (s, page) => {
    const { item, scope } = await makeSuggestion(s, page, "skill", 2);
    expect(item).toBeUndefined();
    const history = await openSuggestion(page, scope);
    await expect(history.getByText("Seen in 3 messages")).toHaveCount(0);
    await expect(history.getByRole("link", { name: "Review skill" })).toHaveCount(0);
  });
});

for (const kind of ["skill", "automation"] as const) {
  for (const apply of [false, true]) {
    test(`${kind} on the third observation stays private until the owner ${apply ? "accepts" : "declines"} it`, async ({
      browser,
    }) => {
      await scenario(browser, `${kind}-${apply ? "review" : "decline"}`, async (s, page) => {
        const { item, scope, runId, decide } = await makeSuggestion(s, page, kind);
        const linkName = kind === "skill" ? "Review skill" : "Review schedule";
        const area = await openSuggestion(page, scope);
        // A long account address must truncate inside its own rail, clear of the proposal list.
        const account = page
          .getByRole("complementary", { name: "Workspace navigation" })
          .getByTestId("user-menu");
        await expect(account).toBeVisible();
        const overhang = await account.evaluate(
          (button) =>
            button.getBoundingClientRect().right - button.closest("aside")!.getBoundingClientRect().right,
        );
        expect(overhang, "The account button overlaps Memory").toBeLessThanOrEqual(0);
        const link = area.getByRole("link", { name: linkName });
        const confirm = async () => {
          const history = await expandSuggestion(page);
          await expect(history.getByText("Seen in 3 messages")).toBeVisible();
          await expect(history.getByText(item!.name!, { exact: true })).toBeVisible();
          await expect(history.getByText("Pending", { exact: true })).toBeVisible();
          if (kind === "automation") {
            expect(item?.schedule).toEqual({ cron: "0 9 * * 1", timeZone: "UTC" });
            await expect(history.getByText(/Delivered to your private chat/)).toContainText(
              "The schedule starts only after approval.",
            );
            await expect(history.getByText("Mondays at 9:00 AM · UTC", { exact: true })).toBeVisible();
          }
          await expect(link).toHaveAttribute("href", `/agent/c/${item!.conversationId}?m=${item!.messageId}`);
        };
        if (apply) {
          await growthScreen(page, kind === "skill" ? "skill-suggestion" : "automation-suggestion", {
            root: reviewRootSelector,
            anchor: link,
            ready: confirm,
          });
        }
        await confirm();
        await link.click();
        expect(await collection(s)).toEqual({ skills: [], schedules: [] });
        await decidePattern(page, kind, item!.messageId!, apply);
        expect((await decide()).status()).toBeGreaterThanOrEqual(400);
        const expected = apply ? "applied" : "declined";
        await expect.poll(async () => (await s.detail(runId)).suggestions[0]?.state).toBe(expected);
        expect((await s.detail(runId)).suggestions).toMatchObject([
          { observations: 0, state: expected, approvalId: null, messageId: null },
        ]);
        const { skills, schedules } = await collection(s);
        expect(skills).toHaveLength(apply && kind === "skill" ? 1 : 0);
        expect(schedules).toHaveLength(apply && kind === "automation" ? 1 : 0);
        if (apply && kind === "automation") {
          expect(schedules[0]).toMatchObject({
            target: { kind: "dm" },
            trigger: { schedule: item!.schedule },
            runAs: { id: s.ids.owner },
            lastRun: null,
          });
          expect(schedules[0]?.nextRunAt).toBeTruthy();
        }
        await openSuggestion(page, scope);
        await page.reload();
        const history = await expandSuggestion(page);
        await expect(history.getByText(apply ? "Applied" : "Declined", { exact: true })).toBeVisible();
        await expect(history.getByRole("link", { name: linkName })).toHaveCount(0);
      });
    });
  }
}

for (const change of ["permission", "pause", "expiry"] as const) {
  test(`a pending proposal cannot be applied after ${change === "permission" ? "permission loss" : change === "pause" ? "a pause" : "expiry"}`, async ({
    browser,
  }) => {
    await scenario(browser, `${change}-pattern`, async (s, page) => {
      const kind: PatternKind = change === "permission" ? "automation" : "skill";
      const { scope, revision, runId, decide, item } = await makeSuggestion(s, page, kind);
      const review = await openSuggestion(page, scope);
      const name = kind === "automation" ? "Review schedule" : "Review skill";
      await expect(review.getByRole("link", { name })).toHaveAttribute(
        "href",
        `/agent/c/${item!.conversationId}?m=${item!.messageId}`,
      );
      if (change === "permission") {
        await received(
          s.admin.post("/api/v1/permission-rules", {
            data: {
              scopeUnitId: null,
              subjectKind: "user",
              subjectId: s.ids.owner,
              permission: "automation.create",
              effect: "deny",
            },
          }),
          "Withdraw permission to create schedules",
        );
      } else if (change === "pause") {
        await page.getByRole("button", { name: "Pause reviews", exact: true }).click();
        await expect.poll(async () => (await s.settings()).state).toBe("paused");
      } else {
        await received(
          s.owner.post("/api/v1/test/memory-growth/advance", {
            data: { agentId: s.nova.id, expectedVersion: revision, until: "expiry" },
          }),
          "Advance to the next stored expiration",
        );
      }
      expect((await decide()).status()).toBeGreaterThanOrEqual(400);
      expect(await collection(s)).toEqual({ skills: [], schedules: [] });
      const decisions = (await s.detail(runId)).suggestions;
      if (change !== "permission")
        expect(decisions).toMatchObject([
          {
            id: item!.id,
            state: change === "pause" ? "stale" : "expired",
            messageId: null,
            approvalId: null,
          },
        ]);
      await page.reload();
      const history = await expandSuggestion(page);
      await expect(history.getByRole("link", { name })).toHaveCount(0);
      if (change === "expiry") await expect(history.getByText("Expired", { exact: true })).toBeVisible();
      if (change === "pause") await expect(history.getByText("Out of date", { exact: true })).toBeVisible();
      if (change === "permission") {
        await expect(history.getByText(item!.name!, { exact: true })).toHaveCount(0);
        expect(decisions.every((d) => !d.approvalId && !d.messageId)).toBe(true);
      }
    });
  });
}
