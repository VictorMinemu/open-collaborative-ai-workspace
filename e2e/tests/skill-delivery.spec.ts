import { type APIRequestContext, expect, type Locator, type Page, test } from "@playwright/test";
import {
  ConversationSkillsResponse,
  CreateSkillRuleRequest,
  SessionSkillsView,
  type SkillDetailView,
  type SkillListResponse,
  SkillRuleView,
} from "../../packages/contracts/src/skill-store";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { agentMessages, messagesOf, reviewScreen, send, startCell } from "../support/agent-section";
import {
  chatIdOf as aiChatIdOf,
  lastAssistant,
  openNewAiChat,
  seedPlan,
  sendAi,
  shareWith,
} from "../support/ai-chat";
import { ensureUnit, ensureUnitRole } from "../support/approvals";
import { captureHeld } from "../support/approvals-notices";
import { addBot, waitBotReady } from "../support/automations";
import { cellToken, freshPersonalBot, freshTeamBot, openTeamBotSheet } from "../support/bot-tools";
import { freshChannel, messageRow, postAs } from "../support/chat";
import type { FakeCellPlugin, MentionPayload } from "../support/fake-cell-plugin";
import { showOptions } from "../support/session-controls";
import { canaryToken, type PublishTarget, publishSkill, seedPersonalSkill } from "../support/skills";
import { asSuperuser } from "../support/superuser";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { ADMIN } from "./env";

/**
 * 07.27-40 (SKL-05, SKL-07, SKL-08; D-21, D-22, D-23, D-25, D-31, D-32, D-38, D-47): skills reach every surface that
 * uses them, end to end in a real browser against the real API, exactly as the audience rule allows.
 *
 * - (a) Finanzas, a team bot: its sheet lists Required and Installed; Sam (`bot.configure`) installs canary-company
 *   from the dialog (canary-personal is never offered), and Finanzas's next turn lists it; Mia reads the lists only.
 * - (b) Ana's AI chat: Skills is off until she turns it on ("Use your skills (n)", n = the menu route's count), `/`
 *   lists her skills only while it is on; once shared with Mia only company and required skills apply.
 * - (c) Nova's chat: `/` lists Commands then Skills (brand-voice first, required); choosing canary-personal inserts
 *   "/canary-personal " and sends nothing; the sent message shows "Used «Canary personal»" and the turn carries it.
 * - (d) A channel with Mia and Leo (outside Sales): "/canary-personal @Finanzas …" is not one of Finanzas's skills
 *   (a team bot never has the asker's personal skills, D-22), and "/canary-team @Ventas …" is refused because Leo can't
 *   read it; neither turn carries the skill or its token.
 * - (e) `/compact` is disabled while Nova's turn runs; after Stop it compacts and the divider shows.
 * - (f) A Work Zone session through the real daemon (fake runtime) shows the loaded skills; an older runtime shows
 *   "Skills off" (option 2 of the plan: the device's `skills_version` capability column set to null as the e2e
 *   superuser, which is what the hub writes for a daemon that never announced `hello.skills`).
 *
 * Every page Mia opens is checked for the canary token of every skill she cannot read (D-47). The six review screens
 * (UI-SPEC § Screenshots) and their second states (`-2`) go through `reviewScreen` / `captureHeld`.
 */

// The journeys are independent (each reads only the `beforeAll` cast): one failure never hides the next.
test.describe.configure({ mode: "default" });

/**
 * The spec's own people and unit: the e2e run shares one database across specs, so a shared persona (the actors'
 * `sam@`, whose role an earlier spec may have set to developer) or the shared "Sales" department (whose leads
 * tool-approvals counts) would make this spec and the older ones depend on each other's seed data.
 */
const personOf = (first: string, last: string): Actor => ({
  name: `${first} ${last}`,
  email: `${first.toLowerCase()}-0727-delivery@ocw.test`,
  password: `${first.toLowerCase()}-0727-delivery-password-1`,
});
/** The spec's admin: publishes and requires the company skills, configures the team bots. */
const SAM = personOf("Sam", "Lee");
const ANA = personOf("Ana", "Ruiz");
const MIA = personOf("Mia", "Ortega");
const LIA = personOf("Lia", "Moreno");
/** A member outside Sales: the reader of journey (d)'s channel who cannot read canary-team. */
const LEO = personOf("Leo", "Navarro");
/** "Sales" in the journeys below: the spec's own department. */
const SALES_UNIT = "Ventas 0727 delivery";

/** The four seeded skills (outline § 0): each `SKILL.md` body carries its own canary token, never its description. */
const SKILLS = {
  personal: { name: "canary-personal", title: "Canary personal" },
  team: { name: "canary-team", title: "Canary team" },
  company: { name: "canary-company", title: "Canary company" },
  brand: { name: "brand-voice", title: "Brand voice" },
} as const;

const skillBody = (name: string, title: string) =>
  `# ${title}\n\nFollow these notes when the person asks for it.\n\nMarker: ${canaryToken(name)}\n`;

