import { type APIRequestContext, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { chatsOf, freshPersonalAgent, reviewScreen, send } from "../support/agent-section";
import { waitBotReady } from "../support/automations";
import { cellToken } from "../support/bot-tools";
import { FakeCellPlugin, type MentionPayload } from "../support/fake-cell-plugin";
import { skipInterview } from "../support/skills";
import { asSuperuser } from "../support/superuser";
import { ADMIN, API_URL } from "./env";

/**
 * Messages between people through their agents, end to end (ADR-0151), with two people signed in at once against the
 * real API. The fake cell plays both agents: it calls `ocw_teammate` with what the person said, and answers a delivered
 * request like a model would. Rosa asks Hugo; Hugo decides on the card, trusts Rosa, takes it back in Settings, gives it
 * again in the chat, and answers in person. Everything between the two stays in one chat on Hugo's side.
 */
const WAIT = { timeout: 20_000 };
const ROSA: Actor = { name: "Rosa Gil", email: "rosa-0151@ocw.test", password: "rosa-0151-password-1" };
const HUGO: Actor = { name: "Hugo Mora", email: "hugo-0151@ocw.test", password: "hugo-0151-password-1" };

type Call = Record<string, unknown>;
type Requested = MentionPayload & { turn?: { personRequest?: { requestId: string; text: string } } };

/** Both agents: what a careful model does with these few sentences. */
class Agents extends FakeCellPlugin {
  private async teammate(m: MentionPayload, call: Call) {
    const res = await this.request<{
      status: string;
      text: string;
      requests?: Array<Record<string, string>>;
    }>("POST", "/teammate", { eventId: m.eventId, agentId: m.agent.id, call });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  }

  override async onEvent(...args: Parameters<FakeCellPlugin["onEvent"]>): Promise<void> {
    const [type, data] = args;
    if (type !== "agent.mention.v1") return super.onEvent(type, data);
    const m = data as unknown as Requested;
    await this.reply(m, await this.answer(m));
    await this.turnDone(m, "replied");
  }

  private async answer(m: Requested): Promise<string> {
    const request = m.turn?.personRequest;
    if (request)
      return request.text.includes("material") ? "Llega el jueves a las 9:30." : "Sí, está reservada.";
    const text = m.message.text;
    const ask = /^(?:Pregúntale|Pídele) a (\p{L}+):? (.+)$/u.exec(text);
    if (ask) {
      const kind = text.startsWith("Pregúntale") ? "question" : "request";
      const out = await this.teammate(m, { action: "send", person: ask[1], kind, message: ask[2] });
      return out.status === "sent" ? `Se lo he dicho a ${ask[1]}. Te aviso cuando conteste.` : out.text;
    }
    const trusted = /a lo que me pida (\p{L}+) tú tira sin preguntarme$/u.exec(text);
    if (trusted) {
      const out = await this.teammate(m, { action: "trust", person: trusted[1], level: "always" });
      return out.status === "trust_saved" ? "Hecho." : out.text;
    }
    return "Vale.";
  }
}

interface Person {
  api: APIRequestContext;
  id: string;
  agent: { id: string; dmId: string };
}

async function person(admin: APIRequestContext, who: Actor): Promise<Person> {
  const id = await ensureMember(admin, who, "standard");
  const agent = await freshPersonalAgent(who, id);
  const api = await apiAs(who);
  await skipInterview(api, agent.id);
  await waitBotReady(api, agent.id);
  return { api, id, agent };
}

const chatUrl = (p: Person, chatId: string) => `${BASE_URL}/agent/${p.agent.id}/c/${chatId}`;
const cards = (page: Page) => page.getByTestId("person-request");
const lastCard = (page: Page) => cards(page).last();

test.describe.configure({ mode: "serial" });

test.describe("a colleague's request through the agents (ADR-0151)", () => {
  let cell: Agents;
  let rosa: Person;
  let hugo: Person;
  const open: BrowserContext[] = [];

  test.beforeAll(async () => {
    cell = new Agents({
      apiUrl: API_URL,
      token: cellToken(),
      autoAck: true,
      autoReply: false,
      autoDone: false,
    });
    await cell.start();
    const admin = await apiAs(ADMIN);
    rosa = await person(admin, ROSA);
    hugo = await person(admin, HUGO);
    await asSuperuser("delete from app.person_trust where owner_id = any($1::uuid[])", [[rosa.id, hugo.id]]);
    await admin.dispose();
  });

  test.afterAll(async () => {
    for (const c of open) await c.close();
    await cell?.stop();
    await rosa?.api.dispose();
    await hugo?.api.dispose();
  });

  test("asks, answers back in the same chat, and trust is given and taken back in one tap", async ({
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const project = info.project.name;
    const r = await openAs(browser, ROSA, project);
    const h = await openAs(browser, HUGO, project);
    open.push(r.context, h.context);

    // Rosa asks in her own chat with her agent.
    await r.page.goto(chatUrl(rosa, rosa.agent.dmId));
    await send(r.page, "Pregúntale a Hugo ¿A qué hora llega el material?");
    await expect(r.page.getByText("Se lo he dicho a Hugo.")).toBeVisible(WAIT);

    // Hugo: one chat about Rosa, a short card, nothing done yet.
    const chatWithRosa = async () =>
      (await chatsOf(hugo.api, hugo.agent.id)).filter((c) => c.title === ROSA.name);
    await expect.poll(async () => (await chatWithRosa()).length, WAIT).toBe(1);
    const chat = (await chatWithRosa())[0]?.id as string;
    await h.page.goto(chatUrl(hugo, chat));
    await expect(lastCard(h.page)).toHaveAttribute("data-phase", "waiting", WAIT);
    await expect(lastCard(h.page)).toContainText("Te pregunta");
    await expect(h.page.getByText(/ninguna acción/u)).toHaveCount(0);
    await reviewScreen(h.page, "0151-request-waiting", { touch: '[data-testid="person-request"]' });

    // "Always for Rosa": the agent answers now, and Rosa reads it where she asked.
    await lastCard(h.page).getByTestId("person-request-always").click();
    await expect(lastCard(h.page)).toHaveAttribute("data-phase", "answered", WAIT);
    await expect(lastCard(h.page)).toContainText("Llega el jueves a las 9:30.");
    await expect(r.page.getByText("Llega el jueves a las 9:30.")).toBeVisible(WAIT);
    await expect(r.page.getByText("El agente de Hugo Mora")).toBeVisible();
    await reviewScreen(h.page, "0151-request-answered", { touch: '[data-testid="person-request"]' });
    await reviewScreen(r.page, "0151-answer-received");

    // The next one starts by itself, in the same chat.
    await send(r.page, "Pídele a Hugo: Confírmame que la sala está reservada");
    await expect(cards(h.page)).toHaveCount(2, WAIT);
    await expect(lastCard(h.page)).toHaveAttribute("data-phase", "answered", WAIT);
    await expect(r.page.getByText("Sí, está reservada.")).toBeVisible(WAIT);
    expect(await chatWithRosa()).toHaveLength(1);
    await reviewScreen(h.page, "0151-request-thread", { touch: '[data-testid="person-request"]' });

    // Taken back in Settings, one hop from the card.
    await lastCard(h.page).getByRole("link", { name: "Cambiar" }).click();
    const row = h.page.getByTestId("people-trust-row").filter({ hasText: ROSA.name });
    await expect(row).toHaveAttribute("data-level", "always", WAIT);
    await reviewScreen(h.page, "0151-settings-people", { touch: '[data-testid="people-trust"]' });
    await row.getByTestId("people-trust-level").click();
    await h.page.getByRole("option", { name: "Ask me" }).click();
    await expect(h.page.getByTestId("people-trust-empty")).toBeVisible(WAIT);

    // So the next one waits, and Hugo answers it himself.
    await send(r.page, "Pregúntale a Hugo ¿Vienes a la comida?");
    await h.page.goto(chatUrl(hugo, chat));
    await expect(cards(h.page)).toHaveCount(3, WAIT);
    await expect(lastCard(h.page)).toHaveAttribute("data-phase", "waiting", WAIT);
    await lastCard(h.page).getByTestId("person-request-write").click();
    await lastCard(h.page).getByTestId("person-request-text").fill("Sí, llego a las dos.");
    await reviewScreen(h.page, "0151-request-writing", { touch: '[data-testid="person-request"]' });
    await lastCard(h.page).getByTestId("person-request-answer-send").click();
    await expect(lastCard(h.page)).toHaveAttribute("data-phase", "answered", WAIT);
    await expect(r.page.getByText("Sí, llego a las dos.")).toBeVisible(WAIT);

    // And given again just by saying it, as people dictate. One line stays, with Undo.
    await h.page.goto(chatUrl(hugo, hugo.agent.dmId));
    await send(h.page, "vale y a lo que me pida rosa tú tira sin preguntarme");
    const receipt = h.page.getByTestId("person-trust-receipt").last();
    await expect(receipt).toContainText(`Haré lo que pida ${ROSA.name} sin preguntarte`, WAIT);
    await expect(h.page.getByText("Hecho.")).toBeVisible(WAIT);
    const levels = async () => {
      const list = await (await hugo.api.get("/api/v1/person-trust")).json();
      return (list.people as Array<{ level: string }>).map((p) => p.level);
    };
    expect(await levels()).toEqual(["always"]);
    await reviewScreen(h.page, "0151-trust-by-talking", { touch: '[data-testid="person-trust-receipt"]' });
    await receipt.getByTestId("person-trust-undo").click();
    await expect(receipt).toContainText("Ya no se aplica", WAIT);
    expect(await levels()).not.toContain("always");
    await reviewScreen(h.page, "0151-trust-undone");
  });

  test("an admin sets the most members may allow", async ({ browser }, info) => {
    const { context, page } = await openAs(browser, ADMIN, info.project.name);
    open.push(context);
    await page.goto(`${BASE_URL}/settings/bot-policy`);
    const select = page.getByTestId("policy-person-messages");
    await expect(select).toBeVisible(WAIT);
    await select.scrollIntoViewIfNeeded();
    await reviewScreen(page, "0151-settings-organization", { touch: false });
  });
});
