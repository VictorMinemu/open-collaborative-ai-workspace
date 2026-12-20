import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { BUILTIN_TOOLS } from "../../packages/contracts/src/bot-capabilities";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { freshPersonalAgent, reviewScreen, send, startCell } from "../support/agent-section";
import { ensureUnit, ensureUnitRole } from "../support/approvals";
import { captureHeld } from "../support/approvals-notices";
import { waitBotReady } from "../support/automations";
import { postAs } from "../support/chat";
import {
  FAKE_SKILL_DRAFT,
  type FakeCellOptions,
  type FakeCellPlugin,
  fakeWebUrl,
  type MentionPayload,
  type TurnToolRequest,
} from "../support/fake-cell-plugin";
import { openSkills, seedPersonalSkill, skipInterview } from "../support/skills";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

/**
 * The `skill_draft` card end to end (07.27-38; SKL-02, SKL-08; D-11, D-12, D-14, D-38). Against the real API and the
 * fake cell: Ana asks her personal agent Nova to "make a skill from this", Nova drafts it with `ocw_skill_draft`, and the
 * platform posts the card. One tap on Save creates the skill, installs it for her and her next turn lists it. "update the
 * skill <id>" posts an update card with the version arrow and its diff; a turn that read outside content marks the card;
 * a draft holding a fake key (assembled at run time) is blocked; Edit opens the New skill form prefilled; Mia never sees
 * Nova's chat or decides its card.
 *
 * Every test seeds its own world: Nova is recreated (its drafts go with it) and its interview skipped through the owner
 * route (D-38), and Ana's own personal skills from an earlier test or project are deleted through the API first. Turn
 * context is proven on the cell's mention events (`turn.tools`, `turn.skills`, `turn.tainted`), so the replies stay bare
 * and the review screens show only what a person sees. Screens: the five `0727-skill-card*` names of UI-SPEC
 * § Screenshots at 390 and 1440, light and dark (`reviewScreen`, `captureHeld` for the one with its toast).
 */

const WAIT = { timeout: 20_000 };
/**
 * The spec's own people and unit: the e2e run shares one database across specs, so the shared `ana-0724@` persona or
 * the shared "Sales" department (whose leads tool-approvals counts) would make specs depend on each other's seed data.
 */
const personOf = (first: string, last: string): Actor => ({
  name: `${first} ${last}`,
  email: `${first.toLowerCase()}-0727-card@ocw.test`,
  password: `${first.toLowerCase()}-0727-card-password-1`,
});
const ANA = personOf("Ana", "Ruiz");
/** A standard member of Sales who must never see Nova's chat or decide its card. */
const MIA = personOf("Mia", "Soler");
/** "Sales" below: the spec's own department. */
const SALES_UNIT = "Ventas 0727 card";

const TITLE = FAKE_SKILL_DRAFT.title;
const NAME = FAKE_SKILL_DRAFT.name;
const NEW_FOOTER = "Saved only for you. You can share it later. Expires in 14 days.";
const OUTSIDE = "Nova wrote this after reading outside content. Check every line before you save.";

/** An AWS-style access key that exists only at run time (never a literal in the repository). */
const fakeKey = () => ["AK", "IA", "R7NB", "Q3XM", "V8LC", "2KTD"].join("");

// ---------------------------------------------------------------- Ana, Nova and Mia

interface World {
  ana: APIRequestContext;
  anaId: string;
  nova: { id: string; dmId: string };
}

/** Ana's own personal skills as the Skills section lists them (`GET /skills?tab=mine`, group Yours). */
async function ownSkills(
  api: APIRequestContext,
  userId: string,
): Promise<Array<{ id: string; name: string }>> {
  const res = await api.get("/api/v1/skills?tab=mine");
  expect(res.ok(), `my skills: ${res.status()}`).toBe(true);
  const body = (await res.json()) as {
    groups: Array<{
      rows: Array<{ id: string | null; name: string; scope: { kind: string }; owner: { id: string } | null }>;
    }>;
  };
  return body.groups
    .flatMap((g) => g.rows)
    .filter((r) => r.id !== null && r.scope.kind === "personal" && r.owner?.id === userId)
    .map((r) => ({ id: r.id as string, name: r.name }));
}