interface Cast {
  admin: APIRequestContext;
  sam: APIRequestContext;
  ana: APIRequestContext;
  mia: APIRequestContext;
  anaId: string;
  miaId: string;
  nova: { id: string; dmId: string };
  finanzas: string;
  /** Ventas, Sales's team bot, with canary-team installed (Sam). */
  ventas: string;
  ids: Record<keyof typeof SKILLS, string>;
}

let cast: Cast;

// ---------------------------------------------------------------- spec-local helpers (support files are frozen)

async function okJson<T>(res: Awaited<ReturnType<APIRequestContext["get"]>>, what: string): Promise<T> {
  expect(res.ok(), `${what}: ${res.status()} ${res.ok() ? "" : await res.text()}`).toBe(true);
  return (await res.json()) as T;
}

/** The id of the viewer's readable skill named `name` (any tab), or null. */
async function findSkill(api: APIRequestContext, name: string): Promise<string | null> {
  for (const tab of ["mine", "team", "company"] as const) {
    const list = await okJson<SkillListResponse>(
      await api.get(`/api/v1/skills?tab=${tab}&q=${encodeURIComponent(name)}`),
      `list ${tab}`,
    );
    for (const g of list.groups) {
      const row = g.rows.find((r) => r.name === name && r.id !== null);
      if (row?.id) return row.id;
    }
  }
  return null;
}

async function detailOf(api: APIRequestContext, id: string): Promise<SkillDetailView> {
  return okJson<SkillDetailView>(await api.get(`/api/v1/skills/${id}`), `skill ${id}`);
}

/**
 * The author's skill named `key`, seeded once (both projects share one database): created through the form route with
 * its canary body, then published to `target` through review when it is still personal.
 */
async function ensureSkill(
  author: APIRequestContext,
  key: keyof typeof SKILLS,
  publish?: { reviewer: APIRequestContext; target: PublishTarget },
): Promise<string> {
  const { name, title } = SKILLS[key];
  let id = await findSkill(author, name);
  if (!id) {
    id = (
      await seedPersonalSkill(author, {
        name,
        title,
        description: `${title}: how we write this kind of note.`,
        body: skillBody(name, title),
      })
    ).skillId;
  }
  if (publish && (await detailOf(author, id)).scope.kind === "personal") {
    await publishSkill(author, publish.reviewer, id, publish.target);
  }
  return id;
}

/**
 * Requires a skill for the whole company, following stable (D-19). Spec-local: the frozen `requireSkill` of
 * e2e/support/skills.ts reads a `ruleId` from the answer, but `POST /skills/:id/rules` answers a `SkillRuleView` (`id`).
 */
async function requireForCompany(api: APIRequestContext, skillId: string): Promise<void> {
  const rule = SkillRuleView.parse(
    await okJson(
      await api.post(`/api/v1/skills/${skillId}/rules`, {
        data: CreateSkillRuleRequest.parse({ target: { kind: "org" }, version: "stable" }),
      }),
      `require skill ${skillId}`,
    ),
  );
  expect(rule.target.kind).toBe("org");
}

/**
 * Records the body of every API answer the page receives, so `assertNoCanary` also checks what reached the browser and
 * was not (yet) rendered. Attach before the page navigates.
 */
const apiBodies = new WeakMap<Page, string[]>();
function recordApiBodies(page: Page): void {
  const bodies: string[] = [];
  apiBodies.set(page, bodies);
  page.on("response", (res) => {
    if (!res.url().includes("/api/")) return;
    void res
      .text()
      .then((t) => bodies.push(t))
      .catch(() => undefined);
  });
}

/** D-47: neither the page nor any API answer it received holds the canary token of a skill in `names`. */
async function assertNoCanary(page: Page, names: readonly string[]): Promise<void> {
  const html = await page.content();
  const seen = (apiBodies.get(page) ?? []).join("\n");
  for (const name of names) {
    const token = canaryToken(name);
    expect(html, `${name}'s canary on ${page.url()}`).not.toContain(token);
    expect(seen, `${name}'s canary in an API answer to ${page.url()}`).not.toContain(token);
  }
}

/** A bot's sheet from the Bots page for a reader (Mia sees no Capabilities: `openTeamBotSheet` waits for them). */
async function openBotSheetAsReader(page: Page, name: string): Promise<Locator> {
  await page.goto(`${BASE_URL}/bots`);
  const card = page.getByTestId("bot-card").filter({ hasText: name }).first();
  await expect(card).toBeVisible({ timeout: 15_000 });
  await card.getByRole("button", { name }).click();
  const sheet = page.getByTestId("bot-detail-sheet");
  await expect(sheet).toBeVisible();
  return sheet;
}

