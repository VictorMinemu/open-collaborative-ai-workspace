import { expect, test } from "@playwright/test";
import { CreatePersonalBotResponse } from "../../packages/contracts/src/agent";
import { BASE_URL, openAs, SAM } from "./actors";
import { removePersonalAgents, startCell } from "./agent-section";
import { agentProfiles, observed, profileName, startAgentWorld } from "./chmu-agent-world";
import { chmuFixtures } from "./chmu-fixtures";
import { applyProfile, expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";

export function setupScenarios() {
  test("create a personal agent, decline the interview and leave an empty chat", async ({
    browser,
  }, info) => {
    const f = await chmuFixtures();
    const cell = await startCell({ autoReply: true, autoDone: true });
    const { page, context } = await openAs(browser, SAM, info.project.name);
    page.setDefaultTimeout(15000);
    try {
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          await removePersonalAgents(f.peer, f.peerId);
          await page.setViewportSize({ width: profile.width, height: profile.height });
          await page.goto(BASE_URL + "/agent");
          const empty = page.getByTestId("agent-empty");
          await expect(empty).toHaveAttribute("data-case", "create");
          await applyProfile(page, profile);
          const create = empty.getByTestId("onboarding-start");
          await create.focus();
          await keyboardRoundTrip(page, create);
          await expectAgentFit(page, empty);
          const created = page.waitForResponse(
            (r) => r.url().endsWith("/api/v1/agents/personal") && r.request().method() === "POST",
          );
          await create.press("Enter");
          const result = await created;
          expect(result.ok()).toBe(true);
          const { agent, dmId } = CreatePersonalBotResponse.parse(await result.json());
          // Phase 35 (D-05): the create opens the onboarding stage; its Exit, by keyboard, lands in the first chat.
          await expect(page).toHaveURL(BASE_URL + "/agent/" + agent.id + "/welcome");
          // The loading frame's top bar is replaced once the interview is read (focus held there would be lost), so
          // the keyboard reaches Exit after the stage settles, as a person would.
          await expect(page.getByTestId("onboarding-stage")).not.toHaveAttribute("data-state", "loading");
          const exit = page.getByTestId("stage-exit");
          await exit.focus();
          await exit.press("Enter");
          await expect(page).toHaveURL(BASE_URL + "/agent/" + agent.id + "/c/" + dmId);

          await expect(page.getByTestId("agent-chat-title")).toHaveText("First chat");
          const interview = page.getByTestId("interview-strip");
          await expectAgentFit(page, interview);
          const skip = interview.getByTestId("interview-skip");
          await skip.focus();
          await keyboardRoundTrip(page, skip);
          await skip.press("Enter");
          await expect(interview).toHaveCount(0);
          await expectAgentFocus(page.getByTestId("composer"));
          observed(info, profile, "no-agent", "interview");
          const narrow = profile.width < 768;
          if (narrow) await page.getByTestId("agent-back").click();
          const launch = page.getByTestId("agent-new-chat");
          if (profile.width < 640) {
            // The interview notice may still be on screen. The user must
            // be able to tap New chat without waiting for it to disappear.
            await expect(launch).toBeVisible();
            await expect
              .poll(
                () =>
                  launch.evaluate((el) => {
                    const box = el.getBoundingClientRect();
                    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
                    return !!hit?.closest("[data-sonner-toast]");
                  }),
                { timeout: 2200 },
              )
              .toBe(false);
          }
          await launch.press("Enter");
          const view = page.getByTestId("agent-new-chat-screen");
          const draft = view.getByTestId("composer");
          await expectAgentFit(page, view);
          await draft.fill("Short private draft");
          await draft.clear();
          await expect(view.getByTestId("composer-send")).toBeDisabled();
          if (narrow) {
            const back = view.getByTestId("agent-back");
            await back.focus();
            await keyboardRoundTrip(page, back);
            await expectAgentFocus(back);
            await back.click();
            await expectAgentFocus(launch);
          } else {
            await launch.focus();
            await keyboardRoundTrip(page, launch);
          }
          observed(info, profile, "empty");
        });
    } finally {
      await context.close();
      await cell.stop();
      await f.close();
    }
  });

  test("open the import selector, review a pasted draft and leave without submission", async ({
    browser,
  }, info) => {
    const w = await startAgentWorld(browser, info);
    const { page, go } = w;
    const trigger = page.getByTestId("agent-switcher");
    const menu = page.getByTestId("agent-switcher-menu");
    const panel = page.getByTestId("agent-page");
    try {
      for (const profile of agentProfiles(info.project.name))
        await test.step(profileName(profile), async () => {
          await go(profile);
          await trigger.click();
          await menu.getByTestId("agent-menu-import").click();
          await expect(panel).toHaveAttribute("data-page", "import");
          await expect(panel.getByTestId("import-source")).toHaveCount(4);
          await expectAgentFit(page, panel);
          const paste = panel.locator('[data-testid="import-source"][data-source="paste"]');
          await paste.getByRole("radio").press("Space");
          const editor = panel.getByTestId("import-paste").locator("textarea");
          const review = panel.getByTestId("import-paste-preview");
          await expect(review).toBeDisabled();
          await editor.fill("I prefer short task updates.");
          await expect(review).toBeEnabled();
          await editor.clear();
          await expect(review).toBeDisabled();
          await expectAgentFit(page, panel);
          if (profile.width < 768) {
            const back = panel.getByTestId("agent-page-back");
            await back.click();
            await expect(paste).toBeVisible();
            await back.click();
          }
          await trigger.click();
          await expect(menu.getByTestId("agent-menu-import")).toBeVisible();
          await page.keyboard.press("Escape");
          await expectAgentFocus(trigger);
          observed(info, profile, "import");
        });
    } finally {
      await w.close();
    }
  });
}
