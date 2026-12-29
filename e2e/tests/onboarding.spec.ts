import {
  type APIRequestContext,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import {
  MEMORY_LIMITS,
  PROFILE_FILE_NAME,
  PROFILE_SECTIONS,
  type ProfileSectionsValue,
  renderProfileMarkdown,
} from "../../packages/contracts/src/memory.ts";
import { onboardingAnchorText } from "../../packages/contracts/src/onboarding.ts";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import {
  addAgent,
  agentReply,
  exchange,
  messagesOf,
  removePersonalAgents,
  reviewScreen,
  startCell,
  tagOf,
} from "../support/agent-section";
import { ANA, captureHeld } from "../support/approvals-notices";
import { cellToken, freshTeamBot, openPersonalAgentChat } from "../support/bot-tools";
import { postAs } from "../support/chat";
import { seedHoldedCatalog } from "../support/connector-find";
import type { FakeCellOptions, FakeCellPlugin, MentionPayload } from "../support/fake-cell-plugin";
import { expireInterview } from "../support/interview-seed";
import { captureReview } from "../support/layout";
import { putMemoryFile } from "../support/memory";
import { noticesOf } from "../support/notices";
import { answerInterview, freshInterviewAgent, type InterviewStep } from "../support/onboarding";
import { asSuperuser } from "../support/superuser";
import { ADMIN } from "./env";

/**
 * The onboarding interview end to end (07.26-35; AGS4-01, AGS4-07; D-01…D-13, D-35, D-37, D-43, D-44, D-53, D-56,
 * D-60, D-61). On the real stack with the fake cell: creating Ana's personal agent Nova starts the interview by itself
 * (the platform anchor card, Nova's first message with the Interview chip, the strip above the composer, a turn that
 * carries the `onboarding` block and Ana's person context, no message of Ana's fabricated); question 4 arrives as a
 * question card answered through Other…; Nova's profile proposal posts the profile card, Save writes PROFILE.md in one
 * tap and renames Nova, and the next turn lists PROFILE.md first with role `profile`; first tasks are only proposed
 * (nothing exists until Ana confirms). An agent from before the interview gets the one-time offer (Not now, then
 * Start); the slash menu lists both commands, `/perfil` restarts the interview and the system's idle end ends it (the
 * owner has no Skip, Phase 35 D-16: `expireInterview` runs the product's own sweep while the page watches). Mia never
 * reaches Nova's interview, and the team bot Finanzas ignores `/perfil`. The profile card's blocked (secret, over
 * `MEMORY_LIMITS.profileBytes`: 6 KB since Phase 33 D-03), stale and Edit states are reached against the real API, and
 * only the card ever writes PROFILE.md. Nova proposes the ten D-03 sections. Phase 33 (D-01): the subtle fog sits in
 * the interview chat's tray only while the interview runs.
 *
 * Interview turns are answered by the plan-17 persona (`answerInterview`): a step is a question card, a profile
 * proposal or tool calls, and a spoken step (`{ say }`, spec-local) answers in plain words. The cell runs with bare
 * replies, so every review screen shows what a person reads; turn context is proven on the mention events. Each
 * settled screen goes through `reviewScreen` (axe, names, sideways scroll, 44 px targets below 1024, light and dark)
 * or `captureHeld` for the saved card with its toast: the 12 `0726-*` names of UI-SPEC § Screenshots of this spec.
 */

const MIA: Actor = { name: "Mia Torres", email: "mia-0726@ocw.test", password: "mia-e2e-password-123" };

const WAIT = { timeout: 30_000 };

// ---------------------------------------------------------------- the interview's words

const GREETING =
  "Hi Ana. I'm Nova. A few questions so I can help you better. What does a normal working day look like for you?";
/** The first interview message of any agent (the offer test runs Nova's and Atlas's interviews with one script). */
const GREETING_ANY = "Hi Ana. A few questions so I can help you better. What does your normal day look like?";
const Q2 = "Thanks. Which three things take most of your time each week?";
const Q3 = "Got it. Which tools do you work with every day?";
const Q4 = "How should I answer you?";
const Q4_OPTIONS = ["Short and direct", "Detailed", "In Spanish"];
const OTHER_ANSWER = "Short, in Spanish, and always with the amounts";

const A1 = "I chase unpaid invoices in the morning and close the books in the afternoon.";
const A2 = "Invoices, late payments and the monthly close.";
const A3 = "Holded and Google Sheets.";

/** The profile limit in KB, as every sentence states it (Phase 33 D-03): never a literal number. */
const PROFILE_KB = MEMORY_LIMITS.profileBytes / 1024;

/** The ten sections of Nova's proposal; "What you do" runs past four lines, so it clamps with Show more. */
const SECTIONS: ProfileSectionsValue = {
  whoYouAre: "Ana Ruiz, accounts lead for the Iberia office. Based in Madrid.",
  whatYouDo: [
    "Chases unpaid invoices every morning and agrees payment plans with late clients.",
    "Closes the books at the end of every month and prepares the cash plan for the next one.",
    "Answers the auditors' questions and keeps the supplier records up to date.",
    "Reviews every refund before it goes out and signs off the quarterly VAT summary.",
    "Coaches two junior accountants on reconciliations.",
  ].join("\n"),
  toolsYouUse: "Holded for invoices, Google Sheets for the cash plan, Gmail for clients.",
  howToTalkToYou: "Short and direct. Spanish when Ana writes in Spanish. Amounts with two decimals.",
  onMyOwn: "Draft replies, summarise threads and read invoices.",
  alwaysAskFirst: "Anything sent to a client and any payment.",
  goals: "Close every month by the 5th and halve late payments this quarter.",
  people:
    "Reports to Luis (finance director). Works daily with Marta in collections and the Holded support team.",
  howYouWrite: "Short paragraphs, no greetings in chat, numbers in tables. Signs emails «Ana».",
  whenToReachYou: "Mornings before 10 for anything urgent; otherwise a daily summary at 17:00.",
};

/** An Anthropic-style key, assembled at run time so no scanner flags this file (never a real key). */
const FAKE_KEY = ["sk", "ant", "api03", "Fk7Qm2Wp9Lr4Tz8Hb1Nc6Vd3Xs5"].join("-");

// ---------------------------------------------------------------- spec-local helpers

/** One scripted interview turn: the plan-17 steps, or plain words (`say`). */
type Turn = InterviewStep | { say: string };

/**
 * A fake cell answering interview turns from `script` (turn n of each agent answers with step n; `answerInterview`
 * keeps the counter) and every other turn with `agentReply`. A spoken step makes no call, so the cell answers with its
 * reply text; that text is looked up by the turn's event id, which this hook recorded.
 */
async function interviewCell(
  script: readonly Turn[],
  opts: Partial<FakeCellOptions> = {},
): Promise<FakeCellPlugin> {
  const hook = answerInterview(script.map((t) => ("say" in t ? { calls: [] } : t)));
  const counts = new Map<string, number>();
  const turnOf = new Map<string, number>();
  return startCell({
    onboardingAnswer: (m) => {
      const n = counts.get(m.agent.id) ?? 0;
      counts.set(m.agent.id, n + 1);
      turnOf.set(m.eventId, n);
      return hook(m);
    },
    replyText: (m) => {
      const n = turnOf.get(m.eventId);
      const step = n === undefined ? undefined : script[n];
      if (step && "say" in step) return step.say;
      return m.turn?.onboarding ? "Thanks, noted." : agentReply(m);
    },
    ...opts,
  });
}

/** Ana a standard member, her API context and id, and the admin's. */
async function anaSetup(): Promise<{ admin: APIRequestContext; ana: APIRequestContext; anaId: string }> {
  const admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "standard");
  return { admin, ana: await apiAs(ANA), anaId };
}