/** The delivered mention of `agentId` matching `pred`, waited for in the cell's event log. */
async function mentionOf(
  cell: FakeCellPlugin,
  agentId: string,
  pred: (m: MentionPayload) => boolean,
): Promise<MentionPayload> {
  const ev = await cell.waitFor((e) => {
    if (e.type !== "agent.mention.v1") return false;
    const m = e.data as unknown as MentionPayload;
    return m.agent.id === agentId && pred(m);
  }, 20_000);
  return ev.data as unknown as MentionPayload;
}

async function openSlash(page: Page, testId = "composer"): Promise<Locator> {
  const box = page.getByTestId(testId);
  await box.click();
  await box.fill("/");
  const menu = page.getByTestId("slash-menu");
  await expect(menu).toBeVisible({ timeout: 15_000 });
  return menu;
}

async function closeSlash(page: Page, testId = "composer"): Promise<void> {
  const box = page.getByTestId(testId);
  await box.press("Escape");
  await box.fill("");
  await expect(page.getByTestId("slash-menu")).toHaveCount(0);
}

async function openTools(page: Page): Promise<Locator> {
  await page.getByTestId("ai-tools-button").click();
  const menu = page.getByTestId("ai-tools-menu");
  await expect(menu).toBeVisible();
  return menu;
}

async function closeTools(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("ai-tools-menu")).toBeHidden();
}

/** Ventas, a team bot of Sales (`unitId`), recreated: `freshTeamBot` only makes organization-wide bots. */
async function freshSalesBot(sam: APIRequestContext, salesId: string): Promise<string> {
  const listed = (await (await sam.get("/api/v1/agents")).json()) as {
    agents: Array<{ id: string; name: string }>;
  };
  for (const a of listed.agents.filter((x) => x.name === "Ventas")) {
    expect((await sam.delete(`/api/v1/agents/${a.id}`)).ok()).toBe(true);
  }
  const res = await sam.post("/api/v1/agents", {
    data: {
      name: "Ventas",
      description: "Answers the Sales team.",
      instructions: "Answer briefly.",
      modelProvider: "mock",
      modelId: "mock-1",
      unitId: salesId,
    },
  });
  expect(res.ok(), `create Ventas: ${res.status()} ${await res.text()}`).toBe(true);
  return ((await res.json()) as { id: string }).id;
}

// ---------------------------------------------------------------- personas and canary skills

test.beforeAll(async () => {
  test.setTimeout(240_000);
  const admin = await apiAs(ADMIN);
  await ensureMember(admin, SAM, "admin");
  const anaId = await ensureMember(admin, ANA, "standard");
  const miaId = await ensureMember(admin, MIA, "standard");
  const liaId = await ensureMember(admin, LIA, "lead");
  await ensureMember(admin, LEO, "standard");
  const salesId = await ensureUnit(admin, "department", SALES_UNIT, null);
  await ensureUnitRole(admin, salesId, anaId, "member");
  await ensureUnitRole(admin, salesId, miaId, "member");
  await ensureUnitRole(admin, salesId, liaId, "lead");

  const sam = await apiAs(SAM);
  const ana = await apiAs(ANA);
  const mia = await apiAs(MIA);
  const lia = await apiAs(LIA);
  try {
    const personal = await ensureSkill(ana, "personal");
    const team = await ensureSkill(ana, "team", { reviewer: lia, target: { kind: "unit", unitId: salesId } });
    const company = await ensureSkill(sam, "company", { reviewer: admin, target: { kind: "company" } });
    const brand = await ensureSkill(sam, "brand", { reviewer: admin, target: { kind: "company" } });
    if ((await detailOf(sam, brand)).viewer.state !== "required") {
      await requireForCompany(sam, brand);
    }

    const finanzas = await freshTeamBot(sam, "Finanzas");
    const ventas = await freshSalesBot(sam, salesId);
    const installed = await sam.post(`/api/v1/agents/${ventas}/skills`, { data: { skillId: team } });
    expect(
      installed.ok(),
      `install canary-team on Ventas: ${installed.status()} ${await installed.text()}`,
    ).toBe(true);
    const bot = await freshPersonalBot(ANA, anaId);
    const named = await ana.patch(`/api/v1/agents/${bot.id}`, { data: { name: "Nova", color: "rose" } });
    expect(named.ok(), `name Nova: ${named.status()} ${await named.text()}`).toBe(true);

    for (const who of [ana, mia]) {
      await seedPlan(who);
      await who.post("/api/v1/me/model-credentials/chatgpt/welcome-seen", { data: {} });
    }

    cast = {
      admin,
      sam,
      ana,
      mia,
      anaId,
      miaId,
      nova: bot,
      finanzas,
      ventas,
      ids: { personal, team, company, brand },
    };
  } finally {
    await lia.dispose();
  }
});

test.afterAll(async () => {
  for (const api of [cast?.admin, cast?.sam, cast?.ana, cast?.mia]) await api?.dispose();
});

// ---------------------------------------------------------------- (a) team bot installs (D-21, D-22)

