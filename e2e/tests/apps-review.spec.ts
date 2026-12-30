import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs, SAM } from "../support/actors";
import { freshPersonalBot } from "../support/bot-tools";
import { expectNoSidewaysScroll } from "../support/layout";
import { asSuperuser } from "../support/superuser";
import type { RuntimeControls } from "../support/work-zone-connectors";
import { startFakeDevice } from "../support/work-zone-device";

import { ADMIN, shot } from "./env";

/**
 * ADR-0186: the whole loop of a tracker. People write what is wrong, at night it is read and looked into in the
 * owner's project without touching it, and in the morning the owner starts or discards each piece with one press.
 * The computer is a signed peer whose Claude Code says what this spec wants; everything else is the real thing.
 */

const NIA: Actor = { name: "Nia Vidal", email: "nia-0173@ocw.test", password: "nia-e2e-password-123" };
const guide = new URL("../../apps/api/src/modules/apps/guide/", import.meta.url);
/** The review goes on once a minute. */
const STEP = { timeout: 90_000 };
const frameOf = (page: Page) => page.getByTestId("app-frame").contentFrame();
const fenced = (answer: unknown) => `I looked at it.\n\n\`\`\`json\n${JSON.stringify(answer)}\n\`\`\``;

async function write(api: APIRequestContext, appId: string, values: Record<string, unknown>) {
  const res = await api.post(`/api/v1/apps/${appId}/rows`, {
    data: { collection: "issues", values: { status: "Open", ...values } },
  });
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { row: { id: string } }).row.id;
}
/** The next question of the review, answered by the computer. */
async function answer(runtime: RuntimeControls, appId: string, last: string | null, reply: unknown) {
  let id = "";
  await expect
    .poll(async () => {
      const { rows } = await asSuperuser<{ id: string }>(
        "select look_session_id as id from app.app_work where app_id=$1 and state='running'",
        [appId],
      );
      id = rows[0]?.id ?? "";
      return id !== "" && id !== last;
    }, STEP)
    .toBe(true);
  const turn = await runtime.turn(id);
  expect(turn).toMatchObject({ readOnly: true, connectors: null, workspace: null });
  runtime.say(id, fenced(reply));
  runtime.finish(id);
  return { id, text: turn.text };
}

