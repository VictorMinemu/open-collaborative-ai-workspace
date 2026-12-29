import { type APIRequestContext, expect, test } from "@playwright/test";
import { apiAs, BASE_URL, ensureMember, SAM } from "../support/actors";
import {
  type AgentRef,
  agentReply,
  clearAllAutomations,
  freshNamedAgent,
  reviewScreen,
  startCell,
} from "../support/agent-section";
import { waitBotReady } from "../support/automations";
import { postAs } from "../support/chat";
import type { FakeCellPlugin, MentionPayload } from "../support/fake-cell-plugin";
import { openScheduled, scheduledRow, setTimeZone, zoneContext } from "../support/scheduled";
import { ADMIN } from "./env";

/**
 * A watch end to end (ADR-0157): Sam asks his agent for it, accepts the card, a check tells him one thing with its
 * reason, the next check knows it and stays silent, and he changes how much it tells him from its row. The spec plays
 * the agent: it sends what the real plugin sends for `ocw_automation_propose` and `ocw_watch_report`.
 */
test.describe.configure({ mode: "serial" });

const MADRID = "Europe/Madrid";
const NAME = "Important mail";
const ORDER =
  "Look at Gmail. Tell me about customers waiting for an answer and unpaid invoices. Ignore newsletters.";
let admin: APIRequestContext;
let sam: APIRequestContext;
let samId: string;
let cell: FakeCellPlugin;
let agent: AgentRef;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  admin = await apiAs(ADMIN);
  samId = await ensureMember(admin, SAM, "developer");
  sam = await apiAs(SAM);
  await setTimeZone(sam, MADRID);
  await clearAllAutomations();
  cell = await startCell({ autoReply: false, autoDone: false, replyText: agentReply });
  agent = await freshNamedAgent(sam, samId, "Nova", "violet");
  await waitBotReady(sam, agent.id);
});
test.afterAll(async () => {
  await cell?.stop();
  await clearAllAutomations();
  await sam?.dispose();
  await admin?.dispose();
});

type Run = MentionPayload & { automationRun: { runId: string } };

/** Runs the watch now and reports for it, as the real cell would. */
async function check(id: string, items: Record<string, unknown>[]): Promise<Run> {
  const run = await sam.post(`/api/v1/automations/${id}/run`);
  expect(run.status(), await run.text()).toBe(202);
  const { runId } = (await run.json()) as { runId: string };
  const ev = await cell.waitFor(
    (e) => e.type === "agent.automation_run.v1" && (e.data as unknown as Run).automationRun.runId === runId,
    20_000,
  );
  const turn = ev.data as unknown as Run;
  const res = await cell.request("POST", "/watch-reports", {
    eventId: turn.eventId,
    agentId: agent.id,
    items,
    unavailable: [],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body).toMatchObject({ ok: true });
  return turn;
}

test("Sam asks for a watch, hears one thing once, and turns it down from its row", async ({
  browser,
}, info) => {
  test.setTimeout(240_000);
  const { context, page } = await zoneContext(browser, MADRID, { project: info.project.name });
  try {
    // ---- one sentence, one card
    const asked = "Avísame de los correos importantes y hazme un resumen cada mañana";
    await postAs(sam, agent.dmId, asked);
    const ev = await cell.waitFor(
      (e) => e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message.text === asked,
      20_000,
    );
    const turn = ev.data as unknown as MentionPayload;
    const proposed = await cell.request<{ ok: boolean; approvalId: string }>("POST", "/automations/propose", {
      eventId: turn.eventId,
      agentId: agent.id,
      name: NAME,
      instructions: ORDER,
      schedule: { cron: "0 9-18 * * 1-5", timeZone: MADRID },
      target: { kind: "dm" },
      watch: { summaryAt: "08:30", quiet: { from: "21:00", to: "08:00" } },
    });
    expect(proposed.body, JSON.stringify(proposed.body)).toMatchObject({ ok: true });
    await cell.reply(
      turn,
      "Miraré tu Gmail cada hora, de 9:00 a 18:00 los días laborables, y te mando un resumen a las 8:30. Acepta la tarjeta para activarlo.",
    );
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${agent.dmId}`);
    const card = page.getByTestId("agent-card").filter({ hasText: NAME });
    await expect(card).toContainText("Up to 5 alerts a day", { timeout: 20_000 });
    await expect(card).toContainText("summary at 08:30");
    await card.scrollIntoViewIfNeeded();
    await reviewScreen(page, "watch-1-card");
    await card.getByTestId("agent-card-create").click();
    await expect(card.getByTestId("agent-card-status")).toContainText("Created", { timeout: 15_000 });

    // ---- a check tells what matters and why; the next one knows it
    const list = (await (await sam.get("/api/v1/automations")).json()) as {
      automations: { id: string; name: string }[];
    };
    const id = list.automations.find((a) => a.name === NAME)?.id as string;
    const found = {
      key: "msg-1042",
      title: "Marta (Ferretería Sol) pregunta por su pedido 1042",
      reason: "Espera respuesta desde ayer y la entrega es mañana",
      urgent: true,
    };
    const run = await check(id, [found]);
    await check(id, [found]);
    await page.goto(`${BASE_URL}/agent/${agent.id}/c/${run.conversation.id}`);
    await expect(page.getByText(found.title)).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByText(found.reason)).toBeVisible();
    await reviewScreen(page, "watch-2-alert");

    // ---- its row says what it does, and its editor changes it
    await openScheduled(page, agent.id);
    const row = scheduledRow(page, id);
    await expect(row.getByTestId("scheduled-row-summary")).toContainText("Watch");
    await expect(row.getByTestId("scheduled-row-summary")).toContainText("Up to 5 alerts a day");
    await reviewScreen(page, "watch-3-scheduled");
    await row.getByTestId("scheduled-row-open").click();
    const sheet = page.getByTestId("automation-editor");
    const fields = sheet.getByTestId("watch-fields");
    await expect(fields).toBeVisible({ timeout: 15_000 });
    await expect(sheet.getByTestId("automation-runs-per-day")).toHaveCount(0);
    await expect(fields.getByTestId("watch-summaryAt")).toHaveValue("08:30");
    await fields.getByTestId("watch-alerts").fill("2");
    await fields.getByTestId("watch-summaryAt").fill("08:00");
    await fields.scrollIntoViewIfNeeded();
    await reviewScreen(page, "watch-4-editor", { root: '[data-testid="automation-editor"]' });
    await sheet.getByRole("button", { name: "Save changes" }).click();
    await expect
      .poll(async () => (await (await sam.get(`/api/v1/automations/${id}`)).json()).watch)
      .toEqual({ alertsPerDay: 2, summaryAt: "08:00", quiet: { from: "21:00", to: "08:00" } });
  } finally {
    await context.close();
  }
});