test("(a) a team bot: Required and Installed, the install dialog offers only what everyone may read, the next turn lists it", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const cell = await startCell();
  const samView = await openAs(browser, SAM, info.project.name);
  const miaView = await openAs(browser, MIA, info.project.name);
  try {
    await waitBotReady(cast.sam, cast.finanzas);
    const page = samView.page;
    const sheet = await openTeamBotSheet(page, "Finanzas");
    const section = sheet.getByTestId("bot-skills-section");
    await expect(section).toBeVisible({ timeout: 15_000 });
    // The Skills section sits right after Capabilities (UI-SPEC § 9).
    const titles = await sheet.locator("section > h3").allTextContents();
    expect(titles.indexOf("Skills"), `section order: ${titles.join(", ")}`).toBe(
      titles.indexOf("Capabilities") + 1,
    );
    const required = section.getByTestId("bot-skills-required");
    await expect(required).toContainText(SKILLS.brand.title);
    await expect(required).toContainText("Required by the company");
    const installed = section.getByTestId("bot-skills-installed");
    await expect(installed).toContainText("No skills installed on Finanzas. Required skills still apply.");

    // ---- the dialog: canary-company can go on, canary-team says why not, canary-personal never appears
    await section.getByTestId("bot-skills-install").click();
    const dialog = page.getByTestId("bot-skills-install-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Install a skill on Finanzas");
    await dialog.getByTestId("bot-skills-install-search").fill("canary");
    const candidate = (id: string) =>
      dialog.locator(`[data-testid="bot-skills-candidate"][data-skill-id="${id}"]`);
    await expect(candidate(cast.ids.company)).toBeVisible({ timeout: 15_000 });
    await expect(
      candidate(cast.ids.company).getByRole("button", { name: "Install Canary company on Finanzas" }),
    ).toBeEnabled();
    const teamRow = candidate(cast.ids.team);
    await expect(teamRow).toBeVisible();
    await expect(teamRow.getByRole("button", { name: "Install Canary team on Finanzas" })).toBeDisabled();
    await expect(teamRow).toContainText(
      /Not everyone who talks to Finanzas can read it\.|Personal skills can't be installed on a team bot\.|This skill can't be installed on Finanzas\./,
    );
    await expect(candidate(cast.ids.personal)).toHaveCount(0);
    await expect(dialog).not.toContainText(SKILLS.personal.title);
    await reviewScreen(page, "0727-bot-skills-2", {
      root: '[data-testid="bot-skills-install-dialog"]',
      touch: '[data-testid="bot-skills-install-dialog"]',
    });

    await candidate(cast.ids.company)
      .getByRole("button", { name: "Install Canary company on Finanzas" })
      .click();
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "Installed «Canary company» on Finanzas." }),
    ).toBeVisible();
    await expect(candidate(cast.ids.company)).toContainText("Installed");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    const row = installed.locator(`[data-testid="bot-skill-row"][data-skill-id="${cast.ids.company}"]`);
    await expect(row).toContainText(SKILLS.company.title);
    await expect(installed).toContainText("1 of 50");
    await row.scrollIntoViewIfNeeded();
    await reviewScreen(page, "0727-bot-skills", {
      root: '[data-testid="bot-detail-sheet"]',
      touch: '[data-testid="bot-skills-section"]',
    });

    // ---- Finanzas's next turn lists what was installed and what the company requires
    const dm = await okJson<{ id: string }>(
      await cast.sam.post("/api/v1/dms", { data: { participants: [{ kind: "agent", id: cast.finanzas }] } }),
      "Sam's DM with Finanzas",
    );
    const asked = await postAs(cast.sam, dm.id, "Which skills do you use today?");
    const turn = await mentionOf(cell, cast.finanzas, (m) => m.message.id === asked.id);
    const names = (turn.turn?.skills ?? []).map((s) => s.name);
    expect(names).toContain(SKILLS.company.name);
    expect(names).toContain(SKILLS.brand.name);
    expect(names).not.toContain(SKILLS.personal.name);

    // ---- Mia (no bot.configure) reads the same lists without a control, and no canary she cannot read
    const mp = miaView.page;
    recordApiBodies(mp);
    const miaSheet = await openBotSheetAsReader(mp, "Finanzas");
    const miaSection = miaSheet.getByTestId("bot-skills-section");
    await expect(miaSection.getByTestId("bot-skills-required")).toContainText(SKILLS.brand.title);
    await expect(miaSection.getByTestId("bot-skills-installed")).toContainText(SKILLS.company.title);
    await expect(miaSection.getByTestId("bot-skills-install")).toHaveCount(0);
    await expect(miaSection.getByTestId("bot-skill-channel")).toHaveCount(0);
    await expect(miaSection.getByRole("button", { name: /^Remove / })).toHaveCount(0);
    await assertNoCanary(mp, [SKILLS.personal.name]);
  } finally {
    await samView.context.close();
    await miaView.context.close();
    await cell.stop();
  }
});

