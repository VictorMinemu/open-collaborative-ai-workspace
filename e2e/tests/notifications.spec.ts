import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import { Id } from "../../packages/contracts/src/common";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { WorkSession, WorkSessionDetail } from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, userIdOf } from "../support/actors";
import { installNotificationRecorder } from "../support/agent-dock";
import { freshChannel, messageRow, postAs } from "../support/chat";
import { startFakeDevice } from "../support/work-zone-device";
import { createTeamProject, linkRepo, removeTeamProject } from "../support/work-zone-projects";
import { ADMIN, shot } from "./env";

/**
 * CHAT-08 (04-09): notifications. A mention lands in the member's Mentions view live (the sidebar badge counts it),
 * opening it jumps to the message and marks it read. Each Playwright project uses its own colleague so the counts
 * of one project never leak into the other (both share one stack).
 */

const RECIPIENT: Record<string, Actor> = {
  desktop: { name: "Nadia Desk", email: "nadia@ocw.test", password: "nadia-e2e-password-123" },
  mobile: { name: "Milo Phone", email: "milo@ocw.test", password: "milo-e2e-password-123" },
};
const handleOf = (a: Actor) => a.email.split("@")[0] as string;

async function bothThemes(page: Page, name: string) {
  await shot(page, name);
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, `${name}-dark`);
  await page.emulateMedia({ colorScheme: "light" });
}

/** The views: rows on desktop, the segmented row inside the navigation drawer on phones. */
async function openViews(page: Page, mobile: boolean): Promise<Locator> {
  if (mobile) await page.getByTestId("mobile-nav-trigger").click();
  const views = page.getByTestId(mobile ? "views-segmented" : "views-list").filter({ visible: true });
  await expect(views).toBeVisible();
  return views;
}

async function readAll(api: APIRequestContext) {
  expect((await api.post("/api/v1/notifications/read", { data: { all: true } })).ok()).toBe(true);
}

// The signed fixture must leave no automatic traces. Keep the explicit synthetic review shots.
test.use({ trace: "off", screenshot: "off", video: "off" });
test.describe.configure({ mode: "serial" });

test("a mention reaches the Mentions view live; opening it jumps to the message and reads it", async ({
  browser,
}, info) => {
  test.setTimeout(150_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const size = mobile ? "390" : "1440";
  const who = RECIPIENT[project] ?? (RECIPIENT.desktop as Actor);
  const handle = handleOf(who);

  const admin = await apiAs(ADMIN);
  await ensureMember(admin, who, "developer");
  const api = await apiAs(who);
  await readAll(api);
  const channel = await freshChannel(admin, [], "launch");

  const me = await openAs(browser, who, project);
  const { page } = me;
  let views = await openViews(page, mobile);
  const mentionsLink = views.getByTestId("view-mentions");
  await expect(mentionsLink).toBeVisible();
  await expect(mentionsLink.getByTestId("view-count")).toHaveCount(0);
  await expect(views.locator("a")).toHaveText([/All/, /Mentions/, /Threads/, /AI Chats/, /Saved/]);
  if (mobile) await page.keyboard.press("Escape");

  // ---- the admin mentions the member in a channel they have not joined: the badge counts it within 5 s
  const msg = await postAs(
    admin,
    channel.id,
    `Can you review the launch plan, @${handle}? It is due **Friday**.`,
  );
  views = await openViews(page, mobile);
  await expect(views.getByTestId("view-mentions").getByTestId("view-count")).toHaveText("1", {
    timeout: 5_000,
  });

  // A thread reply that mentions them too (a second, richer row for the review captures).
  const root = await postAs(admin, channel.id, "Release checklist");
  await postAs(admin, channel.id, `@${handle} can you own the changelog?`, { threadRootId: root.id });
  await expect(views.getByTestId("view-mentions").getByTestId("view-count")).toHaveText("2", {
    timeout: 5_000,
  });

  // ---- the Mentions view lists them, newest first: actor, kind, conversation, snippet with a mention chip
  await views.getByTestId("view-mentions").click();
  await expect(page).toHaveURL(/\/chat\/mentions$/);
  const inbox = page.getByTestId("inbox");
  await expect(inbox).toBeVisible();
  const item = inbox.locator(`[data-testid="inbox-item"][data-message-id="${msg.id}"]`);
  await expect(item).toBeVisible();
  await expect(item).toHaveAttribute("data-unread", "true");
  await expect(item.getByTestId("inbox-actor")).toHaveText(ADMIN.name);
  await expect(item).toContainText("mentioned you");
  await expect(item.getByTestId("inbox-conversation")).toHaveText(channel.name);
  await expect(item.getByTestId("inbox-snippet")).toContainText("Can you review the launch plan");
  await expect(item.getByTestId("inbox-snippet").getByTestId("mention")).toHaveText(`@${handle}`);
  await expect(inbox.getByTestId("inbox-item").first()).toContainText("changelog");
  await bothThemes(page, `inbox-${size}`);

  // ---- opening it lands on the message, highlighted, and reads it
  await item.click();
  await expect(page).toHaveURL(new RegExp(`/chat/${channel.id}\\?m=${msg.id}`));
  const target = messageRow(page, msg.id);
  await expect(target).toBeVisible();
  await expect(target).toHaveAttribute("data-highlighted", "true");
  views = await openViews(page, mobile);
  await expect(views.getByTestId("view-mentions").getByTestId("view-count")).toHaveText("1");

  // ---- "Mark all read" clears the rest
  await views.getByTestId("view-mentions").click();
  await page.getByTestId("inbox-mark-all").click();
  await expect(page.getByTestId("inbox-item").first()).not.toHaveAttribute("data-unread", "true");
  views = await openViews(page, mobile);
  await expect(views.getByTestId("view-mentions").getByTestId("view-count")).toHaveCount(0);

  await me.context.close();
  await api.dispose();
  await admin.dispose();
});

/** Twenty-odd colleagues for the member-count warning (created once; both projects share the stack). */
async function crowd(admin: APIRequestContext, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= n; i++) {
    const tag = String(i).padStart(2, "0");
    ids.push(
      await ensureMember(
        admin,
        { name: `Crowd Member ${tag}`, email: `crowd-${tag}@ocw.test`, password: "crowd-e2e-password-123" },
        "developer",
      ),
    );
  }
  return ids;
}

