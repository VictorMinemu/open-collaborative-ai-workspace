import { randomUUID } from "node:crypto";
import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import type { ConnectLanguage } from "../../packages/contracts/src/connect";
import {
  type ConnectCopyKey,
  connectText,
  hasForbiddenConnectWord,
} from "../../packages/contracts/src/connect-copy";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, expectChannelLanding, userIdOf } from "../support/actors";
import { connectionStatus, seedNotionCatalog } from "../support/connect";
import { expectNoSidewaysScroll, expectTouchTargets } from "../support/layout";
import { type RuntimeControls, startTicketService } from "../support/work-zone-connectors";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import {
  createTeamProject,
  linkRepo,
  removeTeamProject,
  setAudience,
  shareDevice,
  type TeamProject,
} from "../support/work-zone-projects";
import { ADMIN, shot } from "./env";

/**
 * Phase 07.42-17 (ADR-0117 §3, §4, §6; 07.41-UI-SPEC "Work Zone rendering"): connected services in a Work Zone session,
 * in a real browser against the real API, on a phone (375 × 812) and a desktop (1280 × 800), in English and in Spanish.
 *
 * Ana writes a prompt in a session that Ben also reads. Her Claude Code (a signed peer that sends the daemon's real
 * frames) uses her Zendesk account: a search shows as one row with whose account it was, a new ticket waits for her,
 * runs once when she allows it and never when she does not, a long one has to be read first, one is answered from the
 * approvals page, and Notion is connected with one tap that comes back to the same card. Ben sees all of it happen and
 * never a button, an account's name or a word of what is sent.
 *
 * The ticket service is a remote MCP server of this spec's own that counts what reaches it. Fakes only.
 */

// The sign-in's address is the one the API knows the fake provider by (scripts/e2e-isolated.sh).
test.use({
  launchOptions: { args: ["--host-resolver-rules=MAP fake-mcp 127.0.0.1"] },
  trace: "off",
  video: "off",
  screenshot: "off",
});
test.describe.configure({ mode: "serial" });

const ANA: Actor = { name: "Ana García", email: "ana-0742@ocw.test", password: "ana-e2e-password-123" };
const BEN: Actor = { name: "Ben Ortega", email: "ben-0742@ocw.test", password: "ben-e2e-password-123" };
const LABEL = "ana.garcia.atencion.al.cliente@tienda.example";
const SERVICE = "Zendesk Customer Support Europe";
const WAIT = { timeout: 20_000 };

const SIZES = [
  { width: 375, height: 812 },
  { width: 1280, height: 800 },
] as const;
const SAY = {
  en: {
    title: "Customer replies",
    prompt: "Look for Marta's ticket about the delayed order and answer her.",
    found: "I found three tickets. Marta still has no answer, so I'll open one for her refund.",
    subject: "Refund for Marta's delayed order",
    second: "Close every old ticket",
    long: "Hello Marta,\n\nYour order left our warehouse late and that is our fault.",
    line: "We will refund the shipping costs of order 4821 to the card you paid with.",
    end: "Thank you for your patience. The support team",
    connect: "I also need your notes. Connect Notion and I'll go on.",
    done: "Done: Marta has her answer and Notion is connected.",
  },
  es: {
    title: "Respuestas a clientes",
    prompt: "Busca el ticket de Marta sobre el pedido retrasado y contéstale.",
    found: "He encontrado tres tickets. Marta sigue sin respuesta, así que abriré uno para su reembolso.",
    subject: "Reembolso del pedido retrasado de Marta",
    second: "Cerrar todos los tickets antiguos",
    long: "Hola, Marta:\n\nTu pedido salió tarde de nuestro almacén y es culpa nuestra.",
    line: "Te devolveremos los gastos de envío del pedido 4821 a la tarjeta con la que pagaste.",
    end: "Gracias por tu paciencia. El equipo de atención al cliente",
    connect: "También necesito tus notas. Conecta Notion y sigo.",
    done: "Listo: Marta tiene su respuesta y Notion está conectado.",
  },
} as const;

let admin: APIRequestContext;
let ana: APIRequestContext;
let benId = "";
let device: FakeDeviceHandle;
let runtime: RuntimeControls;
let tickets: Awaited<ReturnType<typeof startTicketService>>;
let serverId = "";
let shop: TeamProject | undefined;