// ---------------------------------------------------------------- (b) AI chats (D-25, D-47)

test("(b) an AI chat: Skills is off by default, on lists the person's skills, shared keeps only company and required ones", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const project = info.project.name;
  const anaView = await openAs(browser, ANA, project);
  const miaView = await openAs(browser, MIA, project);
  try {
    const page = anaView.page;
    await openNewAiChat(page);
    await sendAi(page, "Plan the supplier week");
    await expect(page).toHaveURL(/\/chat\/ai\/[0-9a-f-]{36}$/u, { timeout: 15_000 });
    await expect(lastAssistant(page)).toHaveAttribute("data-status", "completed", { timeout: 20_000 });
    const chatId = aiChatIdOf(page);

    // ---- off by default; on reads "Use your skills (n)", n = the menu route's count for this chat
    let menu = await openTools(page);
    const row = menu.getByTestId("ai-tool-skills");
    const toggle = row.getByTestId("ai-tool-skills-switch");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    // The switch is saved with the next message: the menu reads the chat's skills as they apply once on.
    const listed = ConversationSkillsResponse.parse(
      await okJson(
        await cast.ana.get(`/api/v1/conversations/${chatId}/skills?skills=on`),
        "the chat's skills",
      ),
    );
    expect(listed.skills.map((s) => s.name)).toContain(SKILLS.personal.name);
    await expect(row).toContainText(`Use your skills (${listed.skills.length})`);
    await reviewScreen(page, "0727-ai-chat-skills", {
      root: '[data-testid="ai-tools-menu"]',
      touch: '[data-testid="ai-tools-menu"]',
    });
    await closeTools(page);

    // ---- on: `/` lists the Skills group; off: only the hint
    let slash = await openSlash(page, "ai-composer");
    await expect(slash.locator(`[data-command="skill"][data-skill="${SKILLS.personal.name}"]`)).toBeVisible();
    await closeSlash(page, "ai-composer");
    menu = await openTools(page);
    await menu.getByTestId("ai-tool-skills-switch").click();
    await expect(menu.getByTestId("ai-tool-skills-switch")).toHaveAttribute("aria-checked", "false");
    await closeTools(page);
    slash = await openSlash(page, "ai-composer");
    await expect(slash.getByTestId("slash-skills-off")).toHaveText(
      "Turn on Skills in Tools to use them here.",
    );
    await expect(slash.locator('[data-command="skill"]')).toHaveCount(0);
    await closeSlash(page, "ai-composer");

    // ---- on again, then shared with Mia: the shared sentence, and nothing personal in `/`
    menu = await openTools(page);
    await menu.getByTestId("ai-tool-skills-switch").click();
    await expect(menu.getByTestId("ai-tool-skills-switch")).toHaveAttribute("aria-checked", "true");
    await closeTools(page);
    // The switch is saved with the next message (like Web): after it the chat's own menu lists the same skills.
    await sendAi(page, "Keep the supplier tone in mind");
    await expect(page.locator('[data-testid="ai-message"][data-role="assistant"]')).toHaveCount(2, {
      timeout: 20_000,
    });
    await expect(lastAssistant(page)).toHaveAttribute("data-status", "completed", { timeout: 20_000 });
    const saved = ConversationSkillsResponse.parse(
      await okJson(await cast.ana.get(`/api/v1/conversations/${chatId}/skills`), "the chat's saved skills"),
    );
    expect(saved.skills.map((s) => s.name).sort()).toEqual(listed.skills.map((s) => s.name).sort());
    await page.getByTestId("ai-chat-menu-button").click();
    await page.getByTestId("ai-chat-menu-share").filter({ visible: true }).click();
    await expect(page.getByTestId("ai-share-dialog")).toBeVisible();
    await shareWith(page, MIA.name, "Can chat");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("ai-share-dialog")).toBeHidden();
    // The share lands as a system line and a refetched chat; the tools menu opened before that refetch can close
    // under it, so it is (re)opened until it shows the shared chat's sentence.
    await expect(page.getByText(`${ANA.name} shared this chat with ${MIA.name}`)).toBeVisible();
    menu = page.getByTestId("ai-tools-menu");
    await expect(async () => {
      if (!(await menu.isVisible())) await page.getByTestId("ai-tools-button").click();
      await expect(menu.getByTestId("ai-tool-skills-shared")).toHaveText(
        "Only company skills and skills required for everyone here",
        { timeout: 2_000 },
      );
    }).toPass({ timeout: 15_000 });
    await reviewScreen(page, "0727-ai-chat-skills-2", {
      root: '[data-testid="ai-tools-menu"]',
      touch: '[data-testid="ai-tools-menu"]',
    });
    await closeTools(page);
    slash = await openSlash(page, "ai-composer");
    await expect(slash.locator('[data-command="skill"]').first()).toBeVisible();
    await expect(slash.locator(`[data-skill="${SKILLS.personal.name}"]`)).toHaveCount(0);
    await expect(slash.locator(`[data-skill="${SKILLS.team.name}"]`)).toHaveCount(0);
    await closeSlash(page, "ai-composer");

    // ---- Mia opens the shared chat: no token of a skill she cannot read
    const mp = miaView.page;
    recordApiBodies(mp);
    await mp.goto(`${BASE_URL}/chat/ai/${chatId}`);
    await expect(mp.locator('[data-testid="ai-message"][data-role="user"]').first()).toContainText(
      "Plan the supplier week",
    );
    await assertNoCanary(mp, [SKILLS.personal.name]);
  } finally {
    await anaView.context.close();
    await miaView.context.close();
  }
});