/**
 * Ana's only personal agent, recreated as "Nova" while no cell runs (it stays provisioning, so its interview waits):
 * `freshInterviewAgent` proves the row runs in its DM; the rename lands before the start turn names it. The interview
 * starts once a cell acks the agent ready (D-44).
 */
async function freshNova(ana: APIRequestContext, anaId: string, name = "Nova") {
  const nova = await freshInterviewAgent(ANA, anaId);
  const res = await ana.patch(`/api/v1/agents/${nova.id}`, { data: { name, color: "violet" } });
  expect(res.ok(), `name ${name}: ${res.status()} ${await res.text()}`).toBe(true);
  return nova;
}

/** The mentions the cell got in a conversation (oldest first). */
function mentionsIn(cell: FakeCellPlugin, conversationId: string): MentionPayload[] {
  return cell.events
    .filter((e) => e.type === "agent.mention.v1")
    .map((e) => e.data as unknown as MentionPayload)
    .filter((m) => m.conversation.id === conversationId);
}

/** The turn the cell got for a message of `text` in a conversation. */
async function turnFor(cell: FakeCellPlugin, conversationId: string, text: string): Promise<MentionPayload> {
  const ev = await cell.waitFor((e) => {
    if (e.type !== "agent.mention.v1") return false;
    const m = e.data as unknown as MentionPayload;
    return m.conversation.id === conversationId && m.message.text === text;
  }, 30_000);
  return ev.data as unknown as MentionPayload;
}

/** The interview's start turn: the platform anchor of `name`'s interview in the DM. */
const startTurn = (cell: FakeCellPlugin, dmId: string, name: string) =>
  turnFor(cell, dmId, onboardingAnchorText(name));

/** The interview row of an agent, as the e2e superuser reads it (no API shows `runs`). */
async function onboardingRows(agentId: string) {
  const res = await asSuperuser<{ status: string; runs: number; conversation_id: string | null }>(
    "select status, runs, conversation_id from app.agent_onboarding where agent_id = $1",
    [agentId],
  );
  return res.rows;
}

/** Deletes the agent's interview row (test-only, isolated stack): no row = the one-time offer stands (outline § 3.1). */
async function deleteOnboardingRow(agentId: string): Promise<void> {
  await asSuperuser("delete from app.agent_onboarding where agent_id = $1", [agentId]);
}

/** The bodies of the owner's open `onboarding.paused` notices for one chat (the system end's word on how to resume). */
async function pausedNotices(api: APIRequestContext, conversationId: string): Promise<string[]> {
  return (await noticesOf(api))
    .filter((n) => n.kind === "onboarding.paused" && n.link?.conversationId === conversationId)
    .map((n) => n.body ?? "");
}

async function onboardingState(api: APIRequestContext, agentId: string) {
  const res = await api.get(`/api/v1/agents/${agentId}/onboarding`);
  expect(res.ok(), `onboarding of ${agentId}: ${res.status()}`).toBe(true);
  return (await res.json()) as { status: string | null; conversationId: string | null; offered: boolean };
}

/** Ana's personal memory scope with the agent (created by the first proposal). */
async function personalScopeId(api: APIRequestContext, agentId: string): Promise<string> {
  let id: string | undefined;
  await expect
    .poll(
      async () => {
        const res = await api.get("/api/v1/memory/scopes");
        const { scopes } = (await res.json()) as {
          scopes: Array<{ id: string; kind: string; agentId?: string | null }>;
        };
        id = scopes.find((s) => s.kind === "personal" && s.agentId === agentId)?.id;
        return id !== undefined;
      },
      { ...WAIT, message: `Ana's personal scope with ${agentId}` },
    )
    .toBe(true);
  return id as string;
}

/** Ana's PROFILE.md with the agent, or null when there is none. */
async function profileFile(
  api: APIRequestContext,
  scopeId: string,
): Promise<{ id: string; version: number; content: string } | null> {
  const res = await api.get(
    `/api/v1/memory/scopes/${scopeId}/file?path=${encodeURIComponent(PROFILE_FILE_NAME)}`,
  );
  if (res.status() === 404) return null;
  expect(res.ok(), `PROFILE.md: ${res.status()}`).toBe(true);
  return (await res.json()) as { id: string; version: number; content: string };
}

/** The n-th answer the API gave the cell's `ocw_profile_propose` for an agent (polled). */
async function proposalAnswer(cell: FakeCellPlugin, agentId: string, nth = 0) {
  let body: Record<string, unknown> | null = null;
  await expect
    .poll(
      () => {
        const mine = cell.profileRequests.filter((r) => r.eventId && r.status !== 0);
        const forAgent = mine.filter((r) => mentionAgentOf(cell, r.eventId) === agentId);
        body = (forAgent[nth]?.body as Record<string, unknown> | null) ?? null;
        return body !== null;
      },
      { ...WAIT, message: `profile proposal ${nth} of ${agentId}` },
    )
    .toBe(true);
  return body as unknown as Record<string, unknown>;
}

/** The agent of the turn `eventId` (the profile body names the turn only). */
function mentionAgentOf(cell: FakeCellPlugin, eventId: string): string | null {
  const ev = cell.events.find((e) => (e.data as { eventId?: string }).eventId === eventId);
  return (ev?.data as unknown as MentionPayload | undefined)?.agent.id ?? null;
}

const toastWith = (page: Page, text: string) =>
  page.locator("[data-sonner-toast]").filter({ hasText: text }).first();
const agentMessage = (page: Page, text: string) =>
  page.locator('[data-testid="message"][data-author-kind="agent"]').filter({ hasText: text }).last();
const userMessage = (page: Page, text: string) =>
  page.locator('[data-testid="message"][data-author-kind="user"]').filter({ hasText: text }).last();
const anchorCard = (page: Page) =>
  page.locator('[data-testid="agent-card"][data-kind="generic"]').filter({ hasText: "Getting to know you" });
const profileCards = (page: Page) => page.locator('[data-testid="agent-card"][data-kind="profile"]');
const strip = (page: Page) => page.getByTestId("interview-strip");

/** The message row holding `inner` (the touch root of a card screen's checks). */
/** Nothing inside `root` is cut sideways: every clipping or scrolling box fits its content's width (a full-width
 * area that bleeds past its scroll container is clipped on both sides, which the page-level sideways check misses). */