test.beforeAll(async () => {
  test.setTimeout(180_000);
  admin = await apiAs(ADMIN);
  const anaId = await ensureMember(admin, ANA, "developer");
  benId = await ensureMember(admin, BEN, "standard");
  ana = await apiAs(ANA);
  tickets = await startTicketService();
  const created = await admin.post("/api/v1/mcp-servers", {
    data: {
      name: SERVICE,
      transport: "streamable-http",
      url: tickets.url,
      authMode: "per_member_secret",
      memberHeaderName: "Authorization",
      memberHeaderPrefix: "Bearer ",
      personalAllowed: true,
    },
  });
  expect(created.ok(), await created.text()).toBe(true);
  serverId = ((await created.json()) as { id: string }).id;
  const account = await ana.post(`/api/v1/connectors/${serverId}/accounts`, {
    data: { label: LABEL, secret: "synthetic-key" },
  });
  expect(account.status(), await account.text()).toBe(200);
  await expect
    .poll(async () => (await (await ana.get(`/api/v1/connectors/${serverId}`)).json()).tools?.length, WAIT)
    .toBe(2);
  device = await startFakeDevice(ana, {
    name: "Studio Mac",
    projectName: `shop-${randomUUID().slice(0, 6)}`,
    connectorPeer: true,
  });
  if (!device.runtime) throw Error("Missing the scripted runtime");
  runtime = device.runtime;
  shop = await createTeamProject(admin, {
    name: "Online shop",
    members: [{ userId: anaId }, { userId: benId }],
  });
  // Ana is an ordinary developer: the admin links her folder, once she has shared the device with him.
  await shareDevice(ana, device.deviceId, await userIdOf(admin));
  await linkRepo(admin, shop.unitId, device.projectId);
});

test.afterAll(async () => {
  if (serverId) await admin.delete(`/api/v1/mcp-servers/${serverId}?clearConnections=true`).catch(() => null);
  if (shop) await removeTeamProject(admin, shop).catch(() => undefined);
  await device?.stop().catch(() => undefined);
  await tickets?.stop();
  await ana?.dispose();
  await admin?.dispose();
});

/** A person signed in through the login form, at one size and in one language. */
async function open(
  browser: Browser,
  user: Actor,
  viewport: { width: number; height: number },
  language: ConnectLanguage,
): Promise<{ context: BrowserContext; page: Page }> {
  const phone = viewport.width < 768;
  const context = await browser.newContext({
    viewport,
    locale: language === "es" ? "es-ES" : "en-US",
    colorScheme: "light",
    reducedMotion: "reduce",
    ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { deviceScaleFactor: 2 }),
  });
  const page = await context.newPage();
  await page.goto(`${BASE_URL}/login?next=/chat`);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page
    .getByTestId("login-form")
    .getByRole("button", { name: /sign in|log in/i })
    .click();
  await expectChannelLanding(page);
  return { context, page };
}