// ---------------------------------------------------------------- (c) `/` and invocation; (d) refused in a channel

test("(c, d) `/` in Nova's chat inserts the skill, the sent message says it was used; in a channel with Mia it is refused", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const cell = await startCell();
  const anaView = await openAs(browser, ANA, info.project.name);
  const miaView = await openAs(browser, MIA, info.project.name);
  try {
    const page = anaView.page;
    const { nova } = cast;
    await page.goto(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
    await expect(page.getByTestId("composer")).toBeVisible({ timeout: 15_000 });

    // ---- Commands first (profile, import, compact), then Skills with the required brand-voice first
    const menu = await openSlash(page);
    const options = menu.getByTestId("slash-option");
    await expect(menu.locator(`[data-skill="${SKILLS.personal.name}"]`)).toBeVisible({ timeout: 15_000 });
    const rows = await options.evaluateAll((els) =>
      els.map((e) => ({ command: e.getAttribute("data-command"), skill: e.getAttribute("data-skill") })),
    );
    expect(rows.slice(0, 3).map((r) => r.command)).toEqual(["profile", "import", "compact"]);
    expect(
      rows.slice(3).every((r) => r.command === "skill"),
      JSON.stringify(rows),
    ).toBe(true);
    expect(rows[3]?.skill).toBe(SKILLS.brand.name);
    const brandRow = menu.locator(`[data-skill="${SKILLS.brand.name}"]`);
    await expect(brandRow).toContainText("Company");
    await expect(brandRow).toContainText("required");
    await reviewScreen(page, "0727-slash-skills", {
      root: '[data-testid="slash-menu"]',
      touch: '[data-testid="slash-menu"]',
    });

    // ---- choosing canary-personal inserts "/canary-personal " and sends nothing
    const before = (await messagesOf(cast.ana, nova.dmId)).length;
    await menu.locator(`[data-skill="${SKILLS.personal.name}"]`).click();
    const box = page.getByTestId("composer");
    await expect(box).toHaveValue(`/${SKILLS.personal.name} `);
    await expect(page.getByTestId("slash-menu")).toHaveCount(0);
    await page.waitForTimeout(1_000);
    expect((await messagesOf(cast.ana, nova.dmId)).length, "nothing was posted").toBe(before);

    // ---- Ana sends: the chip says which skill was used, the turn carries it, the reply says so
    await box.pressSequentially("write the supplier note");
    await box.press("Enter");
    await expect(box).toHaveValue("");
    const sentText = `/${SKILLS.personal.name} write the supplier note`;
    const mine = page
      .locator('[data-testid="message"][data-author-kind="user"]')
      .filter({ hasText: sentText });
    const chip = mine.last().getByTestId("invoked-skill-chip");
    await expect(chip).toHaveAttribute("data-state", "used", { timeout: 20_000 });
    await expect(chip).toContainText(`Used «${SKILLS.personal.title}»`);
    const text = (await mine.last().innerText()).replace(/\s+/gu, " ");
    expect(text.indexOf("Used «"), text).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Used «"), text).toBeLessThan(text.indexOf(sentText));
    const turn = await mentionOf(cell, nova.id, (m) => m.message.text.startsWith(sentText));
    expect(turn.turn?.invokedSkill?.name).toBe(SKILLS.personal.name);
    await expect(agentMessages(page, `Used ${SKILLS.personal.name}. On it:`).last()).toBeVisible({
      timeout: 20_000,
    });
    await reviewScreen(page, "0727-invoked-skill", {
      root: '[data-testid="message-list"]',
      touch: mine.last().getByTestId("invoked-skill-chip"),
    });

    // ---- (d) a channel with Mia and Leo: a name Finanzas doesn't have, and a skill Leo can't read; no token anywhere
    const leo = await apiAs(LEO);
    const channel = await freshChannel(cast.admin, [cast.ana, cast.mia, leo], "skills");
    await leo.dispose();
    for (const bot of [cast.finanzas, cast.ventas]) {
      await addBot(cast.admin, channel.id, bot);
      await waitBotReady(cast.ana, bot);
    }
    // Finanzas is a team bot: Ana's personal skills are never its skills (D-22), so the name is unknown there.
    const posted = await postAs(cast.ana, channel.id, `/${SKILLS.personal.name} @Finanzas summarize this`, {
      mentions: [{ kind: "agent", id: cast.finanzas }],
    });
    const unknownTurn = await mentionOf(cell, cast.finanzas, (m) => m.message.id === posted.id);
    expect(unknownTurn.turn?.invokedSkill).toBeUndefined();
    expect(JSON.stringify(unknownTurn)).not.toContain(canaryToken(SKILLS.personal.name));
    // canary-team is installed on Ventas, but Leo reads this channel and can't read it: refused (D-21, D-47).
    const askedVentas = await postAs(cast.ana, channel.id, `/${SKILLS.team.name} @Ventas summarize this`, {
      mentions: [{ kind: "agent", id: cast.ventas }],
    });
    const refusedTurn = await mentionOf(cell, cast.ventas, (m) => m.message.id === askedVentas.id);
    expect(refusedTurn.turn?.invokedSkill).toBeUndefined();
    expect(JSON.stringify(refusedTurn)).not.toContain(canaryToken(SKILLS.team.name));
    expect(JSON.stringify(refusedTurn)).not.toContain(canaryToken(SKILLS.personal.name));

    await page.goto(`${BASE_URL}/chat/${channel.id}`);
    const unknown = messageRow(page, posted.id).getByTestId("invoked-skill-chip");
    await expect(unknown).toHaveAttribute("data-state", "unknown", { timeout: 20_000 });
    await expect(unknown).toHaveText("Skill not used: “/canary-personal” isn't one of the skills here.");
    const refused = messageRow(page, askedVentas.id).getByTestId("invoked-skill-chip");
    await expect(refused).toHaveAttribute("data-state", "refused", { timeout: 20_000 });
    await expect(refused).toHaveText("Skill not used: not everyone here can read «canary-team».");
    await reviewScreen(page, "0727-invoked-skill-2", {
      root: '[data-testid="message-list"]',
      touch: false,
    });

    const mp = miaView.page;
    recordApiBodies(mp);
    await mp.goto(`${BASE_URL}/chat/${channel.id}`);
    await expect(messageRow(mp, askedVentas.id)).toBeVisible({ timeout: 15_000 });
    await assertNoCanary(mp, [SKILLS.personal.name, SKILLS.team.name]);
    // Leo, the reader who can't read canary-team, sees the same refusal and no token either.
    const leoView = await openAs(browser, LEO, info.project.name);
    try {
      recordApiBodies(leoView.page);
      await leoView.page.goto(`${BASE_URL}/chat/${channel.id}`);
      await expect(
        messageRow(leoView.page, askedVentas.id).getByTestId("invoked-skill-chip"),
      ).toHaveAttribute("data-state", "refused", { timeout: 15_000 });
      await assertNoCanary(leoView.page, [SKILLS.personal.name, SKILLS.team.name]);
    } finally {
      await leoView.context.close();
    }
  } finally {
    await anaView.context.close();
    await miaView.context.close();
    await cell.stop();
  }
});

