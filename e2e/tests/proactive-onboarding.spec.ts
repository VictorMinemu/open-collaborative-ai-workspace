import { expect, type Page, type Route, test } from "@playwright/test";
import { CreatePersonalBotResponse } from "../../packages/contracts/src/agent";
import { BASE_URL, openAs, SAM } from "../support/actors";
import { freshPersonalAgent, removePersonalAgents, reviewScreen, samApi } from "../support/agent-section";

/**
 * Phase 33 (D-01, PON-07; UI-SPEC § 1, § 2.3): the onboarding hero on `/agent` as a person uses it, in the desktop and
 * mobile projects. With no personal agent the Agent pane is a fog stage and Today shows the hero: one tap on "Set up
 * my Alter" creates exactly one agent with no confirmation and opens its onboarding stage at `/agent/<id>/welcome`
 * with no "is ready" toast (phase 35, D-05), whose Exit goes to Team chat (`/chat`, D-17) while the interview
 * conversation stays reachable at its own URL as "First chat"; "Not now" collapses
 * the hero and survives a reload; reduced motion stops the fog; the copy follows a Spanish browser; a refused create
 * switches to the cap sentence with the fog stopped; a network failure is an alert and the action stays usable; and
 * once the person has an agent there is no hero and no fog. The typed "Create my agent" path keeps its confirmation
 * (agent-section.spec.ts). Each settled screen goes through `reviewScreen` (axe, names, sideways scroll, 44 px targets
 * below 1024, light and dark) and is saved as a `0033-*` review screenshot when the run asks for them.
 */

test.describe.configure({ mode: "serial" });

/** The create call the hero makes. */
const CREATE = "/api/v1/agents/personal";
const isCreate = (url: URL) => url.pathname === CREATE;

/** The "is ready" toast phase 33 showed after the create; phase 35 removed it (the stage opens instead, D-05). */
const REMOVED_READY_TOAST = / is ready\. Let's start in the chat\.$/;
const STAGE_URL = /\/agent\/[0-9a-f-]{36}\/welcome$/;
const CAP = "Your organization has reached its limit of personal agents. Ask an admin to raise it.";
const OFFLINE = "You're offline. Try again when you're back online.";

const heroOf = (page: Page) => page.getByTestId("agent-empty").getByTestId("onboarding-hero");
const heroFog = (page: Page) =>
  page.getByTestId("agent-empty").locator('[data-testid="fog-background"][data-variant="hero"]');

/**
 * Holds (or releases) the fog's drift so a motion-on screenshot is one deterministic frame (UI-SPEC § Accessibility
 * and verification). Only the DOM attribute changes; React keeps it until the fog's own props change.
 */
async function holdFog(page: Page, held: boolean): Promise<void> {
  await page.locator('[data-testid="fog-background"]').evaluateAll((els, off) => {
    for (const el of els) el.setAttribute("data-motion", off ? "off" : "on");
  }, held);
}

/** The hero's review screen with the fog held still, then drifting again. */
async function reviewHero(page: Page, name: string): Promise<void> {
  await holdFog(page, true);
  await reviewScreen(page, name);
  await holdFog(page, false);
}

/** Answers the hero's create call (POST only; every other method goes through). */
async function routeCreate(page: Page, answer: (route: Route) => Promise<void>): Promise<void> {
  await page.route(isCreate, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await answer(route);
  });
}

/** Sam with no personal agent, signed in, on `/agent` with the full hero in its `create` case. */
async function openHero(browser: Parameters<typeof openAs>[0], project: string, init?: () => void) {
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  const sam = await openAs(browser, SAM, project);
  if (init) await sam.page.addInitScript(init);
  await sam.page.goto(`${BASE_URL}/agent`);
  await expect(sam.page.getByTestId("agent-empty")).toHaveAttribute("data-case", "create");
  return { api, samId, ...sam };
}