/** Deletes every personal skill of the person (their grants first), so a journey starts with no name taken. */
async function clearOwnSkills(api: APIRequestContext, userId: string): Promise<void> {
  for (const s of await ownSkills(api, userId)) {
    const grants = await api.get(`/api/v1/skills/${s.id}/grants`);
    if (grants.ok()) {
      const list = (await grants.json()) as Array<{ id: string }> | { grants: Array<{ id: string }> };
      for (const g of Array.isArray(list) ? list : list.grants) {
        await api.delete(`/api/v1/skills/${s.id}/grants/${g.id}`);
      }
    }
    const res = await api.delete(`/api/v1/skills/${s.id}`);
    expect(res.ok(), `delete ${s.name}: ${res.status()} ${await res.text()}`).toBe(true);
  }
}

/**
 * D-35's daily limit (10 drafts per person in a rolling 24 hours, whichever bot drafted them) counts every earlier
 * journey of both projects: those drafts are moved a day back on the disposable e2e database (no API ages a draft).
 */
async function forgetTodaysDrafts(userId: string): Promise<void> {
  await asSuperuser(
    `update app.skill_drafts set created_at = created_at - interval '25 hours'
      where owner_user_id = $1 and created_at > now() - interval '24 hours'`,
    [userId],
  );
}

/** Ana (standard, Sales) with her skills cleared and Nova recreated, named and its interview skipped (D-38). */
async function freshWorld(): Promise<World> {
  const admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "standard");
  const salesId = await ensureUnit(admin, "department", SALES_UNIT, null);
  await ensureUnitRole(admin, salesId, anaId, "member");
  await admin.dispose();
  const nova = await freshPersonalAgent(ANA, anaId);
  const ana = await apiAs(ANA);
  await skipInterview(ana, nova.id);
  const named = await ana.patch(`/api/v1/agents/${nova.id}`, { data: { name: "Nova", color: "rose" } });
  expect(named.ok(), `name Nova: ${named.status()} ${await named.text()}`).toBe(true);
  await clearOwnSkills(ana, anaId);
  await forgetTodaysDrafts(anaId);
  return { ana, anaId, nova };
}

/** The fake cell (bare replies) with Nova acked and ready. */
async function cellFor(w: World, opts: Partial<FakeCellOptions> = {}): Promise<FakeCellPlugin> {
  const cell = await startCell({ autoAck: true, autoReply: true, autoDone: true, ...opts });
  await waitBotReady(w.ana, w.nova.id);
  return cell;
}

/** Nova's turn on the message holding `text` in `chatId` (the mention event the API sent the cell). */
async function turnFor(cell: FakeCellPlugin, chatId: string, text: string): Promise<MentionPayload> {
  const e = await cell.waitFor((ev) => {
    if (ev.type !== "agent.mention.v1") return false;
    const m = ev.data as unknown as MentionPayload;
    return m.conversation.id === chatId && m.message.text.includes(text);
  }, 20_000);
  return e.data as unknown as MentionPayload;
}

/** The `ocw_skill_draft` call the cell made for that turn, as the API answered it. */
async function draftOf(cell: FakeCellPlugin, eventId: string): Promise<TurnToolRequest> {
  let found: TurnToolRequest | undefined;
  await expect
    .poll(
      () => {
        found = cell.skillDraftRequests.find((r) => r.eventId === eventId);
        return found !== undefined;
      },
      { ...WAIT, message: `the draft of turn ${eventId}` },
    )
    .toBe(true);
  return found as TurnToolRequest;
}

const toastWith = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text }).first();