// ---------------------------------------------------------------- (e) /compact (D-32)

test("(e) /compact is disabled while Nova's turn runs; after Stop it compacts and the divider shows", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
  const { nova } = cast;
  const cell = await startCell({ holdAgents: new Set([nova.id]), afterStop: true, compactDelayMs: 1_500 });
  const anaView = await openAs(browser, ANA, info.project.name);
  let keepTyping: ReturnType<typeof setInterval> | undefined;
  try {
    const page = anaView.page;
    await page.clock.install();
    await page.goto(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
    await expect(page.getByTestId("composer")).toBeVisible({ timeout: 15_000 });
    await send(page, "Count slowly to one hundred");
    const held = await mentionOf(cell, nova.id, (m) => m.message.text === "Count slowly to one hundred");
    // The held turn keeps typing (the web's typing line lives 12 s per ping) until it is stopped.
    keepTyping = setInterval(() => void cell.typing(held).catch(() => undefined), 4_000);
    const activity = page.getByTestId("agent-activity");
    await expect(activity).toContainText("Working…", { timeout: 15_000 });

    // ---- while the turn runs: the /compact row is disabled with its reason, and Enter does nothing
    const menu = await openSlash(page);
    const compactRow = menu.locator('[data-testid="slash-option"][data-command="compact"]');
    await expect(compactRow).toHaveAttribute("aria-disabled", "true");
    await expect(compactRow).toContainText("Wait for the current answer to finish.");
    await captureHeld(page, "0727-compact", {
      root: '[data-testid="slash-menu"]',
      touch: '[data-testid="slash-menu"]',
    });
    const box = page.getByTestId("composer");
    await box.fill("/compact");
    await box.press("Enter");
    await page.waitForTimeout(500);
    await expect(box).toHaveValue("/compact");
    await expect(page.getByTestId("compact-pending")).toHaveCount(0);
    expect(cell.events.filter((e) => e.type === "agent.conversation_compact.v1")).toHaveLength(0);
    await box.press("Escape");
    await box.fill("");

    // ---- Stop, then /compact + Enter: the draft clears, "Compacting the context…", then the divider
    await activity.getByTestId("turn-stop").click();
    clearInterval(keepTyping);
    keepTyping = undefined;
    await expect
      .poll(() => cell.doneReports.find((d) => d.eventId === held.eventId)?.outcome, { timeout: 15_000 })
      .toBe("stopped");
    await expect(page.getByTestId("agent-activity")).toHaveCount(0, { timeout: 20_000 });
    await box.fill("/compact");
    await expect(page.locator('[data-testid="slash-option"][data-command="compact"]')).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await box.press("Enter");
    await expect(box).toHaveValue("");
    await expect(page.getByTestId("compact-pending")).toHaveText("Compacting the context…");
    const divider = page.getByTestId("compacted-divider");
    await expect(divider).toContainText("Context compacted · ", { timeout: 20_000 });
    await expect(page.getByTestId("compact-pending")).toHaveCount(0, { timeout: 15_000 });
    await cell.waitFor((e) => e.type === "agent.conversation_compact.v1");
    await expect.poll(() => cell.compactionResults.length, { timeout: 10_000 }).toBe(1);
    expect(cell.compactionResults[0]?.outcome).toBe("done");
    expect(cell.compactionResults[0]?.status).toBeLessThan(300);
    await divider.scrollIntoViewIfNeeded();
    await reviewScreen(page, "0727-compact-2", { root: '[data-testid="message-list"]', touch: false });
  } finally {
    if (keepTyping) clearInterval(keepTyping);
    await anaView.context.close();
    await cell.stop();
  }
});

