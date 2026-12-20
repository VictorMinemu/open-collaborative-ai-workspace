import { type Browser, expect, type Page, type TestInfo } from "@playwright/test";
import { BASE_URL, openAs, SAM } from "./actors";
import {
  addAgent,
  freshNamedAgent,
  newChat,
  removePersonalAgents,
  startCell,
  updateChat,
  waitAgentMessages,
} from "./agent-section";
import { chmuFixtures } from "./chmu-fixtures";
import { type AgentScenario, browserProfiles, type WebProfile, webCaseKey } from "./chmu-matrix";
import { applyProfile, expectAgentFit, expectAgentFocus, keyboardRoundTrip } from "./chmu-responsive";

export function agentProfiles(project: string) {
  const requested = process.env.OCW_CHMU_PROFILE;
  const profiles = browserProfiles.filter((row) => (project === "mobile") === row.width < 1024);
  if (!requested) return profiles;
  const selected = profiles.filter((row) => requested.split(",").includes(profileName(row)));
  if (!selected.length) throw new Error("The selected project has no matching profile");
  return selected;
}
export const profileName = (row: WebProfile) => [row.width, row.theme, row.motion, row.text].join("-");
/** Only publish coverage from a completed test. The reporter discards all
 * annotations on failure, timeout, retry, or a soft accessibility failure. */
export function observed(info: TestInfo, profile: WebProfile, ...branches: AgentScenario[]) {
  for (const branch of branches)
    info.annotations.push({
      type: "chmu-case",
      description: webCaseKey({ ...profile, branch, surface: "browser" }),
    });
}

export async function startAgentWorld(browser: Browser, info: TestInfo) {
  const f = await chmuFixtures();
  try {
    await removePersonalAgents(f.peer, f.peerId);
    const bot = await freshNamedAgent(f.peer, f.peerId, "Nova", "rose");
    const other = await addAgent(f.peer, "Atlas", "sky");
    for (const agent of [bot, other]) {
      const res = await f.peer.post(`/api/v1/agents/${agent.id}/onboarding`, { data: { action: "skip" } });
      expect(res.ok()).toBe(true);
    }
    const cell = await startCell({ autoReply: true, autoDone: true });
    try {
      const chat = await newChat(f.peer, bot.id, "Outline the launch plan");
      const older = await newChat(f.peer, bot.id, "Archive the launch notes");
      await waitAgentMessages(f.peer, chat);
      await waitAgentMessages(f.peer, older);
      await updateChat(f.peer, chat, { title: "Launch plan", pinned: true });
      await updateChat(f.peer, older, { title: "Launch notes", archived: true });
      const { page, context } = await openAs(browser, SAM, info.project.name);
      page.setDefaultTimeout(12000);
      const list = page.getByTestId("agent-chat-list");
      const go = async (profile: WebProfile, path = `/agent/${bot.id}`) => {
        await page.setViewportSize({ width: profile.width, height: profile.height });
        await page.goto(BASE_URL + path);
        await expect(page.getByTestId("agent-loading")).toHaveCount(0);
        if (path === `/agent/${bot.id}`) {
          await expect(list).toBeVisible();
          if (profile.width >= 768) {
            // The wide list opens its newest chat on the first navigation.
            await expect.poll(() => new URL(page.url()).pathname.startsWith(path + "/c/")).toBe(true);
            await expect(page.getByTestId("composer")).toBeVisible();
          }
        }
        await applyProfile(page, profile);
      };
      return {
        f,
        bot,
        other,
        chat,
        older,
        cell,
        page,
        list,
        go,
        row: (id: string) => list.locator(`[data-chat-id="${id}"]`),
        async close() {
          await context.close();
          await cell.stop();
          await f.close();
        },
      };
    } catch (error) {
      await cell.stop();
      throw error;
    }
  } catch (error) {
    await f.close();
    throw error;
  }
}
export type AgentWorld = Awaited<ReturnType<typeof startAgentWorld>>;
export async function checkAgentList(page: Page) {
  const list = page.getByTestId("agent-chat-list");
  await expectAgentFit(page, list);
  await expectAgentFit(page, page.getByTestId("agent-list-header"));
  const toggle = page.getByTestId("agent-search-toggle");
  await toggle.focus();
  await keyboardRoundTrip(page, toggle);
  await expectAgentFocus(toggle);
}