/** Ana's chat with Nova, signed in at this project's width; the page's clock installed for `captureHeld`. */
async function openNovaChat(
  browser: import("@playwright/test").Browser,
  w: World,
  project: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const opened = await openAs(browser, ANA, project);
  await opened.page.clock.install();
  await opened.page.goto(`${BASE_URL}/agent/${w.nova.id}/c/${w.nova.dmId}`);
  await expect(opened.page.getByTestId("composer")).toBeVisible(WAIT);
  return opened;
}

/** Waits for the card the draft posted (its message id) and scrolls it into view. */
async function cardOf(page: Page, messageId: string): Promise<Locator> {
  const frame = page.locator(
    `[data-testid="message"][data-message-id="${messageId}"] [data-testid="agent-card"][data-kind="skill_draft"]`,
  );
  await expect(frame.getByTestId("skill-card")).toBeVisible(WAIT);
  await frame.scrollIntoViewIfNeeded();
  return frame;
}

test.describe("the skill_draft card (07.27-38, D-11, D-12, D-14)", () => {
  test.describe.configure({ timeout: 180_000 });

  test("(a) Nova drafts a skill from the chat; one tap on Save creates it and Nova's next turn lists it", async ({
    browser,
  }, info) => {
    const w = await freshWorld();
    const cell = await cellFor(w);
    const { context, page } = await openNovaChat(browser, w, info.project.name);
    try {
      const asked =
        "Here is how we email suppliers: short, polite, one follow-up after 3 days. make a skill from this";
      await send(page, asked);
      const turn = await turnFor(cell, w.nova.dmId, "make a skill from this");
      expect(turn.turn?.tools ?? [], "the turn is offered the draft tool").toContain(
        BUILTIN_TOOLS.skillDraft,
      );
      expect(turn.turn?.tainted ?? false).toBe(false);
      const drafted = await draftOf(cell, turn.eventId);
      expect(drafted.status, JSON.stringify(drafted.body)).toBe(200);
      expect(drafted.body).toMatchObject({ ok: true, state: "pending" });
      const messageId = String(drafted.body?.messageId);

      // ---- The pending card (UI-SPEC § 7)
      const card = await cardOf(page, messageId);
      const body = card.getByTestId("skill-card");
      await expect(body).toHaveAttribute("data-state", "pending");
      await expect(body).toHaveAttribute("data-mode", "new");
      await expect(card.getByTestId("agent-card-title")).toHaveText(`New skill: ${TITLE}`);
      await expect(card.getByTestId("agent-card-status")).toContainText("Waiting for you");
      await expect(card.getByTestId("skill-card-facts")).toContainText(NAME);
      await expect(card.getByTestId("skill-card-facts")).toContainText(FAKE_SKILL_DRAFT.description);
      await expect(body.getByRole("heading", { name: TITLE })).toBeVisible();
      await expect(body).toContainText(NEW_FOOTER);
      await expect(card.getByTestId("skill-card-outside")).toHaveCount(0);
      await expect(card.getByTestId("skill-card-save")).toBeEnabled();
      await reviewScreen(page, "0727-skill-card", { touch: card });

      // ---- One tap on Save: the toast, the Saved pill and Open skill
      await card.getByTestId("skill-card-save").click();
      await expect(toastWith(page, `Saved «${TITLE}». Your agents can use it now.`)).toBeVisible(WAIT);
      await expect(body).toHaveAttribute("data-state", "saved", WAIT);
      await expect(card.getByTestId("agent-card-status")).toContainText("Saved");
      await expect(card.getByTestId("skill-card-decided")).toContainText("Saved by you");
      await expect(card.getByTestId("skill-card-open")).toBeVisible();
      await expect(card.getByTestId("skill-card-save")).toHaveCount(0);
      await captureHeld(page, "0727-skill-card-saved", { touch: card });

      // ---- The skill is hers, installed (D-12): the API and Skills › My skills list it
      const mine = await ownSkills(w.ana, w.anaId);
      const saved = mine.find((s) => s.name === NAME);
      expect(saved, "supplier-emails is in My skills").toBeTruthy();
      await expect(card.getByTestId("skill-card-open")).toHaveAttribute("href", `/skills/${saved?.id}`);
      await openSkills(page, "mine");
      await expect(page.locator(`[data-testid="skill-row"][data-skill-id="${saved?.id}"]`)).toBeVisible(WAIT);

      // ---- Nova's next turn lists it (D-22)
      const next = "What should I write to the paper supplier today?";
      await postAs(w.ana, w.nova.dmId, next);
      const after = await turnFor(cell, w.nova.dmId, next);
      expect((after.turn?.skills ?? []).map((s) => s.name)).toContain(NAME);
    } finally {
      await context.close();
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("(b) 'update the skill <id>' posts an update card with the version arrow and its changes; Save makes 1.0.1", async ({
    browser,
  }, info) => {
    const mobile = info.project.name === "mobile";
    const w = await freshWorld();
    const cell = await cellFor(w);
    const { context, page } = await openNovaChat(browser, w, info.project.name);
    try {
      const { skillId } = await seedPersonalSkill(
        w.ana,
        {
          name: NAME,
          title: TITLE,
          description: FAKE_SKILL_DRAFT.description,
          body: FAKE_SKILL_DRAFT.body,
          files: FAKE_SKILL_DRAFT.files,
        },
        { draft: { plugin: cell, chatId: w.nova.dmId, agentId: w.nova.id } },
      );

      const asked = `update the skill ${skillId}`;
      await send(page, asked);
      const turn = await turnFor(cell, w.nova.dmId, asked);
      const drafted = await draftOf(cell, turn.eventId);
      expect(drafted.body).toMatchObject({ ok: true, state: "pending" });
      const card = await cardOf(page, String(drafted.body?.messageId));
      const body = card.getByTestId("skill-card");
      await expect(body).toHaveAttribute("data-mode", "update");
      await expect(body).toHaveAttribute("data-state", "pending");
      await expect(card.getByTestId("agent-card-title")).toHaveText(`Update to ${TITLE}`);
      await expect(card.getByTestId("skill-card-facts")).toContainText("1.0.0 → 1.0.1");
      await expect(card.getByTestId("skill-card-facts")).toContainText("Added the follow-up rule");
      await expect(body).toContainText("Changes from 1.0.0");
      await expect(body).toContainText(`Saves 1.0.1 of «${TITLE}». Your agents use it from the next turn.`);

      // ---- Show changes: the diff of SKILL.md against 1.0.0
      if (mobile) await reviewScreen(page, "0727-skill-card-update", { touch: card });
      await card.getByTestId("skill-card-diff").click();
      const dialog = page.getByTestId("skill-card-diff-dialog");
      await expect(dialog).toBeVisible(WAIT);
      await expect(dialog).toContainText("SKILL.md");
      await expect(dialog).toContainText("Follow-up rule");
      if (!mobile)
        await reviewScreen(page, "0727-skill-card-update", {
          root: '[data-testid="skill-card-diff-dialog"]',
        });
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      // ---- Save: the next version, stable at once
      await card.getByTestId("skill-card-save").click();
      await expect(toastWith(page, `Saved 1.0.1 of «${TITLE}».`)).toBeVisible(WAIT);
      await expect(body).toHaveAttribute("data-state", "saved", WAIT);
      const versions = await w.ana.get(`/api/v1/skills/${skillId}/versions`);
      expect(versions.ok()).toBe(true);
      const list = (await versions.json()) as Array<{
        seq: number;
        version: string;
        changelog: string | null;
      }>;
      expect(list.map((v) => v.version).sort()).toEqual(["1.0.0", "1.0.1"]);
      expect(list.find((v) => v.version === "1.0.1")?.changelog).toBe("Added the follow-up rule");
    } finally {
      await context.close();
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("(c) a draft written after outside content carries the outside line; Source shows the body as text", async ({
    browser,
  }, info) => {
    const w = await freshWorld();
    // Nova may read the web (its owner turns internet on); the read marks the turn as having seen outside content.
    const internet = await w.ana.patch(`/api/v1/agents/${w.nova.id}/capabilities`, {
      data: { internet: true },
    });
    expect(internet.ok(), `internet on: ${internet.status()}`).toBe(true);
    const cell = await cellFor(w);
    const { context, page } = await openNovaChat(browser, w, info.project.name);
    try {
      const asked = `Read it [[call ocw_web_read {"targets":["${fakeWebUrl("doc.md")}"]}]] and make a skill from this`;
      await send(page, asked);
      const turn = await turnFor(cell, w.nova.dmId, "make a skill from this");
      expect(turn.turn?.tools ?? []).toContain(BUILTIN_TOOLS.skillDraft);
      expect(turn.turn?.tools ?? []).toContain("ocw_web_read");
      const drafted = await draftOf(cell, turn.eventId);
      expect(drafted.body).toMatchObject({ ok: true, state: "pending" });
      const card = await cardOf(page, String(drafted.body?.messageId));
      await expect(card.getByTestId("skill-card-outside")).toHaveText(OUTSIDE);
      await expect(card.getByTestId("skill-card")).toHaveAttribute("data-state", "pending");

      // ---- Source: the body as plain text (hidden characters revealed), never rendered
      await card.getByTestId("skill-card-mode").getByRole("tab", { name: "Source" }).click();
      await expect(card.getByTestId("skill-card-mode").getByRole("tab", { name: "Source" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(card.getByTestId("skill-card")).toContainText("# Supplier emails");
      await expect(card.getByTestId("skill-card").getByRole("heading", { name: TITLE })).toHaveCount(0);
      await card.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0727-skill-card-outside", { touch: card });
    } finally {
      await context.close();
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("(d) a draft holding a secret is blocked: the card names the file and line, Save is disabled, nothing is created", async ({
    browser,
  }, info) => {
    const w = await freshWorld();
    // The draft is built here; the key exists only at run time and never appears in the chat (only its file and line).
    const secretDraft = {
      ...FAKE_SKILL_DRAFT,
      files: [
        {
          path: "references/tone.md",
          text: `# Tone\n\nPlain words, no jargon.\naws_access_key_id = ${fakeKey()}\n`,
        },
      ],
    };
    const cell = await cellFor(w, { skillDraftFor: () => ({ ...secretDraft }) });
    const { context, page } = await openNovaChat(browser, w, info.project.name);
    try {
      const before = await ownSkills(w.ana, w.anaId);
      await send(page, "Keep how we write to suppliers. make a skill from this");
      const turn = await turnFor(cell, w.nova.dmId, "make a skill from this");
      const drafted = await draftOf(cell, turn.eventId);
      expect(drafted.body).toMatchObject({ ok: true, state: "blocked" });
      const card = await cardOf(page, String(drafted.body?.messageId));
      await expect(card.getByTestId("skill-card")).toHaveAttribute("data-state", "blocked");
      await expect(card.getByTestId("agent-card-status")).toContainText("Needs a fix");
      await expect(card.getByTestId("skill-card-secret")).toHaveText(
        "This draft has what looks like a secret in references/tone.md, line 4. Ask Nova to remove it, or use Edit.",
      );
      await expect(card.getByTestId("skill-card-save")).toBeDisabled();
      await expect(card.getByTestId("skill-card-edit")).toBeEnabled();
      // The view never carries the file's text, so no part of the key reaches the page.
      await expect(page.locator("body")).not.toContainText(fakeKey());
      expect(await ownSkills(w.ana, w.anaId)).toEqual(before);
      await reviewScreen(page, "0727-skill-card-blocked", { touch: card });
    } finally {
      await context.close();
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("(e) Edit on a new-skill card opens the New skill form prefilled; the card stays pending", async ({
    browser,
  }, info) => {
    const w = await freshWorld();
    const cell = await cellFor(w);
    const { context, page } = await openNovaChat(browser, w, info.project.name);
    try {
      await send(page, "Our supplier emails, please. make a skill from this");
      const turn = await turnFor(cell, w.nova.dmId, "make a skill from this");
      const drafted = await draftOf(cell, turn.eventId);
      const draftId = String(drafted.body?.draftId);
      const card = await cardOf(page, String(drafted.body?.messageId));
      await card.getByTestId("skill-card-edit").click();
      await expect(page).toHaveURL(new RegExp(`/skills/new\\?draft=${draftId}$`), WAIT);
      await expect(page.getByTestId("skill-new")).toBeVisible(WAIT);
      await expect(page.getByTestId("skill-new-title")).toHaveValue(TITLE);
      await expect(page.getByTestId("skill-new-name")).toHaveValue(NAME);

      // ---- Back in the chat the card still waits for her
      await page.goBack();
      const again = await cardOf(page, String(drafted.body?.messageId));
      await expect(again.getByTestId("skill-card")).toHaveAttribute("data-state", "pending");
      expect((await ownSkills(w.ana, w.anaId)).map((s) => s.name)).not.toContain(NAME);
    } finally {
      await context.close();
      await cell.stop();
      await w.ana.dispose();
    }
  });

  test("(f) Mia never sees Nova's chat and cannot decide its card", async ({ browser }, info) => {
    const w = await freshWorld();
    const admin = await apiAs(ADMIN);
    const miaId = await ensureMember(admin, MIA, "standard");
    const salesId = await ensureUnit(admin, "department", SALES_UNIT, null);
    await ensureUnitRole(admin, salesId, miaId, "member");
    await admin.dispose();
    // Mia has an agent of her own, so Nova's address reads as someone else's agent (not her empty state).
    await freshPersonalAgent(MIA, miaId);
    const cell = await cellFor(w);
    const mia = await apiAs(MIA);
    const { context, page } = await openAs(browser, MIA, info.project.name);
    try {
      const asked = "make a skill from this";
      await postAs(w.ana, w.nova.dmId, `Our supplier emails. ${asked}`);
      const turn = await turnFor(cell, w.nova.dmId, asked);
      const drafted = await draftOf(cell, turn.eventId);
      const messageId = String(drafted.body?.messageId);
      const card = await w.ana.get(`/api/v1/cards/${messageId}`);
      expect(card.ok()).toBe(true);
      const actionHash = ((await card.json()) as { approval?: { actionHash?: string } }).approval?.actionHash;
      expect(actionHash, "Ana's card carries its hash").toBeTruthy();

      await page.goto(`${BASE_URL}/agent/${w.nova.id}/c/${w.nova.dmId}`);
      await expect(page.getByTestId("agent-unavailable")).toBeVisible(WAIT);
      await expect(page.getByText(TITLE)).toHaveCount(0);

      const decided = await mia.post(`/api/v1/cards/${messageId}/decision`, {
        data: { outcome: "approved", actionHash },
      });
      expect([403, 404], `Mia's decision: ${decided.status()}`).toContain(decided.status());
      const read = await mia.get(`/api/v1/cards/${messageId}`);
      expect([403, 404], `Mia's read: ${read.status()}`).toContain(read.status());
      const draft = await mia.get(`/api/v1/skill-drafts/${drafted.body?.draftId}`);
      expect(draft.status()).toBe(404);
      expect((await ownSkills(w.ana, w.anaId)).map((s) => s.name)).not.toContain(NAME);
    } finally {
      await context.close();
      await cell.stop();
      await mia.dispose();
      await w.ana.dispose();
    }
  });
});