// ---------------------------------------------------------------- (f) the Work Zone chip (D-23)

test("(f) a Work Zone session through the real daemon shows its loaded skills; an older runtime reads Skills off", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const tag = info.project.name === "mobile" ? "390" : "1440";
  let device: FakeDeviceHandle | null = null;
  const samView = await openAs(browser, SAM, info.project.name);
  try {
    device = await startFakeDevice(cast.sam, {
      name: `E2E Skills 0727 ${tag}`,
      projectName: `skills-0727-${tag}`,
    });
    const created = await cast.sam.post("/api/v1/work-sessions", {
      data: {
        projectId: device.projectId,
        runtime: "claude-code",
        permissionMode: "plan",
        title: `Skills ${tag}`,
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const sessionId = ((await created.json()) as { id: string }).id;
    const viewOf = async () =>
      SessionSkillsView.parse(
        await okJson(await cast.sam.get(`/api/v1/work-sessions/${sessionId}/skills`), "session skills"),
      );
    // The device fetched, checked and acked the bundle (`session.skills.applied`): the view reads loaded.
    await expect.poll(async () => (await viewOf()).state, { timeout: 30_000 }).toBe("loaded");
    const brand = (await viewOf()).skills.find((s) => s.title === SKILLS.brand.title);
    expect(brand?.required).toBe(true);

    const page = samView.page;
    await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
    await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", {
      timeout: 30_000,
    });
    // On a phone the session footer with the skills chip lives in the Prompt options sheet.
    await showOptions(page);
    const chip = page.getByTestId("session-skills-chip");
    await expect(chip).toHaveAttribute("data-state", "loaded", { timeout: 15_000 });
    await chip.click();
    const popover = page.getByTestId("session-skills-popover");
    await expect(popover).toBeVisible();
    const brandRow = popover.getByRole("listitem").filter({ hasText: SKILLS.brand.title });
    await expect(brandRow).toContainText("Required");
    await expect(popover).toContainText(
      "Loaded when the session started. New versions apply at the next start or resume.",
    );
    await reviewScreen(page, "0727-wz-skills", {
      root: '[data-testid="session-skills-popover"]',
      touch: '[data-testid="session-skills-popover"]',
    });
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();

    // ---- an older runtime (plan option 2): the device never announced `hello.skills`
    const updated = await asSuperuser("update app.devices set skills_version = null where id = $1", [
      device.deviceId,
    ]);
    expect(updated.rowCount, "the device's skills capability").toBe(1);
    expect((await viewOf()).state).toBe("runtime_too_old");
    await page.reload();
    await showOptions(page);
    const off = page.getByTestId("session-skills-chip");
    await expect(off).toHaveAttribute("data-state", "off", { timeout: 15_000 });
    await expect(off).toContainText("Skills off");
    await off.click();
    const offPopover = page.getByTestId("session-skills-popover");
    await expect(offPopover).toContainText("Update the runtime to use skills.");
    await expect(offPopover.getByTestId("session-skills-update")).toHaveText("Update the runtime");
    await reviewScreen(page, "0727-wz-skills-2", {
      root: '[data-testid="session-skills-popover"]',
      touch: '[data-testid="session-skills-popover"]',
    });
  } finally {
    await samView.context.close();
    await device?.stop();
  }
});