for (const size of SIZES)
  for (const language of ["en", "es"] as const)
    test(`${size.width} × ${size.height}, ${language}: read, allow, refuse, a long one, the approvals page and a sign-in`, async ({
      browser,
    }) => {
      test.setTimeout(240_000);
      const say = SAY[language];
      const t = (key: ConnectCopyKey, vars: Record<string, string | number> = {}) =>
        connectText(language, key, vars);
      const phone = size.width < 768;
      const take = async (page: Page, name: string) => {
        const label = `${name}-${size.width}-${language}`;
        await shot(page, label);
        if (name === "11-connect-author" && process.env.OCW_KEYS_PRIVATE !== "1") {
          await test.info().attach(label, {
            body: await page.screenshot({ animations: "disabled", scale: "css" }),
            contentType: "image/png",
          });
        }
      };
      const created = () => tickets.calls.filter((c) => c.tool === "create_ticket");
      tickets.calls.length = 0;
      await seedNotionCatalog(admin);

      const session = await ana.post("/api/v1/work-sessions", {
        data: {
          projectId: device.projectId,
          runtime: "claude-code",
          permissionMode: "default",
          title: say.title,
        },
      });
      expect(session.ok(), await session.text()).toBe(true);
      const { id } = (await session.json()) as { id: string };
      const contexts: BrowserContext[] = [];
      try {
        await setAudience(ana, id, { kind: "people", userIds: [benId] });
        const a = await open(browser, ANA, size, language);
        const b = await open(browser, BEN, size, language);
        contexts.push(a.context, b.context);
        const [page, other] = [a.page, b.page];
        for (const p of [page, other]) {
          await p.goto(`${BASE_URL}/work-zone/${id}`);
          await expect(p.getByTestId("session-view")).toHaveAttribute("data-status", "idle", WAIT);
        }
        const stream = (p: Page) => p.getByTestId("event-stream");
        const rows = (p: Page) => stream(p).getByTestId("connector-call");
        const banner = (p: Page) => p.getByTestId("connector-approval-banner");
        const clean = async (p: Page, what: string) => {
          await expectNoSeriousA11y(p, '[data-testid="session-view"]');
          await expectNoSidewaysScroll(p, what);
        };
        /** Nothing of the request, no account's name and no button on a page that only reads. */
        const onlyReads = async (words: string[]) => {
          for (const button of [
            "connector-allow",
            "connector-deny",
            "connector-details-toggle",
            "connect-sign-in",
          ])
            await expect(other.getByTestId(button)).toHaveCount(0);
          const text = await other.locator("body").innerText();
          for (const word of [LABEL, ...words]) expect(text).not.toContain(word);
        };

        // ---- she writes; her runtime looks something up with her account
        await page.getByTestId("composer").fill(say.prompt);
        await page.getByTestId("send-prompt").click();
        await runtime.turn(id);
        const looked = await runtime.call(id, /search_tickets/, { query: "Marta" });
        expect(looked).toMatchObject({ status: "ok", isError: false });
        const mine = t("work_call_account_yours_named", { label: LABEL });
        await expect(rows(page)).toHaveText(
          new RegExp(`^${SERVICE} · Search tickets · ${literal(mine)}\\s*${t("work_state_ok")}$`),
          WAIT,
        );
        const hers = t("work_call_account_theirs", { name: ANA.name });
        await expect(rows(other)).toContainText(`${SERVICE} · Search tickets · ${hers}`, WAIT);
        await onlyReads([]);
        // One row per call: the runtime's own row for it is not there too.
        await expect(stream(page).getByTestId("tool-card")).toHaveCount(0);
        runtime.say(id, say.found);

        // ---- something that changes data waits for her, and runs once
        const first = runtime.call(id, /create_ticket/, { subject: say.subject, priority: "high" });
        await expect(banner(page).getByTestId("connector-allow")).toBeEnabled(WAIT);
        await expect(banner(page)).toContainText(
          t("work_wants_to_use", { runtime: "Claude Code", service: SERVICE }),
        );
        for (const words of [
          "Create ticket",
          t("work_changes_data"),
          t("work_account_yours_named", { label: LABEL }),
          say.subject,
          t("work_ten_minutes"),
        ])
          await expect(banner(page)).toContainText(words);
        await expect(banner(other).getByTestId("connector-waiting")).toHaveText(
          t("pill_idle_reader", { name: ANA.name }),
          WAIT,
        );
        await onlyReads([say.subject]);
        expect(created()).toHaveLength(0);
        await fits(page);
        await clean(page, "a call that waits");
        await clean(other, "a call that waits, for a reader");
        if (phone) await expectTouchTargets(page, '[data-testid="connector-approval-banner"]');
        await take(page, "01-waits-author");
        await take(other, "02-waits-reader");
        await page.emulateMedia({ colorScheme: "dark" });
        await expectNoSeriousA11y(page, '[data-testid="connector-approval-banner"]');
        await take(page, "03-waits-author-dark");
        await page.emulateMedia({ colorScheme: "light" });

        await banner(page).getByTestId("connector-allow").click();
        expect(await first).toMatchObject({ status: "ok", isError: false });
        await expect(banner(page)).toHaveCount(0);
        for (const p of [page, other]) await expect(rows(p).nth(1)).toHaveAttribute("data-state", "ok", WAIT);
        // Who answered is for the people who could: the API gives nobody else the approval.
        await expect(rows(page).nth(1)).toContainText(t("work_allowed_by", { name: ANA.name }), WAIT);
        await expect(rows(other).nth(1)).not.toContainText(t("work_allowed_by", { name: ANA.name }));
        // The answer took the button away: the focus is on the call, not lost.
        await expect(page.locator('[data-testid="connector-approval"]:focus')).toHaveCount(1);
        expect(created()).toEqual([
          { tool: "create_ticket", arguments: { subject: say.subject, priority: "high" } },
        ]);

        // ---- one she does not allow never leaves
        const second = runtime.call(id, /create_ticket/, { subject: say.second });
        await banner(page).getByTestId("connector-deny").click(WAIT);
        expect(await second).toMatchObject({ status: "refused", code: "approval_denied" });
        for (const p of [page, other])
          await expect(rows(p).nth(2)).toContainText(t("work_code_approval_denied"), WAIT);
        expect(created()).toHaveLength(1);
        await clean(page, "calls that ended");
        await take(page, "04-allowed-and-refused-author");
        await take(other, "05-allowed-and-refused-reader");

        // ---- a long one is shown short, says so, and cannot be allowed with the details closed
        const message = [
          say.long,
          ...Array.from({ length: 24 }, (_, i) => `${i + 1}. ${say.line}`),
          say.end,
        ].join("\n");
        const long = runtime.call(id, /create_ticket/, { subject: say.subject, message });
        await expect(banner(page).getByTestId("connector-shortened")).toHaveText(t("work_shortened"), WAIT);
        await expect(banner(page).getByTestId("connector-full")).toContainText(say.end);
        await fits(page);
        await take(page, "06-long-open");
        if (phone) {
          await page.setViewportSize({ width: 568, height: 375 });
          await expectLastLine(banner(page).getByTestId("connector-full").locator("pre"));
          await take(page, "06b-last-line");
          for (const control of [
            banner(page).getByTestId("connector-deny"),
            banner(page).getByTestId("connector-allow"),
            page.getByTestId("composer"),
          ]) {
            await control.scrollIntoViewIfNeeded();
            await expect(control).toBeInViewport();
          }
          await page.setViewportSize(size);
        }
        const details = banner(page).getByTestId("connector-details-toggle");
        await details.click();
        await expect(banner(page).getByTestId("connector-allow")).toBeDisabled();
        await expect(banner(page).getByTestId("connector-open-first")).toHaveText(t("work_open_first"));
        await expect(banner(page).getByTestId("connector-deny")).toBeEnabled();
        await clean(page, "a long request, closed");
        await take(page, "07-long-closed");
        await details.click();
        await expect(banner(page).getByTestId("connector-allow")).toBeEnabled();
        await onlyReads([say.end]);

        // ---- the same request on the approvals page: read, answered and followed back to the session
        await page.goto(`${BASE_URL}/approvals`);
        const listed = page.locator('[data-approval-row][data-kind="work_connector.call"]');
        await expect(listed).toHaveCount(1, WAIT);
        await take(page, "08-approvals-list");
        await listed.click();
        const review = page.getByTestId("approval-review");
        await expect(review.getByTestId("connector-allow")).toBeEnabled(WAIT);
        await expect(review.getByTestId("connector-full")).toContainText(say.end);
        await expect(review.getByTestId("approval-open-session")).toHaveText(t("work_open_session"));
        await expectNoSeriousA11y(page, '[data-testid="approval-review"]');
        await expectNoSidewaysScroll(page, "the approval's page");
        if (phone) await expectTouchTargets(page, '[data-testid="approval-review"]');
        await take(page, "09-approvals-review");
        await review.getByTestId("connector-allow").click();
        expect(await long).toMatchObject({ status: "ok", isError: false });
        await expect(review.getByTestId("connector-call")).toHaveAttribute("data-state", "ok", WAIT);
        await expect(review).toContainText(t("work_allowed_by", { name: ANA.name }));
        await take(page, "10-approvals-answered");
        expect(created()).toHaveLength(2);
        expect(created()[1]?.arguments).toEqual({ subject: say.subject, message });
        await review.getByTestId("approval-open-session").click();
        await expect(page).toHaveURL(`${BASE_URL}/work-zone/${id}`, WAIT);
        await expect(rows(page).nth(3)).toHaveAttribute("data-state", "ok", WAIT);

        // ---- a connect card: hers to use, one line for Ben, and the way back to the same card
        runtime.say(id, say.connect);
        const asked = await runtime.workspace(id, {
          name: "connect",
          arguments: { service: "Notion" },
        });
        expect(asked).toMatchObject({ status: "ok", result: { state: "pending" } });
        const card = (p: Page) => p.getByTestId("connect-card-row");
        await expect(card(page).getByTestId("connect-sign-in")).toHaveAccessibleName(
          // Ana has no prior chat preference. Her first card defaults to English on either browser.
          connectText("en", "sign_in_cta", { service: "Notion" }),
          WAIT,
        );
        await expect(card(other).getByTestId("connect-card")).toHaveAttribute("data-viewer", "reader", WAIT);
        await onlyReads([]);
        await clean(page, "a connect card");
        await clean(other, "a connect card, for a reader");
        await take(page, "11-connect-author");
        await take(other, "12-connect-reader");
        const requestId = await card(page).getAttribute("data-request-id");
        const visited: string[] = [];
        page.on("framenavigated", (f) => f === page.mainFrame() && visited.push(f.url()));
        // Let the receipt arrive before the rows above it get their height on desktop.
        const calls = Promise.withResolvers<void>();
        const lateRows = !phone && language === "es";
        if (lateRows) {
          await page.route(`**/work-sessions/${id}/connector-calls?*`, async (route) => {
            await calls.promise;
            await route.continue();
          });
        }
        await card(page).getByTestId("connect-sign-in").click();
        await expect.poll(() => visited, WAIT).toContain(`${BASE_URL}/work-zone/${id}?connect=${requestId}`);
        const back = card(page).getByTestId("connect-card");
        await expect(back).toHaveAttribute("data-widget", "receipt", WAIT);
        await expect(card(page)).toHaveCount(1);
        await expect(card(page).getByTestId("connect-card-title")).toBeFocused(WAIT);
        if (lateRows) await expect(rows(page)).toHaveCount(0);
        calls.resolve();
        await expect(rows(page).nth(3)).toHaveAttribute("data-state", "ok", WAIT);
        await expect(card(page)).toBeInViewport({ ratio: phone ? 0 : 0.9 });
        await expect(card(page).getByTestId("connect-card-title")).toBeFocused(WAIT);
        await expect(page).toHaveURL(`${BASE_URL}/work-zone/${id}`);
        expect(await connectionStatus(ana, "Notion")).toBe("connected");
        await take(page, "13-connected-author");

        // ---- the turn ends: what she was asked and the connection stay in sight, the search folds away
        runtime.say(id, say.done);
        runtime.finish(id);
        await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", WAIT);
        await expect(rows(page).filter({ visible: true })).toHaveCount(3, WAIT);
        await expect(stream(page).getByTestId("tool-card").filter({ hasText: "Connector" })).toHaveCount(0);
        await clean(page, "a finished turn");
        await take(page, "14-finished-author");
        await take(other, "15-finished-reader");
        for (const p of [page, other]) await plainWords(rows(p), card(p));
      } finally {
        for (const context of contexts) await context.close().catch(() => undefined);
        await ana.post(`/api/v1/work-sessions/${id}/archive`, { data: {} });
      }
    });

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The question's answers and the composer are on the screen as it is, and no toast repeats the question. */
async function fits(page: Page): Promise<void> {
  const banner = page.getByTestId("connector-approval-banner");
  for (const part of [
    banner.getByTestId("connector-allow"),
    banner.getByTestId("connector-deny"),
    page.getByTestId("composer"),
    // With nothing written, a phone shows Stop in Send's place while a turn runs.
    page.locator('[data-testid="send-prompt"], [data-testid="interrupt"]').first(),
  ])
    await expect(part)
      .toBeInViewport({ ratio: 1 })
      .catch(async (error) => {
        await shot(page, "layout-failure");
        throw error;
      });
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
}

/** A long request may exist in the DOM but be clipped by a collapsed scroll area. */
async function expectLastLine(pre: Locator): Promise<void> {
  await expect
    .poll(() =>
      pre.evaluate((el) => {
        el.scrollIntoView({ block: "end", inline: "nearest" });
        const range = document.createRange();
        range.selectNodeContents(el);
        const line = Array.from(range.getClientRects()).findLast((r) => r.width > 0);
        if (!line) return false;
        const x = line.left + line.width / 2;
        return [line.top + 1, line.bottom - 1].every((y) => el.contains(document.elementFromPoint(x, y)));
      }),
    )
    .toBe(true);
}

/** No technical word of ours; an account's address (ADR-0166) is the person's own at the service. */
async function plainWords(...parts: Locator[]): Promise<void> {
  for (const part of parts)
    for (const text of await part.allInnerTexts())
      expect(hasForbiddenConnectWord(text.replace(/\S+@\S+/g, "")), `a technical word in: ${text}`).toBe(
        false,
      );
}