async function expectNothingCutSideways(root: Locator): Promise<void> {
  const cut = await root.evaluate((el) =>
    [el, ...el.querySelectorAll("*")]
      .filter((x) => ["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(x).overflowX))
      .filter((x) => x.scrollWidth > x.clientWidth + 1)
      .map((x) => `${x.className}`.slice(0, 60)),
  );
  expect(cut, "regions cut sideways").toEqual([]);
}

async function rowOf(inner: Locator): Promise<string> {
  const id = await inner.locator("xpath=ancestor::*[@data-message-id][1]").getAttribute("data-message-id");
  expect(id, "the card's message").toBeTruthy();
  return `[data-message-id="${id}"]`;
}

/** Types `text` in the open composer without sending it. */
async function draft(page: Page, text: string): Promise<Locator> {
  const box = page.getByTestId("composer");
  await box.click();
  await box.fill(text);
  return box;
}

async function closeAll(...contexts: Array<BrowserContext | null | undefined>): Promise<void> {
  for (const c of contexts) await c?.close().catch(() => undefined);
}

test.describe.configure({ mode: "serial" });

test.beforeEach(() => {
  test.skip(!cellToken(), "OCW_CELL_TOKEN is not configured");
});

// ================================================================ Task 1: the interview

test.describe("the interview", () => {
  test("creating Nova starts the interview by itself, asks with a question card, saves the profile Ana confirms and proposes first tasks", async ({
    browser,
  }, info) => {
    test.setTimeout(360_000);
    const { admin, ana, anaId } = await anaSetup();
    const holded = await seedHoldedCatalog(admin);
    const nova = await freshNova(ana, anaId);
    const held = new Set<string>();
    const cell = await interviewCell(
      [
        { say: GREETING },
        { say: Q2 },
        { say: Q3 },
        { ask: { question: Q4, options: Q4_OPTIONS, allowOther: true } },
        { propose: { agentName: "Nova Prime", sections: SECTIONS } },
      ],
      { holdAgents: held },
    );
    let context: BrowserContext | null = null;
    try {
      // ---- (a) The start turn: the anchor is the platform's, the turn carries the interview and Ana's context
      const start = await startTurn(cell, nova.dmId, "Nova");
      expect(start.turn?.onboarding?.skill.name).toBe("onboarding");
      expect(start.turn?.onboarding?.personContext.displayName).toBe(ANA.name);
      expect(start.turn?.onboarding?.personContext.agentName).toBe("Nova");
      expect(start.turn?.tools ?? []).toContain("ocw_profile_propose");
      const opened = await openAs(browser, ANA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await page.clock.install();
      await openPersonalAgentChat(page, nova.id, nova.dmId);
      await expect(anchorCard(page)).toContainText(onboardingAnchorText("Nova"), WAIT);
      const first = agentMessage(page, GREETING);
      await expect(first).toBeVisible(WAIT);
      const chip = first.locator('[data-testid="origin-chip"][data-kind="onboarding"]');
      await expect(chip).toHaveText("Interview");
      await expect(strip(page)).toBeVisible(WAIT);
      await expect(strip(page)).toContainText("Getting to know you");
      if (info.project.name === "desktop") {
        await expect(strip(page)).toContainText("Answer, skip a question or ask anything.");
      }
      // D-16: the owner cannot skip the interview; the strip's only action is the resume link.
      await expect(page.getByTestId("interview-skip")).toHaveCount(0);
      await expect(strip(page).getByTestId("interview-resume")).toBeVisible();
      // Nothing in the DM is Ana's: the interview started without a message of hers (D-01, D-43).
      expect((await messagesOf(ana, nova.dmId)).filter((m) => m.authorKind === "user")).toEqual([]);
      await reviewScreen(page, "0726-interview-start");

      // ---- (b) Questions 2 and 3 in plain words; question 4 is a question card with Other…
      await exchange(ana, nova.dmId, A1);
      await exchange(ana, nova.dmId, A2);
      await exchange(ana, nova.dmId, A3);
      // The question is the card's title (its header), the options are the question-card body inside it.
      const q4 = page
        .locator('[data-testid="agent-card"]')
        .filter({ hasText: Q4 })
        .last()
        .getByTestId("question-card");
      await expect(q4).toHaveAttribute("data-state", "pending", WAIT);
      await expect(q4.getByTestId("question-option")).toHaveCount(Q4_OPTIONS.length);
      await expect(q4.getByTestId("question-other")).toBeVisible();
      await expect(strip(page)).toBeVisible();
      // Replies inside the interview are answers to Ana: no chip on them (UI-SPEC § 1.4).
      await expect(agentMessage(page, Q3).getByTestId("origin-chip")).toHaveCount(0);
      await q4.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-interview-question");
      await q4.getByTestId("question-other").click();
      await q4.getByTestId("question-other-input").fill(OTHER_ANSWER);
      await q4.getByTestId("question-other-send").click();
      await expect(q4.getByTestId("question-answer-text")).toHaveText(OTHER_ANSWER, WAIT);
      await expect(userMessage(page, OTHER_ANSWER)).toBeVisible(WAIT);

      // ---- (c) The answer's turn proposes the profile: a pending card with the name row and the ten sections
      const answerTurn = await turnFor(cell, nova.dmId, OTHER_ANSWER);
      expect(answerTurn.turn?.onboarding?.skill.name).toBe("onboarding");
      const proposed = await proposalAnswer(cell, nova.id);
      expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
      const approvalId = String(proposed.approvalId);
      const card = profileCards(page).last();
      const body = card.getByTestId("profile-card");
      await expect(body).toHaveAttribute("data-state", "pending", WAIT);
      await expect(body.getByTestId("profile-card-rename")).toContainText(
        "Rename me to «Nova Prime» when you save",
      );
      const headings = body.getByTestId("profile-card-sections").locator("dt");
      await expect(headings).toHaveText(PROFILE_SECTIONS.map((s) => s.heading));
      await expect(body).toContainText(
        "Saved only for you. Nova reads it in your chats with it. Expires in 14 days.",
      );
      await body.getByRole("button", { name: "Show more" }).first().click();
      await card.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-profile-card", { touch: await rowOf(body) });

      // ---- Save, one tap: PROFILE.md written, Nova renamed through the owner update path, the toast says so
      const cardRow = await rowOf(body);
      await body.getByTestId("profile-card-save").click();
      // The rename toast is held for the review (clock paused): captured as soon as the card reads Saved.
      await expect(toastWith(page, "Profile saved. I'm now called Nova Prime.")).toBeVisible(WAIT);
      await expect(body).toHaveAttribute("data-state", "saved", WAIT);
      await expect(body.getByTestId("profile-card-open")).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await captureHeld(page, "0726-profile-card-saved", { touch: cardRow });
      await expect(body.getByTestId("profile-card-decided")).toContainText("Saved by you");
      await expect(body.getByTestId("profile-card-decided")).not.toContainText("with changes");
      await expect(strip(page)).toHaveCount(0, WAIT);
      const renamed = await ana.get(`/api/v1/agents/${nova.id}`);
      expect(((await renamed.json()) as { name: string }).name).toBe("Nova Prime");
      const scopeId = await personalScopeId(ana, nova.id);
      const saved = await profileFile(ana, scopeId);
      expect(saved?.content).toBe(renderProfileMarkdown(SECTIONS));
      expect((await onboardingState(ana, nova.id)).status).toBe("done");
      // The decision closed the request: a second save answers already decided.
      const again = await ana.post(`/api/v1/memory/profile-proposals/${approvalId}/save`, {
        data: { baseVersion: null },
      });
      expect(again.status()).toBe(409);

      // ---- (c2) The next turn carries PROFILE.md first (role profile) and only the skill's After Save steps (WR-01:
      // the skill, led by the server's after-save note, for a few turns after Save); first tasks are proposals
      held.add(nova.id);
      const NEXT = "What can you take off my plate this week?";
      await postAs(ana, nova.dmId, NEXT);
      const next = await turnFor(cell, nova.dmId, NEXT);
      expect(next.turn?.onboarding?.skill.name).toBe("onboarding");
      expect(next.turn?.onboarding?.skill.text).toMatch(
        /^Tandem note: the person pressed Save on the profile card/u,
      );
      expect(next.turn?.onboarding?.skill.text).toContain("## After Save");
      expect(next.turn?.memoryFiles?.[0]?.path).toBe(PROFILE_FILE_NAME);
      expect(next.turn?.memoryFiles?.[0]?.role).toBe("profile");
      expect(next.turn?.tools ?? []).toEqual(
        expect.arrayContaining(["ocw_automation_propose", "ocw_connector_find"]),
      );
      const automationsBefore = (await (await ana.get("/api/v1/automations")).json()) as {
        automations: Array<{ id: string; name: string }>;
      };
      const SUMMARY = "Monday unpaid invoices summary";
      const auto = await cell.request<Record<string, unknown>>("POST", "/automations/propose", {
        eventId: next.eventId,
        agentId: nova.id,
        name: SUMMARY,
        instructions: "List the unpaid invoices sorted by due date.",
        schedule: { cron: "0 9 * * 1", timeZone: "Europe/Madrid" },
        target: { kind: "here" },
        maxRunsPerDay: 1,
      });
      expect(auto.status, JSON.stringify(auto.body)).toBe(200);
      expect(auto.body.ok, JSON.stringify(auto.body)).toBe(true);
      const find = await cell.request<Record<string, unknown>>("POST", "/connectors/find", {
        eventId: next.eventId,
        agentId: nova.id,
        query: "Holded",
      });
      expect(find.status, JSON.stringify(find.body)).toBe(200);
      expect(find.body.ok, JSON.stringify(find.body)).toBe(true);
      const result = find.body.result as {
        catalog: Array<{ name: string; state: string }>;
        card?: string;
      };
      expect(result.catalog.find((c) => c.name === holded.name)?.state).toBe("not_connected");
      expect(result.card, "one card for the tool Ana named").toBeTruthy();
      await cell.reply(next, "I posted a Monday summary and Holded for you to confirm.");
      await cell.turnDone(next, "replied");
      held.delete(nova.id);

      // Nothing exists before Ana acts: the automation card and the Holded card wait for her.
      const autoCard = page
        .getByTestId("agent-card")
        .filter({ hasText: `Create “${SUMMARY}”` })
        .last();
      await expect(autoCard.getByTestId("agent-card-create")).toBeVisible(WAIT);
      await expect(page.getByTestId("agent-card").filter({ hasText: "Holded" }).last()).toBeVisible(WAIT);
      // Ana's automations are the ones she had before this turn (an earlier project's run may have left one by this name).
      const before = automationsBefore.automations.map((a) => a.id).sort();
      const listedBefore = (await (await ana.get("/api/v1/automations")).json()) as {
        automations: Array<{ id: string }>;
      };
      expect(listedBefore.automations.map((a) => a.id).sort()).toEqual(before);

      // Ana confirms the automation: it exists; Holded stays unconnected until she connects it herself.
      await autoCard.getByTestId("agent-card-create").click();
      const confirm = page.getByTestId("agent-card-confirm");
      await expect(confirm).toBeVisible();
      await confirm.getByTestId("agent-card-confirm-submit").click();
      await expect(confirm).toBeHidden(WAIT);
      await expect
        .poll(async () => {
          const listed = (await (await ana.get("/api/v1/automations")).json()) as {
            automations: Array<{ id: string; name: string }>;
          };
          return listed.automations.filter((a) => !before.includes(a.id)).map((a) => a.name);
        }, WAIT)
        .toEqual([SUMMARY]);
      const personFind = await ana.post("/api/v1/connectors/find", { data: { query: "Holded" } });
      expect(personFind.ok(), `find as Ana: ${personFind.status()}`).toBe(true);
      const mine = (await personFind.json()) as {
        result?: { catalog: Array<{ name: string; state: string }> };
      };
      expect(mine.result?.catalog.find((c) => c.name === holded.name)?.state).toBe("not_connected");

      // ---- Open in Docs opens Ana's PROFILE.md
      await body.getByTestId("profile-card-open").click();
      await expect(page).toHaveURL(
        new RegExp(`/agent/${nova.id}/files/memory/${scopeId}/PROFILE\\.md$`),
        WAIT,
      );
      await expect(page.getByText("Close every month by the 5th").first()).toBeVisible(WAIT);
    } finally {
      await cell.stop();
      await closeAll(context);
      await ana.dispose();
      await admin.dispose();
    }
  });

  test("an agent from before the interview gets the one-time offer: Not now records it, Start starts the interview", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { admin, ana, anaId } = await anaSetup();
    // Both created while no cell runs: they stay provisioning, so the start job finds Atlas's row deleted (no anchor).
    const nova = await freshNova(ana, anaId);
    const created = await addAgent(ana, "Atlas", "emerald");
    const atlas = { agent: { id: created.id }, dmId: created.dmId };
    expect(await onboardingRows(atlas.agent.id)).toHaveLength(1);
    await deleteOnboardingRow(atlas.agent.id);
    const cell = await interviewCell([{ say: GREETING_ANY }]);
    let context: BrowserContext | null = null;
    try {
      // Nova's interview starts; Atlas has no row, so no start turn and no anchor (outline § 3.1).
      await startTurn(cell, nova.dmId, "Nova");
      await exchange(ana, atlas.dmId, "Hi Atlas, can you keep an eye on my invoices?");
      // Past the start delay (D-44) and Atlas's own start job: still nothing of an interview in its DM.
      await new Promise((r) => setTimeout(r, 8_000));
      expect((await messagesOf(ana, atlas.dmId)).filter((m) => m.origin?.kind === "onboarding")).toEqual([]);
      expect(mentionsIn(cell, atlas.dmId).filter((m) => m.turn?.onboarding)).toEqual([]);
      expect(await onboardingState(ana, atlas.agent.id)).toEqual({
        status: null,
        conversationId: null,
        offered: true,
      });

      const opened = await openAs(browser, ANA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await openPersonalAgentChat(page, atlas.agent.id, atlas.dmId);
      const offer = page.getByTestId("interview-offer");
      await expect(offer).toBeVisible(WAIT);
      await expect(offer).toContainText("Let me get to know you");
      await expect(offer).toContainText("A few questions, then a profile only you see.");
      await expect(page.getByTestId("interview-start")).toHaveText("Start");
      await expect(page.getByTestId("interview-not-now")).toHaveText("Not now");
      await reviewScreen(page, "0726-interview-offer");

      // ---- Not now: the offer leaves for good, the toast says how to start it later
      await page.getByTestId("interview-not-now").click();
      await expect(toastWith(page, "Okay. Type /profile any time to start it.")).toBeVisible(WAIT);
      await expect(offer).toHaveCount(0);
      await expect(page.getByTestId("composer")).toBeFocused();
      expect((await onboardingState(ana, atlas.agent.id)).status).toBe("skipped");
      await page.reload();
      await expect(page.getByTestId("composer")).toBeVisible(WAIT);
      await expect(page.getByTestId("interview-offer")).toHaveCount(0);

      // ---- A third run: no row again, so the offer is back; Start starts the interview in the DM
      await deleteOnboardingRow(atlas.agent.id);
      await page.reload();
      await expect(page.getByTestId("interview-offer")).toBeVisible(WAIT);
      await page.getByTestId("interview-start").click();
      await expect(strip(page)).toBeVisible(WAIT);
      await expect(page.getByTestId("interview-offer")).toHaveCount(0);
      await expect(anchorCard(page)).toContainText(onboardingAnchorText("Atlas"), WAIT);
      await expect(agentMessage(page, GREETING_ANY).getByTestId("origin-chip")).toHaveAttribute(
        "data-kind",
        "onboarding",
        WAIT,
      );
      const st = await onboardingState(ana, atlas.agent.id);
      expect(st).toEqual({ status: "running", conversationId: atlas.dmId, offered: false });
      const start = await startTurn(cell, atlas.dmId, "Atlas");
      expect(start.turn?.onboarding?.skill.name).toBe("onboarding");
    } finally {
      await cell.stop();
      await closeAll(context);
      await ana.dispose();
      await admin.dispose();
    }
  });

  test("the slash menu lists both commands, /perfil restarts the interview, the system end ends it and import only navigates", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { admin, ana, anaId } = await anaSetup();
    const nova = await freshNova(ana, anaId);
    const cell = await interviewCell([{ say: GREETING }]);
    let context: BrowserContext | null = null;
    try {
      await startTurn(cell, nova.dmId, "Nova");
      const opened = await openAs(browser, ANA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await openPersonalAgentChat(page, nova.id, nova.dmId);
      await expect(agentMessage(page, GREETING)).toBeVisible(WAIT);
      await expect(strip(page)).toBeVisible(WAIT);

      // ---- (f) No Skip (D-16): the system ends the interview, the strip leaves, later turns carry no interview
      await expect(page.getByTestId("interview-skip")).toHaveCount(0);
      await expireInterview(ana, nova.id);
      await expect(strip(page)).toHaveCount(0, WAIT);
      expect((await onboardingState(ana, nova.id)).status).toBe("skipped");
      // The system end says how to start again: one paused notice for this chat, naming /profile.
      expect(await pausedNotices(ana, nova.dmId)).toEqual([expect.stringContaining("/profile")]);
      const AFTER_END = "Remind me what you can do.";
      await exchange(ana, nova.dmId, AFTER_END);
      expect((await turnFor(cell, nova.dmId, AFTER_END)).turn?.onboarding).toBeUndefined();

      // ---- (e) "/" lists both commands, profile first
      // 07.27 (D-31, D-32): the Commands group now ends with `/compact`, followed by a Skills group with the agent's
      // effective skills (here the built-in `about-ocw` and `ocw-memory` the server lists), so the listbox reads "Commands and skills".
      const box = await draft(page, "/");
      const menu = page.getByTestId("slash-menu");
      await expect(menu).toBeVisible();
      const rows = menu.getByTestId("slash-option");
      await expect(rows).toHaveCount(5);
      await expect(menu).toHaveAccessibleName("Commands and skills");
      await expect(rows.nth(0)).toHaveAttribute("data-command", "profile");
      await expect(rows.nth(1)).toHaveAttribute("data-command", "import");
      await expect(rows.nth(2)).toHaveAttribute("data-command", "compact");
      await expect(rows.nth(2)).toContainText("/compact");
      await expect(rows.nth(3)).toHaveAttribute("data-command", "skill");
      await expect(rows.nth(3)).toContainText("/about-ocw");
      await expect(rows.nth(4)).toContainText("/ocw-memory");
      await expect(menu.locator('[data-testid="slash-option"][data-command="profile"]')).toContainText(
        "Set up my profile",
      );
      await expect(menu.locator('[data-testid="slash-option"][data-command="import"]')).toContainText(
        "Import from another assistant",
      );
      await expect(box).toHaveAttribute("aria-controls", "slash-menu");
      // The active row is the field's active descendant (no aria-expanded: a textarea does not support it).
      await expect(box).toHaveAttribute("aria-activedescendant", "slash-menu-profile");
      await expect(box).not.toHaveAttribute("aria-expanded");
      await reviewScreen(page, "0726-slash-menu");

      // "/pe" leaves "/perfil", active; Escape closes the menu and keeps the draft
      await box.fill("/pe");
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toHaveAttribute("data-command", "profile");
      await expect(rows.first()).toContainText("/perfil");
      await expect(rows.first()).toHaveAttribute("aria-selected", "true");
      await reviewScreen(page, "0726-slash-menu-filtered");
      await box.press("Escape");
      await expect(menu).toHaveCount(0);
      await expect(box).toHaveValue("/pe");

      // Sending "/perfil" is Ana's ordinary message; it restarts the interview and its turn carries the block again
      await box.fill("/perfil");
      await expect(menu).toBeVisible();
      await box.press("Enter");
      await expect(userMessage(page, "/perfil")).toBeVisible(WAIT);
      const restarted = await turnFor(cell, nova.dmId, "/perfil");
      expect(restarted.turn?.onboarding?.skill.name).toBe("onboarding");
      expect(await onboardingRows(nova.id)).toEqual([
        { status: "running", runs: 2, conversation_id: nova.dmId },
      ]);
      await expect(strip(page)).toBeVisible(WAIT);

      // Finish the restart before the end so its reply cannot satisfy the next exchange.
      await expect
        .poll(() => cell.doneReports.find((r) => r.eventId === restarted.eventId), WAIT)
        .toMatchObject({ outcome: "replied", status: 200 });

      // The system ends the restarted run too: the strip leaves, the run's own paused notice, no interview after it
      await expireInterview(ana, nova.id);
      await expect(strip(page)).toHaveCount(0, WAIT);
      expect((await onboardingState(ana, nova.id)).status).toBe("skipped");
      expect(await pausedNotices(ana, nova.dmId)).toHaveLength(2);
      const LATER = "Thanks, that's all for now.";
      await exchange(ana, nova.dmId, LATER);
      const later = await turnFor(cell, nova.dmId, LATER);
      expect(later.turn?.onboarding).toBeUndefined();
      await expect
        .poll(() => cell.doneReports.find((r) => r.eventId === later.eventId), WAIT)
        .toMatchObject({ outcome: "replied", status: 200 });

      // The import row navigates to the Import page and sends nothing.
      const before = (await messagesOf(ana, nova.dmId)).map((message) => message.id);
      const box2 = await draft(page, "/im");
      await expect(rows).toHaveCount(1);
      await rows.first().click();
      await expect(page).toHaveURL(new RegExp(`/agent/${nova.id}/import$`), WAIT);
      expect((await messagesOf(ana, nova.dmId)).map((message) => message.id)).toEqual(before);
      void box2;
    } finally {
      await cell.stop();
      await closeAll(context);
      await ana.dispose();
      await admin.dispose();
    }
  });

  test("the subtle fog sits in the interview chat's tray only while the interview runs and leaves when the system ends it", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { admin, ana, anaId } = await anaSetup();
    const nova = await freshNova(ana, anaId);
    const cell = await interviewCell([{ say: GREETING }]);
    let context: BrowserContext | null = null;
    try {
      await startTurn(cell, nova.dmId, "Nova");
      const opened = await openAs(browser, ANA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await openPersonalAgentChat(page, nova.id, nova.dmId);
      await expect(agentMessage(page, GREETING)).toBeVisible(WAIT);
      await expect(strip(page)).toBeVisible(WAIT);

      // ---- Phase 33 (D-01, UI-SPEC § 3): while the strip runs, the tray (and only the tray) carries the subtle fog
      const trayFog = page.locator("[data-chat-tray] [data-testid=fog-background][data-variant=subtle]");
      await expect(trayFog).toHaveCount(1, WAIT);
      await expect(trayFog).toHaveAttribute("aria-hidden", "true");
      await expect(page.getByTestId("message-list").locator('[data-testid="fog-background"]')).toHaveCount(0);
      await captureReview(page, `0033-interview-fog-${tagOf(info.project.name)}`);

      // ---- No Skip (D-16); the system ends it: the strip leaves and the fog fades out with it (600 ms), gone within 2 s
      await expect(page.getByTestId("interview-skip")).toHaveCount(0);
      await expireInterview(ana, nova.id);
      await expect(strip(page)).toHaveCount(0, WAIT);
      await expect(trayFog).toHaveCount(0, { timeout: 2_000 });
      await expect(page.locator('[data-chat-tray] [data-testid="fog-background"]')).toHaveCount(0);
      expect((await onboardingState(ana, nova.id)).status).toBe("skipped");
    } finally {
      await cell.stop();
      await closeAll(context);
      await ana.dispose();
      await admin.dispose();
    }
  });

  test("Mia never reaches Nova's interview, and the team bot Finanzas treats /perfil as an ordinary message", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { admin, ana, anaId } = await anaSetup();
    const miaId = await ensureMember(admin, MIA, "standard");
    const mia = await apiAs(MIA);
    // The 07.26 specs share Mia (mia-0726@ocw.test) on one database: another spec may have given her a personal agent.
    // Removing hers makes (g)'s premise hold whatever ran before: with no agent of her own, Nova's URL reads as her
    // empty state.
    await removePersonalAgents(mia, miaId);
    const nova = await freshNova(ana, anaId);
    const finanzas = await freshTeamBot(admin, "Finanzas");
    const cell = await interviewCell([{ propose: { agentName: "Nova Prime", sections: SECTIONS } }]);
    let context: BrowserContext | null = null;
    try {
      await startTurn(cell, nova.dmId, "Nova");
      const proposed = await proposalAnswer(cell, nova.id);
      expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
      const approvalId = String(proposed.approvalId);

      // ---- (g) Every Nova route answers Mia 403 or 404; nothing waits for her in Approvals
      const denied = (status: number) => [403, 404].includes(status);
      expect(denied((await mia.get(`/api/v1/agents/${nova.id}/onboarding`)).status())).toBe(true);
      expect(
        denied(
          (await mia.post(`/api/v1/agents/${nova.id}/onboarding`, { data: { action: "skip" } })).status(),
        ),
      ).toBe(true);
      expect(denied((await mia.get(`/api/v1/conversations/${nova.dmId}/messages?limit=50`)).status())).toBe(
        true,
      );
      expect(
        denied(
          (
            await mia.post(`/api/v1/memory/profile-proposals/${approvalId}/save`, {
              data: { baseVersion: null },
            })
          ).status(),
        ),
      ).toBe(true);
      const inbox = await mia.get("/api/v1/approvals?role=decider&status=pending");
      expect(inbox.ok(), `Mia's approvals: ${inbox.status()}`).toBe(true);
      const items = ((await inbox.json()) as { items: Array<{ id: string; kind: string }> }).items;
      expect(items.filter((i) => i.kind === "memory.profile" || i.id === approvalId)).toEqual([]);
      // Ana's interview and card are untouched.
      expect((await onboardingState(ana, nova.id)).status).toBe("running");

      const opened = await openAs(browser, MIA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await page.goto(`${BASE_URL}/agent/${nova.id}/c/${nova.dmId}`);
      // Mia has no agent of her own, so Nova's URL reads as her own empty state, never as someone else's agent.
      await expect(page.getByTestId("agent-empty")).toBeVisible(WAIT);
      await expect(page.getByTestId("agent-chat")).toHaveCount(0);
      await expect(page.locator("body")).not.toContainText("Nova");
      await expect(page.getByTestId("profile-card")).toHaveCount(0);
      await expect(page.getByTestId("interview-strip")).toHaveCount(0);
      await context.close();
      context = null;

      // ---- (h) Finanzas: no menu, "/perfil" is an ordinary message, no interview block, no row
      const dm = await ana.post("/api/v1/dms", { data: { participants: [{ kind: "agent", id: finanzas }] } });
      expect(dm.ok(), `Ana's DM with Finanzas: ${dm.status()} ${await dm.text()}`).toBe(true);
      const finDm = ((await dm.json()) as { id: string }).id;
      const anaPage = await openAs(browser, ANA, info.project.name);
      context = anaPage.context;
      await anaPage.page.goto(`${BASE_URL}/chat/dm/${finDm}`);
      const box = anaPage.page.getByTestId("composer");
      await expect(box).toBeVisible(WAIT);
      await box.click();
      await box.fill("/");
      // 07.27 (D-31, D-32): a team-bot DM's menu holds `/compact` and that bot's skills (the built-in ones),
      // never the owner's `/profile` or `/import`; "/perfil" matches no row, so it closes and sends as a message.
      const finMenu = anaPage.page.getByTestId("slash-menu");
      const finRows = finMenu.getByTestId("slash-option");
      await expect(finRows).toHaveCount(3, WAIT);
      await expect(finMenu).toHaveAccessibleName("Commands and skills");
      await expect(finRows.nth(0)).toHaveAttribute("data-command", "compact");
      await expect(finRows.nth(1)).toHaveAttribute("data-command", "skill");
      await expect(finRows.nth(1)).toContainText("/about-ocw");
      await expect(finRows.nth(2)).toContainText("/ocw-memory");
      await expect(finMenu.locator('[data-command="profile"], [data-command="import"]')).toHaveCount(0);
      await box.fill("/perfil");
      await expect(anaPage.page.getByTestId("slash-menu")).toHaveCount(0);
      await box.press("Enter");
      await expect(userMessage(anaPage.page, "/perfil")).toBeVisible(WAIT);
      const turn = await turnFor(cell, finDm, "/perfil");
      expect(turn.agent.id).toBe(finanzas);
      expect(turn.turn?.onboarding).toBeUndefined();
      expect(turn.turn?.tools ?? []).not.toContain("ocw_profile_propose");
      await expect(agentMessage(anaPage.page, "On it: /perfil")).toBeVisible(WAIT);
      expect(await onboardingRows(finanzas)).toEqual([]);
      expect((await ana.get(`/api/v1/agents/${finanzas}/onboarding`)).status()).toBe(404);
    } finally {
      await cell.stop();
      await closeAll(context);
      await mia.dispose();
      await ana.dispose();
      await admin.dispose();
    }
  });
});

// ================================================================ Task 2: the profile card's states

test.describe("profile card states", () => {
  test("a proposal holding a key is blocked: the card names the section, Save is disabled and nothing is written", async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { admin, ana, anaId } = await anaSetup();
    const nova = await freshNova(ana, anaId);
    const withKey: ProfileSectionsValue = {
      ...SECTIONS,
      toolsYouUse: `Holded for invoices. API token ${FAKE_KEY}`,
    };
    const cell = await interviewCell([{ propose: { sections: withKey } }]);
    let context: BrowserContext | null = null;
    try {
      await startTurn(cell, nova.dmId, "Nova");
      const proposed = await proposalAnswer(cell, nova.id);
      expect(proposed.ok, JSON.stringify(proposed)).toBe(true);
      const opened = await openAs(browser, ANA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await openPersonalAgentChat(page, nova.id, nova.dmId);
      const body = profileCards(page).last().getByTestId("profile-card");
      await expect(
        profileCards(page).last().locator('[data-testid="profile-card"][data-state="blocked"]'),
      ).toBeVisible(WAIT);
      const secret = body.getByTestId("profile-card-secret");
      await expect(secret).toHaveAttribute("role", "alert");
      await expect(secret).toHaveText(
        "This looks like a secret in “Tools you use”. Remove it with Edit, then save.",
      );
      // The strip names the section, never the value.
      expect(await secret.textContent()).not.toContain(FAKE_KEY);
      const save = body.getByTestId("profile-card-save");
      await expect(save).toBeDisabled();
      await expect(save).toHaveAttribute("aria-describedby", (await secret.getAttribute("id")) ?? "missing");
      await expect(body.getByTestId("profile-card-edit")).toBeEnabled();
      // Only the card writes PROFILE.md, and this one cannot: there is none.
      expect(await profileFile(ana, await personalScopeId(ana, nova.id))).toBeNull();
      await body.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-profile-card-secret", { touch: await rowOf(body) });
    } finally {
      await cell.stop();
      await closeAll(context);
      await ana.dispose();
      await admin.dispose();
    }
  });

  test(`an oversize profile is refused to Nova; a save over ${PROFILE_KB} KB blocks the card with the size sentence`, async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { admin, ana, anaId } = await anaSetup();
    const nova = await freshNova(ana, anaId);
    // Ten sections of 1,000 characters each: every section fits, the rendered profile is over the profile limit.
    const big = Object.fromEntries(
      PROFILE_SECTIONS.map(({ key }, i) => [
        key,
        `${"Invoice follow-up notes ".repeat(41)}${i}`.slice(0, 1_000),
      ]),
    ) as ProfileSectionsValue;
    expect(PROFILE_SECTIONS).toHaveLength(10);
    expect(new TextEncoder().encode(renderProfileMarkdown(big)).length).toBeGreaterThan(
      MEMORY_LIMITS.profileBytes,
    );
    // The start turn is held: the fake cell checks the strict contract body before sending, so the oversize proposal goes
    // straight to the route, as a model's arguments would through the real plugin, and the API's own refusal answers.
    const held = new Set<string>([nova.id]);
    const cell = await interviewCell([{ propose: { sections: SECTIONS } }], { holdAgents: held });
    let context: BrowserContext | null = null;
    try {
      const start = await startTurn(cell, nova.dmId, "Nova");
      // The oversize proposal never becomes a card: Nova reads the size sentence.
      const refused = await cell.request<Record<string, unknown>>("POST", "/profile/propose", {
        eventId: start.eventId,
        sections: big,
      });
      expect(refused.status, JSON.stringify(refused.body)).toBe(200);
      expect(refused.body).toMatchObject({ ok: false, code: "profile_too_large" });
      expect(String(refused.body.sentence)).toContain(`${PROFILE_KB} KB`);
      await cell.reply(start, "That was too long. Let me try a shorter one.");
      await cell.turnDone(start, "replied");
      held.delete(nova.id);
      await exchange(ana, nova.dmId, "Try again, shorter please.");
      const proposed = await proposalAnswer(cell, nova.id, 0);
      expect(proposed.ok, JSON.stringify(proposed)).toBe(true);

      const opened = await openAs(browser, ANA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await openPersonalAgentChat(page, nova.id, nova.dmId);
      await expect(profileCards(page)).toHaveCount(1, WAIT);
      const body = profileCards(page).last().getByTestId("profile-card");
      await expect(body).toHaveAttribute("data-state", "pending", WAIT);
      // A save whose text is over the limit (the card's text plus a tail as long as the limit itself, sent to the real
      // route): the API refuses it with 422 `profile_too_large { bytes }` and the card shows the size sentence.
      const filler = "Halve late payments this quarter. ";
      const tail = `\n## Goals\n${filler.repeat(Math.ceil(MEMORY_LIMITS.profileBytes / filler.length))}`;
      await page.route("**/api/v1/memory/profile-proposals/*/save", async (route) => {
        const sent = JSON.parse(route.request().postData() ?? "{}") as { baseVersion: number | null };
        await route.continue({
          postData: JSON.stringify({
            baseVersion: sent.baseVersion,
            content: renderProfileMarkdown(SECTIONS) + tail,
          }),
        });
      });
      const answered = page.waitForResponse(
        (r) => r.url().includes("/profile-proposals/") && r.request().method() === "POST",
      );
      await body.getByTestId("profile-card-save").click();
      const res = await answered;
      expect(res.status()).toBe(422);
      expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe("profile_too_large");
      await page.unroute("**/api/v1/memory/profile-proposals/*/save");
      const size = body.getByTestId("profile-card-size");
      await expect(size).toHaveAttribute("role", "alert", WAIT);
      await expect(size).toContainText(
        new RegExp(
          `^This profile is [\\d.]+ KB, over the ${PROFILE_KB} KB limit\\. Shorten it with Edit, then save\\.$`,
        ),
      );
      await expect(
        profileCards(page).last().locator('[data-testid="profile-card"][data-state="blocked"]'),
      ).toBeVisible();
      // The frame's pill reads the same state as the body (UI-SPEC § 2.1: blocked, secret or size, "Needs a fix").
      const pill = profileCards(page).last().getByTestId("agent-card-status");
      await expect(pill).toHaveText("Needs a fix");
      await expect(pill).toHaveAttribute("data-status", "failed");
      await expect(body.getByTestId("profile-card-save")).toBeDisabled();
      await expect(body.getByTestId("profile-card-edit")).toBeEnabled();
      expect(await profileFile(ana, await personalScopeId(ana, nova.id))).toBeNull();
      await body.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-profile-card-size", { touch: await rowOf(body) });
    } finally {
      await cell.stop();
      await closeAll(context);
      await ana.dispose();
      await admin.dispose();
    }
  });

  test("after Ana edits PROFILE.md the card is stale: Save answers it, Edit opens the conflict view, Keep mine and Use theirs save her choice", async ({
    browser,
  }, info) => {
    test.setTimeout(300_000);
    const mobile = info.project.name === "mobile";
    const { admin, ana, anaId } = await anaSetup();
    const nova = await freshNova(ana, anaId);
    const SECOND: ProfileSectionsValue = { ...SECTIONS, goals: "Close every month by the 3rd." };
    const cell = await interviewCell([
      { propose: { sections: SECTIONS } },
      { propose: { sections: SECOND } },
    ]);
    let context: BrowserContext | null = null;
    try {
      await startTurn(cell, nova.dmId, "Nova");
      expect((await proposalAnswer(cell, nova.id, 0)).ok).toBe(true);
      await exchange(ana, nova.dmId, "One more thing: I want to close by the 3rd.");
      expect((await proposalAnswer(cell, nova.id, 1)).ok).toBe(true);
      const scopeId = await personalScopeId(ana, nova.id);

      const opened = await openAs(browser, ANA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await openPersonalAgentChat(page, nova.id, nova.dmId);
      await expect(profileCards(page)).toHaveCount(2, WAIT);
      const older = profileCards(page).nth(0).getByTestId("profile-card");
      const newer = profileCards(page).nth(1).getByTestId("profile-card");
      await expect(newer).toHaveAttribute("data-state", "pending", WAIT);

      // ---- Ana writes her own PROFILE.md in Files (the person keeps full edit there, D-56)
      const MINE = "## Who you are\nAna Ruiz, accounts lead. I wrote this myself.\n";
      await putMemoryFile(ana, scopeId, PROFILE_FILE_NAME, MINE);
      expect((await profileFile(ana, scopeId))?.version).toBe(1);

      // ---- Save on the card she still sees: the API answers the version conflict, the card turns stale
      await newer.getByTestId("profile-card-save").click();
      const stale = newer.getByTestId("profile-card-stale");
      await expect(stale).toHaveText(
        "Your profile changed since Nova wrote this. Edit to choose what to keep.",
        WAIT,
      );
      await expect(newer).toHaveAttribute("data-state", "stale");
      await expect(profileCards(page).nth(1).getByTestId("agent-card-status")).toHaveText("Changed");
      await expect(newer.getByTestId("profile-card-save")).toHaveCount(0);
      expect((await profileFile(ana, scopeId))?.content).toBe(MINE);
      await newer.scrollIntoViewIfNeeded();
      await reviewScreen(page, "0726-profile-card-stale", { touch: await rowOf(newer) });

      // ---- Edit opens the conflict view: the current profile against this card
      await newer.getByTestId("profile-card-edit").click();
      const dialog = page.getByTestId("profile-edit-dialog");
      await expect(dialog).toBeVisible();
      const conflict = dialog.getByTestId("profile-edit-conflict");
      await expect(conflict).toBeVisible(WAIT);
      await expect(conflict).toContainText("Your profile changed since Nova wrote this.");
      // Side by side on a wide dialog (the two column labels), one stacked diff on a phone (named by both sides).
      const diff = conflict.getByTestId("memory-diff");
      await expect(diff).toHaveAttribute("data-layout", mobile ? "unified" : "split", WAIT);
      if (mobile) {
        await expect(diff.getByRole("textbox", { name: "Current profile to This card" })).toBeVisible();
      } else {
        await expect(diff).toContainText("Current profile");
        await expect(diff).toContainText("This card");
      }
      await expect(conflict).toContainText("Saves this card's text, with your edits, as your profile.");
      await expect(conflict).toContainText("Keeps your current profile and shows it here to edit.");
      await expectNothingCutSideways(dialog);
      await reviewScreen(page, "0726-profile-edit-conflict", {
        root: '[data-testid="profile-edit-dialog"]',
        touch: '[data-testid="profile-edit-dialog"]',
      });

      // Keep mine: this card's text becomes her profile, over the version she wrote
      await conflict.getByRole("button", { name: "Keep mine" }).click();
      await expect(dialog).toBeHidden(WAIT);
      await expect(toastWith(page, "Profile saved.")).toBeVisible(WAIT);
      await expect(newer).toHaveAttribute("data-state", "saved", WAIT);
      await expect(newer.getByTestId("profile-card-decided")).toContainText("Saved by you");
      const kept = await profileFile(ana, scopeId);
      expect(kept?.version).toBe(2);
      expect(kept?.content).toBe(renderProfileMarkdown(SECOND));

      // ---- The older card is stale too (reloaded: the server says so); Use theirs edits the current profile
      await page.reload();
      await expect(older).toHaveAttribute("data-state", "stale", WAIT);
      await older.getByTestId("profile-card-edit").click();
      await expect(dialog.getByTestId("profile-edit-conflict")).toBeVisible(WAIT);
      await dialog.getByRole("button", { name: "Use theirs" }).click();
      const editor = dialog.getByRole("textbox", { name: "Your profile, Markdown" });
      await expect(editor).toBeVisible(WAIT);
      // The editor holds the current profile (version 2, this card's text kept above), not the older card's.
      await expect(editor).toContainText("## Who you are");
      await appendLine(editor, page, "Prefers calls before 10.");
      // At the end of the document the current profile's lines are rendered (its goals among them), then hers.
      await expect(editor).toContainText("Close every month by the 3rd.");
      await expect(editor).toContainText("Prefers calls before 10.");
      await dialog.getByTestId("profile-edit-save").click();
      await expect(dialog).toBeHidden(WAIT);
      await expect(older).toHaveAttribute("data-state", "saved", WAIT);
      await expect(older.getByTestId("profile-card-decided")).toContainText("Saved by you with changes");
      const edited = await profileFile(ana, scopeId);
      expect(edited?.version).toBe(3);
      // Her line is the last one, after the current profile kept whole.
      expect(edited?.content.startsWith(renderProfileMarkdown(SECOND).trimEnd())).toBe(true);
      expect(edited?.content.trimEnd().endsWith("\nPrefers calls before 10.")).toBe(true);
    } finally {
      await cell.stop();
      await closeAll(context);
      await ana.dispose();
      await admin.dispose();
    }
  });

  test(`Edit shows the name, the editor and the size; over ${PROFILE_KB} KB it refuses and saves nothing; Not now closes the card`, async ({
    browser,
  }, info) => {
    test.setTimeout(240_000);
    const { admin, ana, anaId } = await anaSetup();
    const nova = await freshNova(ana, anaId);
    const cell = await interviewCell([{ propose: { agentName: "Nova Prime", sections: SECTIONS } }]);
    let context: BrowserContext | null = null;
    try {
      await startTurn(cell, nova.dmId, "Nova");
      expect((await proposalAnswer(cell, nova.id)).ok).toBe(true);
      const opened = await openAs(browser, ANA, info.project.name);
      context = opened.context;
      const page = opened.page;
      await openPersonalAgentChat(page, nova.id, nova.dmId);
      const body = profileCards(page).last().getByTestId("profile-card");
      await expect(body).toHaveAttribute("data-state", "pending", WAIT);

      // ---- Edit: "Name for me", the editor on the card's Markdown and the size footer
      await body.getByTestId("profile-card-edit").click();
      const dialog = page.getByTestId("profile-edit-dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("heading", { name: "Edit your profile" })).toBeVisible();
      await expect(dialog).toContainText(
        "Only you and Nova see it. It's saved in your private memory as PROFILE.md.",
      );
      await expect(dialog.getByLabel("Name for me")).toHaveValue("Nova Prime");
      const editor = dialog.getByRole("textbox", { name: "Your profile, Markdown" });
      await expect(editor).toBeVisible(WAIT);
      await expect(editor).toContainText("## Who you are");
      await expect(dialog).toContainText(new RegExp(`[\\d.]+ KB of ${PROFILE_KB} KB`));
      await expectNothingCutSideways(dialog);
      await reviewScreen(page, "0726-profile-edit", {
        root: '[data-testid="profile-edit-dialog"]',
        touch: '[data-testid="profile-edit-dialog"]',
      });

      // ---- Past the limit: the editor refuses before any request, the draft stays, nothing is written
      let saves = 0;
      page.on("request", (r) => {
        if (r.url().includes("/profile-proposals/") && r.method() === "POST") saves++;
      });
      const filler = "Halve late payments this quarter. ";
      await appendLine(editor, page, filler.repeat(Math.ceil(MEMORY_LIMITS.profileBytes / filler.length)), {
        paste: true,
      });
      await dialog.getByTestId("profile-edit-save").click();
      await expect(
        dialog.getByText(`Profiles can be up to ${PROFILE_KB} KB. Shorten it and save again.`),
      ).toBeVisible(WAIT);
      await expect(dialog).toBeVisible();
      expect(saves).toBe(0);
      expect(await profileFile(ana, await personalScopeId(ana, nova.id))).toBeNull();

      // Close without saving (the editor asks first), then Not now: the card is not saved
      await page.keyboard.press("Escape");
      const discard = page.getByRole("button", { name: "Discard" });
      if (await discard.isVisible().catch(() => false)) await discard.click();
      else {
        await dialog.getByRole("button", { name: "Cancel" }).click();
        if (await discard.isVisible().catch(() => false)) await discard.click();
      }
      await expect(dialog).toBeHidden(WAIT);
      await body.getByTestId("profile-card-not-now").click();
      await expect(body).toHaveAttribute("data-state", "not-saved", WAIT);
      await expect(body).toContainText("Not saved. Type /profile to go through it again.");
      await expect(body.getByTestId("profile-card-save")).toHaveCount(0);
      expect(await profileFile(ana, await personalScopeId(ana, nova.id))).toBeNull();
      const agent = (await (await ana.get(`/api/v1/agents/${nova.id}`)).json()) as { name: string };
      expect(agent.name).toBe("Nova");
    } finally {
      await cell.stop();
      await closeAll(context);
      await ana.dispose();
      await admin.dispose();
    }
  });
});

/**
 * Puts the caret at the end of the CodeMirror document with its own document-end key (Mod-End: the document can be
 * longer than the lines CodeMirror renders, so no DOM selection on the last rendered line) and adds `text` as a new
 * last line, typed or pasted.
 */
async function appendLine(
  editor: Locator,
  page: Page,
  text: string,
  opts: { paste?: boolean } = {},
): Promise<void> {
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  // The last line is rendered and active once the caret is at the document's end.
  await expect
    .poll(() =>
      editor.evaluate((el) => {
        const lines = el.querySelectorAll(".cm-line");
        return lines[lines.length - 1]?.classList.contains("cm-activeLine") ?? false;
      }),
    )
    .toBe(true);
  if (opts.paste) await page.keyboard.insertText(`\n${text}`);
  else {
    await page.keyboard.press("Enter");
    await page.keyboard.type(text);
  }
}