test("one tap on Set up my Alter creates one agent with no confirmation, opens its stage, and Exit goes to Team chat", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const sam = await openHero(browser, info.project.name);
  try {
    const { page } = sam;
    const hero = heroOf(page);
    await expect(hero).toHaveAttribute("data-case", "create");
    await expect(heroFog(page)).toHaveAttribute("data-motion", "on");
    await expect(hero.getByTestId("onboarding-start")).toHaveText(/Set up my Alter/);
    await expect(hero.getByTestId("onboarding-later")).toHaveText("Not now");
    await reviewHero(page, "0033-hero");

    const viewport = page.viewportSize();
    if (info.project.name === "desktop") {
      await page.setViewportSize({ width: 768, height: 1024 });
      await expect(hero.getByTestId("onboarding-start")).toBeVisible();
      await reviewHero(page, "0033-hero-768");
    }
    await page.setViewportSize({ width: 360, height: 640 });
    await expect(hero.getByTestId("onboarding-start")).toBeVisible();
    await reviewHero(page, "0033-hero-360");
    if (viewport) await page.setViewportSize(viewport);

    // ---- One press: exactly one create call, no typed confirmation, no "is ready" toast, the agent's stage
    let creates = 0;
    page.on("request", (r) => {
      if (r.method() === "POST" && isCreate(new URL(r.url()))) creates++;
    });
    const created = page.waitForResponse(
      (r) => r.request().method() === "POST" && isCreate(new URL(r.url())),
    );
    await hero.getByTestId("onboarding-start").click();
    const createRes = await created;
    expect(createRes.ok(), `the hero's create: ${createRes.status()}`).toBe(true);
    const { agent, dmId } = CreatePersonalBotResponse.parse(await createRes.json());
    await expect(page).toHaveURL(STAGE_URL, { timeout: 15_000 });
    expect(new URL(page.url()).pathname).toBe(`/agent/${agent.id}/welcome`);
    await expect(page.getByTestId("onboarding-stage")).toBeVisible();
    await expect(page.getByText(REMOVED_READY_TOAST)).toHaveCount(0);
    await expect(page.getByText(/Shall I create it/)).toHaveCount(0);

    // ---- Exit: Team chat (D-17); the interview conversation is still the agent's first chat, at its own URL
    await page.getByTestId("stage-exit").click();
    await expect(page).toHaveURL(`${BASE_URL}/chat`, { timeout: 15_000 });
    await expect(page.getByText(REMOVED_READY_TOAST)).toHaveCount(0);
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${dmId}`);
    await expect(page).toHaveURL(`${BASE_URL}/agent/${agent.id}/c/${dmId}`, { timeout: 15_000 });
    await expect(page.getByTestId("agent-chat-title")).toHaveText("First chat");
    await expect(page.getByText(REMOVED_READY_TOAST)).toHaveCount(0);
    expect(creates, "one tap sends one create").toBe(1);
  } finally {
    await sam.context.close();
    await sam.api.dispose();
  }
});

test("Not now collapses the hero, keeps it compact after a reload, and the full hero returns once forgotten", async ({
  browser,
}, info) => {
  test.setTimeout(120_000);
  const sam = await openHero(browser, info.project.name);
  try {
    const { page } = sam;
    const hero = heroOf(page);
    await hero.getByTestId("onboarding-later").click();
    const compact = hero.getByTestId("onboarding-start-compact");
    await expect(compact).toBeFocused();
    await expect(hero.getByTestId("onboarding-start")).toHaveCount(0);

    // ---- Remembered in this browser: still compact after a reload, nothing created
    await page.reload();
    await expect(page.getByTestId("agent-empty")).toHaveAttribute("data-case", "create");
    await expect(heroOf(page).getByTestId("onboarding-start-compact")).toBeVisible();
    await expect(heroOf(page).getByTestId("onboarding-start")).toHaveCount(0);
    await expect(heroOf(page)).toContainText(
      "Whenever you like, I'll set up your Alter in about 10 minutes.",
    );
    await reviewHero(page, "0033-hero-later");

    // ---- Without the remembered choice the full hero shows again
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("ocw.onboardingHero.later/")) localStorage.removeItem(key);
      }
    });
    await page.reload();
    await expect(heroOf(page).getByTestId("onboarding-start")).toBeVisible();
    await expect(heroOf(page).getByTestId("onboarding-later")).toBeVisible();
  } finally {
    await sam.context.close();
    await sam.api.dispose();
  }
});

test("with reduced motion the fog is still and the panel shows at once", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const { sam: api, samId } = await samApi();
  await removePersonalAgents(api, samId);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("agent-empty")).toHaveAttribute("data-case", "create");
    await expect(page.getByTestId("onboarding-panel")).toBeVisible();
    const names = await page
      .locator(".ocw-fog__layer")
      .evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));
    expect(names.length, "the hero fog's clouds").toBeGreaterThanOrEqual(4);
    expect(
      names.every((n) => n === "none"),
      `cloud animations: ${names.join(", ")}`,
    ).toBe(true);
    await reviewScreen(page, "0033-hero-reduced");
  } finally {
    await sam.context.close();
    await api.dispose();
  }
});

test("a Spanish browser reads the hero in Spanish", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const sam = await openHero(browser, info.project.name, () => {
    Object.defineProperty(navigator, "language", { get: () => "es-ES", configurable: true });
  });
  try {
    const hero = heroOf(sam.page);
    await expect(hero.getByRole("heading", { level: 2 })).toContainText("Hola");
    await expect(hero.getByTestId("onboarding-start")).toContainText("Preparar mi Alter");
    await expect(hero.getByTestId("onboarding-later")).toHaveText("Ahora no");
    await expect(hero).toHaveAttribute("aria-label", "Preparar tu Alter");
  } finally {
    await sam.context.close();
    await sam.api.dispose();
  }
});

test("at the cap the hero says why, the fog stops and the action is gone", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const sam = await openHero(browser, info.project.name);
  try {
    const { page } = sam;
    // The create answer is routed to `personal_bot_limit` for this state screen only (no member is ever really at the
    // cap in this run), as agent-section.spec.ts does for the typed path.
    await routeCreate(page, (route) =>
      route.fulfill({
        status: 409,
        contentType: "application/json",
        headers: {
          "access-control-allow-origin": new URL(BASE_URL).origin,
          "access-control-allow-credentials": "true",
        },
        body: JSON.stringify({
          error: { code: "personal_bot_limit", message: "You already have 3 personal bots (the limit is 3)" },
        }),
      }),
    );
    await page.setViewportSize({ width: 360, height: 640 });
    await expect(heroFog(page)).toHaveAttribute("data-motion", "on");
    await heroOf(page).getByTestId("onboarding-start").click();
    const hero = heroOf(page);
    await expect(hero).toHaveAttribute("data-case", "cap");
    await expect(page.getByTestId("agent-empty")).toHaveAttribute("data-case", "cap");
    await expect(heroFog(page)).toHaveAttribute("data-motion", "off");
    await expect(hero).toContainText(CAP);
    await expect(page.getByTestId("onboarding-start")).toHaveCount(0);
    await reviewScreen(page, "0033-hero-cap");
  } finally {
    await sam.context.close();
    await sam.api.dispose();
  }
});

test("offline, the hero says so as an alert and Set up my Alter stays usable", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const sam = await openHero(browser, info.project.name);
  try {
    const { page } = sam;
    await routeCreate(page, (route) => route.abort("internetdisconnected"));
    const hero = heroOf(page);
    await hero.getByTestId("onboarding-start").click();
    const alert = hero.getByRole("alert");
    await expect(alert).toHaveText(OFFLINE);
    await expect(hero).toHaveAttribute("data-case", "create");
    await expect(hero.getByTestId("onboarding-start")).toBeEnabled();
    await expect(hero.getByTestId("onboarding-start")).toHaveText(/Set up my Alter/);
    await expect(page).toHaveURL(`${BASE_URL}/agent`);
  } finally {
    await sam.context.close();
    await sam.api.dispose();
  }
});

test("with an agent, /agent shows no hero and no fog", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const { sam: api, samId } = await samApi();
  // The interview is not this test's subject: the shared helper returns the agent with its interview ended (D-16),
  // so no chat of the agent's carries the tray fog either.
  await freshPersonalAgent(SAM, samId);
  const sam = await openAs(browser, SAM, info.project.name);
  try {
    const { page } = sam;
    await page.goto(`${BASE_URL}/agent`);
    await expect(page.getByTestId("agent-today")).toBeVisible();
    await expect(page.getByTestId("agent-empty")).toHaveCount(0);
    await expect(page.getByTestId("onboarding-hero")).toHaveCount(0);
    await expect(page.getByTestId("fog-background")).toHaveCount(0);
  } finally {
    await sam.context.close();
    await api.dispose();
  }
});