test("people report, the night looks into it, and the owner only starts or discards", async ({
  browser,
}, info) => {
  test.setTimeout(420_000);
  const at = info.project.name;
  const admin = await apiAs(ADMIN);
  const niaId = await ensureMember(admin, NIA, "developer");
  const samId = await ensureMember(admin, SAM, "developer");
  const bot = await freshPersonalBot(NIA, niaId);
  const api = await apiAs(NIA);
  const his = await apiAs(SAM);
  const project = `shop-${randomUUID().slice(0, 6)}`;
  const device = await startFakeDevice(api, {
    name: "Nia's laptop",
    projectName: project,
    connectorPeer: true,
  });
  const runtime = device.runtime!;
  const nia = await openAs(browser, NIA, at);
  const sam = await openAs(browser, SAM, at);
  const page = nia.page;
  page.setDefaultTimeout(20_000);
  sam.page.setDefaultTimeout(20_000);
  let mine = "";
  try {
    const made = await api.post("/api/v1/apps", {
      data: {
        ...JSON.parse(readFileSync(new URL("example.json", guide), "utf8")),
        html: readFileSync(new URL("example.html", guide), "utf8"),
      },
    });
    const { appId } = (await made.json()) as { appId: string };
    mine = appId;
    const shared = await api.post(`/api/v1/apps/${appId}/shares`, {
      data: { shares: [{ kind: "person", id: samId, role: "use" }] },
    });
    expect(shared.status(), await shared.text()).toBe(200);
    const rows = [
      await write(his, appId, {
        title: "The total is wrong on the invoice",
        kind: "Bug",
        priority: "High",
        details: "An order of 100 € shows 121 € twice.",
      }),
      await write(his, appId, { title: "VAT added two times", kind: "Bug", priority: "High" }),
      await write(his, appId, { title: "Dark mode for the shop", kind: "Idea", priority: "Low" }),
    ];

    // Turned on once, from the app itself.
    await page.goto(`${BASE_URL}/mini-apps/${appId}`);
    await expect(frameOf(page).getByText("VAT added two times")).toBeVisible();
    await page.getByRole("button", { name: "App options" }).click();
    await page.getByTestId("app-review").click();
    const dialog = page.getByTestId("app-review-dialog");
    await expect(dialog.getByTestId("app-review-project")).toContainText(project);
    await expectNoSeriousA11y(page, "[data-testid=app-review-dialog]");
    await shot(page, `36-review-dialog-${at}`);
    await dialog.getByLabel("What matters most (optional)").fill("Anything about money comes first.");
    await dialog.getByTestId("app-review-save").click();
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "App options" }).click();
    await expect(page.getByTestId("app-review")).toHaveText("Nightly review…");
    await page.getByTestId("app-review").click();
    await expect(page.getByTestId("review-fields")).toBeVisible();
    await shot(page, `36-review-edit-${at}`);

    // The night, now.
    const { automations } = await (await api.get("/api/v1/automations?scope=mine")).json();
    const review = automations.find(
      (a: { appReview?: { appId: string } }) => a.appReview?.appId === appId,
    ) as { id: string };
    const run = () => api.post(`/api/v1/automations/${review.id}/run`, { data: {} });
    expect((await run()).status()).toBe(202);
    const label = (id: string) => id.replaceAll("-", "").slice(-8);
    const sorted = await answer(runtime, appId, null, {
      items: [
        {
          title: "Charge VAT once on invoices",
          brief: "VAT is added twice.",
          priority: 1,
          rows: rows.slice(0, 2).map(label),
        },
        { title: "Add a dark mode", brief: "People want it.", priority: 4, rows: [label(rows[2]!)] },
      ],
      same: [],
    });
    expect(sorted.text).toContain("An order of 100 € shows 121 € twice.");
    expect(sorted.text).toContain("Anything about money comes first.");

    // Whoever reported it sees that it is being looked into, without asking.
    await sam.page.goto(`${BASE_URL}/mini-apps/${appId}`);
    const theirs = frameOf(sam.page);
    await expect(theirs.getByText("Being looked into").first()).toBeVisible(STEP);
    await shot(sam.page, `36-review-row-${at}`);
    const looked = await answer(runtime, appId, sorted.id, {
      worth: true,
      title: "Charge VAT once on invoices",
      cause: "invoiceTotal() adds VAT to a price that already includes it.",
      plan: "Take the net price in invoiceTotal() and add a test with an order of 100 €.",
      files: ["src/invoice/total.ts", "src/invoice/total.test.ts"],
      risk: "Low. Only invoices use this function.",
      prompt:
        "In src/invoice/total.ts, invoiceTotal() adds VAT to a price that already includes it.\nUse the net price, and add a test: an order of 100 € net is 121 €.",
    });
    await page.goto(`${BASE_URL}/work-zone/${looked.id}`);
    await expect(page.getByTestId("composer-read-only")).toBeVisible();
    await shot(page, `36-review-session-${at}`);
    await answer(runtime, appId, looked.id, {
      worth: true,
      title: "Add a dark mode",
      cause: "The shop has one set of colours, written in each page.",
      plan: "Move the colours to one file and add a dark set.",
      files: ["src/theme.css"],
      risk: "Medium. It touches every page.",
      prompt: "Move the colours of the shop to src/theme.css and add a dark set.",
    });

    // The morning: one message, two pieces of work.
    await expect
      .poll(async () => {
        const { rows: told } = await asSuperuser(
          "select 1 from app.app_work where app_id=$1 and state='told'",
          [appId],
        );
        return told.length;
      }, STEP)
      .toBe(2);
    const { rows: chats } = await asSuperuser<{ id: string }>(
      "select conversation_id as id from app.agent_chats where origin_ref=$1",
      [review.id],
    );
    await page.goto(`${BASE_URL}/agent/${bot.id}/c/${chats[0]!.id}`);
    await expect(page.getByText("2 pieces of work are ready.")).toBeVisible();
    const card = page.getByTestId("agent-card").filter({ hasText: "Charge VAT once on invoices" });
    await expect(card.getByTestId("agent-card-finding")).toContainText("src/invoice/total.ts");
    await expect(card.getByTestId("agent-card-fields")).toContainText("Issues · 2 entries");
    await expect(card.getByTestId("agent-card-wz-prompt")).toContainText("an order of 100 € net is 121 €");
    await card.scrollIntoViewIfNeeded();
    await expectNoSidewaysScroll(page);
    await expectNoSeriousA11y(page, "[data-testid=agent-card]");
    await shot(page, `36-review-card-${at}`);

    // The same two in the inbox, and the whole prompt one tap away.
    await page.goto(`${BASE_URL}/agent/approvals`);
    const items = page.getByTestId("approval-item");
    const money = items.filter({ hasText: "Charge VAT once on invoices" });
    const dark = items.filter({ hasText: "Add a dark mode" });
    await expect(money.getByTestId("approval-item-finding")).toBeVisible();
    await expect(money.getByTestId("approval-item-prompt")).toContainText("an order of 100 € net is 121 €");
    await expect(dark).toBeVisible();
    await expectNoSidewaysScroll(page);
    await shot(page, `36-review-inbox-${at}`);
    await money.getByRole("link", { name: "See prompt" }).click();
    await expect(page.getByTestId("work-zone-finding")).toContainText("invoiceTotal() adds VAT");
    await expect(page.getByText("an order of 100 € net is 121 €")).toBeVisible();
    await expectNoSidewaysScroll(page);
    await shot(page, `36-review-page-${at}`);

    // Discard is one press.
    await page.goto(`${BASE_URL}/agent/approvals`);
    await dark.getByRole("button", { name: "Discard" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(dark.getByRole("button", { name: "Discard" })).toHaveCount(0);

    // And so is Start.
    await page.goto(`${BASE_URL}/agent/${bot.id}/c/${chats[0]!.id}`);
    await card.getByTestId("agent-card-start").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(card.getByTestId("agent-card-open-session")).toBeVisible();
    await shot(page, `36-review-started-${at}`);
    await card.getByTestId("agent-card-open-session").click();
    await expect(page).toHaveURL(/\/work-zone\/[0-9a-f-]{36}/);
    const session = page.url().split("/").at(-1)!;
    const work = await runtime.turn(session);
    expect(work.readOnly).toBe(false);
    expect(work.text).toContain("an order of 100 € net is 121 €");

    // The tracker says it by itself, to everybody.
    await expect(theirs.getByText("Being worked on")).toHaveCount(2, STEP);
    await expect(theirs.getByText("Will not be done")).toHaveCount(1);
    runtime.say(session, "Fixed, with a test.");
    runtime.finish(session);
    await page.goto(`${BASE_URL}/mini-apps/${appId}`);
    await frameOf(page)
      .getByRole("button", { name: /VAT added two times/ })
      .click();
    await frameOf(page).getByRole("button", { name: "Open the work session" }).click();
    await expect(page).toHaveURL(`${BASE_URL}/work-zone/${session}`);
    await sam.page.bringToFront();
    await theirs.getByRole("button", { name: /VAT added two times/ }).click();
    // Sam may see the state of the work, never a way into somebody's session.
    await expect(theirs.getByRole("button", { name: "Open the work session" })).toBeHidden();
    await theirs.getByRole("button", { name: /^(Close|Cancel)$/ }).click();
    const settled = await api.post(`/api/v1/work-sessions/${session}/settle`, { data: {} });
    expect(settled.ok(), await settled.text()).toBe(true);
    await expect(theirs.getByText("Work finished")).toHaveCount(2, STEP);
    await shot(sam.page, `36-review-done-${at}`);

    // Another night with nothing new says nothing.
    expect((await run()).status()).toBe(202);
    await expect
      .poll(async () => {
        const { rows: last } = await asSuperuser<{ reason: string }>(
          "select reason from app.automation_runs where automation_id=$1 order by created_at desc limit 1",
          [review.id],
        );
        return last[0]?.reason;
      }, STEP)
      .toBe("nothing_new");
    await page.goto(`${BASE_URL}/agent/${bot.id}/c/${chats[0]!.id}`);
    await expect(page.getByTestId("agent-card")).toHaveCount(2);
  } finally {
    // The people of the next journeys look at their lists of apps.
    if (mine) await api.post(`/api/v1/apps/${mine}/delete`, { data: {} });
    await nia.context.close();
    await sam.context.close();
    await device.stop().catch(() => undefined);
    await api.dispose();
    await his.dispose();
    await admin.dispose();
  }
});