test("@channel and @here: autocomplete, a confirmation above 20 members, a special chip and a notification", async ({
  browser,
}, info) => {
  test.setTimeout(180_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  const size = mobile ? "390" : "1440";
  const who = RECIPIENT[project] ?? (RECIPIENT.desktop as Actor);

  const admin = await apiAs(ADMIN);
  const whoId = await ensureMember(admin, who, "developer");
  const api = await apiAs(who);
  const channel = await freshChannel(admin, [api], "all-hands");
  for (const id of await crowd(admin, 20)) {
    const res = await admin.post(`/api/v1/channels/${channel.id}/members`, { data: { kind: "user", id } });
    expect(res.ok(), `add ${id}: ${res.status()}`).toBe(true);
  }
  expect(whoId).toBeTruthy();

  const a = await openAs(browser, ADMIN, project);
  await a.page.goto(`/chat/${channel.id}`);
  const composer = a.page.getByTestId("composer");
  await expect(composer).toBeVisible();

  // ---- "@" offers @channel and @here with what they do
  await composer.click();
  await composer.pressSequentially("@");
  const suggestions = a.page.getByTestId("mention-suggestions");
  await expect(suggestions).toBeVisible();
  const channelOpt = suggestions.locator('[data-testid="mention-option-special"][data-handle="channel"]');
  const hereOpt = suggestions.locator('[data-testid="mention-option-special"][data-handle="here"]');
  await expect(channelOpt).toContainText("Notify everyone in this channel");
  await expect(hereOpt).toContainText("Notify everyone online now");
  await shot(a.page, `composer-special-mentions-${size}`);
  // Typing narrows to the broadcast, shown first.
  await composer.pressSequentially("ch");
  await expect(suggestions.getByRole("option").first()).toHaveAttribute("data-handle", "channel");
  await channelOpt.click();
  await expect(composer).toHaveValue("@channel ");

  // ---- more than 20 members: sending asks first
  const text = `the release is live (${project})`;
  await composer.pressSequentially(text);
  await composer.press("Enter");
  const confirm = a.page.getByTestId("mention-all-confirm");
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText(/Notify 2\d people\?/);
  await bothThemes(a.page, `mention-all-confirm-${size}`);
  await confirm.getByTestId("mention-all-send").click();
  await expect(confirm).toBeHidden();

  // ---- the message shows @channel as a special chip; the member gets a `channel` notification
  const row = a.page.getByTestId("message").filter({ hasText: text }).last();
  await expect(row.getByTestId("mention-all")).toHaveText("@channel");
  await expect
    .poll(
      async () => {
        const list = (await (await api.get("/api/v1/notifications?filter=mentions")).json()) as {
          items: Array<{ kind: string; conversation: { id: string } }>;
        };
        return list.items.find((n) => n.conversation.id === channel.id)?.kind ?? null;
      },
      { timeout: 5_000 },
    )
    .toBe("channel");

  // ---- a second broadcast within the minute is refused, and says why
  await composer.pressSequentially("@here again");
  await composer.press("Enter");
  await expect(confirm).toBeVisible();
  await confirm.getByTestId("mention-all-send").click();
  await expect(a.page.getByText(/at most one @channel or @here per minute/i).first()).toBeVisible();

  await a.context.close();
  await api.dispose();
  await admin.dispose();
});

test.describe("Work Zone in a web tab", () => {
  test("a followed mention reaches Notices without a desktop popup and chat still alerts", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const project = info.project.name;
    const who = RECIPIENT[project] ?? (RECIPIENT.desktop as Actor);
    const tag = `${project}-${Date.now().toString(36)}`;
    const admin = await apiAs(ADMIN);
    const cleanup: (() => Promise<unknown>)[] = [() => admin.dispose()];
    try {
      const owner = await userIdOf(admin);
      const reader = await ensureMember(admin, who, "developer");
      const api = await apiAs(who);
      cleanup.push(() => api.dispose());
      const prefs = await api.put("/api/v1/notification-prefs", {
        data: { dndUntil: null, desktopEnabled: true, webEnabled: true, defaultLevel: "mentions" },
      });
      expect(prefs.ok()).toBe(true);
      const channel = await freshChannel(admin, [api], "alerts");
      const device = await startFakeDevice(admin, { name: `Alerts ${tag}`, projectName: `alerts-${tag}` });
      cleanup.push(() => device.stop({ requireRevoke: true }));
      const team = await createTeamProject(admin, { name: `Alerts ${tag}`, members: [{ userId: reader }] });
      cleanup.push(() => removeTeamProject(admin, team));
      await linkRepo(admin, team.unitId, device.projectId);
      for (const permission of [G.FULL_CONTROL, G.COMMENT]) {
        const result = await admin.post("/api/v1/permission-rules", {
          data: {
            effect: "allow",
            permission,
            subjectKind: "user",
            subjectId: owner,
            scopeUnitId: team.unitId,
          },
        });
        expect(result.status()).toBe(200);
        const id = Id.parse((await result.json()).id);
        cleanup.push(async () =>
          expect((await admin.delete(`/api/v1/permission-rules/${id}`)).ok()).toBe(true),
        );
      }
      const created = await admin.post("/api/v1/work-sessions", {
        data: {
          projectId: device.projectId,
          runtime: "claude-code",
          permissionMode: "plan",
          visibility: { kind: "project" },
        },
      });
      expect(created.status()).toBe(200);
      const id = WorkSession.parse(await created.json()).id;
      const path = `/api/v1/work-sessions/${id}`;
      cleanup.push(async () => expect((await admin.post(`${path}/archive`, { data: {} })).ok()).toBe(true));
      await expect
        .poll(
          async () => {
            const response = await api.get(path);
            expect(response.status()).toBe(200);
            return WorkSessionDetail.parse(await response.json()).session.status;
          },
          { timeout: 20_000 },
        )
        .toBe("idle");
      expect((await api.put(`${path}/follow`)).status()).toBe(200);
      cleanup.push(async () => expect((await api.delete(`${path}/follow`)).ok()).toBe(true));

      const { page, context } = await openAs(browser, who, project);
      cleanup.push(() => context.close());
      await context.addInitScript(installNotificationRecorder);
      let desktopReads = 0;
      page.on("request", (request) => {
        if (new URL(request.url()).searchParams.has("workAlert")) desktopReads++;
      });
      await page.goto(`${BASE_URL}/agent/notices`);
      await expect(page.getByTestId("agent-page")).toHaveAttribute("data-page", "notices");
      await expect(
        page.getByTestId("notice-row").first().or(page.getByTestId("notices-empty")),
      ).toBeVisible();
      const reply = await admin.post(`${path}/comments`, {
        data: { operationId: randomUUID(), text: "Review the sample", mentionUserIds: [reader] },
      });
      expect(reply.status()).toBe(200);
      const selector = '[data-testid="notice-row"][data-kind="work_session.follow"]';
      const link = page.locator(selector).locator(`a[href="/work-zone/${id}"]`).first();
      await expect(link).toBeVisible({ timeout: 15_000 });
      await expect(link).toContainText("A session you follow has an update");
      const count = () => page.evaluate(() => window.__notes.length);
      expect(await count()).toBe(0);
      const text = `@${handleOf(who)} check the sample`;
      await postAs(admin, channel.id, text);
      await expect.poll(count, { timeout: 15_000 }).toBe(1);
      expect(await page.evaluate((expected) => window.__notes[0]?.body === expected, text)).toBe(true);
      await expectNoSeriousA11y(page, selector);

      const viewport = page.viewportSize()!;
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await expect
          .poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
          .toBe(colorScheme === "dark");
        for (const [size, scale] of [
          [{ width: 320, height: 844 }, 100],
          [viewport, 200],
        ] as const) {
          await page.setViewportSize(size);
          await page.evaluate((n) => {
            document.documentElement.style.fontSize = `${n}%`;
          }, scale);
          await expect(link).toBeVisible();
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
          ).toBeLessThanOrEqual(1);
        }
      }
      await page.evaluate(() => {
        document.documentElement.style.removeProperty("font-size");
      });
      expect(await count()).toBe(1);
      expect(await page.evaluate(() => window.__permissionRequests)).toBe(0);
      expect(desktopReads).toBe(0);
      if (project === "mobile") await link.tap();
      else {
        await link.focus();
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        await expect(link).toBeFocused();
        expect(await link.evaluate((element) => element.matches(":focus-visible"))).toBe(true);
        await page.keyboard.press("Enter");
      }
      await expect(page).toHaveURL(`${BASE_URL}/work-zone/${id}`);
    } finally {
      let failures = 0;
      for (const step of cleanup.reverse())
        await step().catch(() => {
          failures++;
        });
      expect.soft(failures).toBe(0);
    }
  });
});
