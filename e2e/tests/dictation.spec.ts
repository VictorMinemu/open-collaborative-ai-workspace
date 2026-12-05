import {
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { expectNoSeriousA11y } from "../support/a11y";
import { type Actor, apiAs, BASE_URL, ensureMember, openAs } from "../support/actors";
import { freshChannel } from "../support/chat";
import {
  captureReview,
  expectNoSidewaysScroll,
  expectTouchTargets,
  unnamedControls,
} from "../support/layout";
import { type FakeDeviceHandle, startFakeDevice } from "../support/work-zone-device";
import { sessionAs, startSessionAs, waitIdle } from "../support/work-zone-owners";
import { ADMIN } from "./env";

/**
 * Voice dictation (Phase 07.13.1.1.5, D-02, D-03, D-06, D-10; WZD-02, WZD-03, WZD-05, WZD-07; ADR-0052) end to end on
 * the real API and web, at 1440 and 390, light and dark. The API's Groq and OpenAI engines answer from the fake
 * transcription engine (`OCW_DICTATION_API_BASE_URL`, test-only), and the browser records through Chromium's fake audio
 * capture. Dara (a developer, this spec's own actor) dictates:
 * - the admin turns dictation on in Settings › Dictation (current page on desktop): the state reads Off, the engines are
 *   Off, Groq and OpenAI (Self-hosted Whisper is not offered without the whisper service, and one line says so), Groq
 *   shows its default model and cost line, a key of its own is saved once and comes back only as `••••••••real`; the
 *   API answers `groq` with that hint and never the key (D-02, T-07.13.1.1.5-06-01);
 * - Dara sees the organization default (Spanish) and "Detect automatically" in Settings › Dictation language, chooses
 *   English ("Saved", the API answers `en`), and dictates into her channel's composer: mic → recording (timer, five
 *   level bars) → Done inserts exactly the fake's English text, and nothing is posted (D-03, D-06);
 * - back on the organization default, in her Work Zone session: mic → Enter while the textarea has focus inserts the
 *   Spanish text and sends nothing (the session stays idle); a second recording is cancelled with Esc (D-06,
 *   T-07.13.1.1.5-06-04). Today's seconds then count the dictation (D-05).
 * Each check reads the API as well as the page. Both settings pages and the recording bar pass axe in light and dark,
 * name every control, never scroll sideways and keep 44 px targets on phones; the review screenshots are `07131115-*`.
 * `afterAll` archives the session, stops the device, turns dictation off again and puts Dara's language back.
 */

/**
 * Chromium's fake capture device. Should a runner's headless Chromium never answer `getUserMedia` (macOS did not in
 * 07.13.1.1.5-04), `syntheticMicFallback` below gives the page a tone from an oscillator instead, so the real
 * `MediaRecorder`, analyser and upload still run; the test then says so in its annotations.
 */
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});
test.describe.configure({ mode: "serial" });

const DARA: Actor = { name: "Dara Dictation", email: "dara-wzd@ocw.test", password: "dara-e2e-password-123" };
/** Typed into the admin's form; the fake accepts any non-empty bearer. Its last 4 characters are the hint. */
const KEY = "e2e-dictation-key-not-real";
/** `FAKE_DICTATION_TEXT` in infra/fake-model/fake-transcription.mjs (the fake answers by the `language` it is sent). */
const TEXT_ES = "Hola, esto es un dictado de prueba.";
const TEXT_EN = "Hello, this is a test dictation.";
const GROQ_COST = "Paid: billed to your organization per minute of audio, at least 10 seconds a request.";
const SELF_HOSTED_MISSING =
  "Self-hosted Whisper appears here once the whisper service is running. See docs/INSTALL.md › Dictation.";

type Settings = {
  engine: string | null;
  model: string | null;
  keys: { groq: { source: string; hint: string | null } };
  selfHosted: { available: boolean };
};
type Mine = {
  available: boolean;
  language: string | null;
  effectiveLanguage: string;
  secondsUsedToday: number;
};

let admin: APIRequestContext;
let dara: APIRequestContext;
let tag = "";
let run = "";
let mobile = false;
let device: FakeDeviceHandle | null = null;
let channelId = "";
let sessionId = "";
const contexts: BrowserContext[] = [];

/**
 * Runs in the page before any script: `getUserMedia` for audio answers with Chromium's fake device, or, when that does
 * not answer within `timeoutMs` (or fails), with an oscillator's stream. A late real stream is stopped at once.
 */
function syntheticMicFallback(timeoutMs: number): void {
  const media = navigator.mediaDevices;
  if (!media?.getUserMedia) return;
  const real = media.getUserMedia.bind(media);
  // Review IN-09: the tone is started inside the first click (a user gesture), so the autoplay policy never leaves
  // its AudioContext suspended when it is needed from a timer later.
  let tone: MediaStream | null = null;
  const prepare = (): MediaStream => {
    if (tone) return tone;
    const audio = new AudioContext();
    const oscillator = audio.createOscillator();
    const gain = audio.createGain();
    const out = audio.createMediaStreamDestination();
    oscillator.frequency.value = 440;
    gain.gain.value = 0.3;
    oscillator.connect(gain).connect(out);
    oscillator.start();
    void audio.resume();
    tone = out.stream;
    return tone;
  };
  window.addEventListener("pointerdown", () => void prepare(), { capture: true, once: true });
  const synthetic = (): MediaStream => {
    (window as unknown as { __ocwSyntheticMic?: boolean }).__ocwSyntheticMic = true;
    return prepare();
  };
  media.getUserMedia = (constraints?: MediaStreamConstraints) => {
    if (!constraints?.audio) return real(constraints);
    return new Promise<MediaStream>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(synthetic());
      }, timeoutMs);
      real(constraints).then(
        (stream) => {
          if (settled) {
            for (const track of stream.getTracks()) track.stop();
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(stream);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(synthetic());
        },
      );
    });
  };
}

/** A signed-in context for `user`; Dara's also grants the microphone and installs the fallback. */
async function open(browser: Browser, user: Actor, mic: boolean): Promise<Page> {
  const { context, page } = await openAs(browser, user, test.info().project.name);
  contexts.push(context);
  if (mic) {
    await context.grantPermissions(["microphone"], { origin: BASE_URL });
    await context.addInitScript(syntheticMicFallback, 4_000);
  }
  return page;
}

async function settingsOf(api: APIRequestContext): Promise<{ json: Settings; text: string }> {
  const res = await api.get("/api/v1/dictation/settings");
  expect(res.ok(), `GET /dictation/settings: ${res.status()}`).toBe(true);
  const text = await res.text();
  return { json: JSON.parse(text) as Settings, text };
}

async function mineOf(api: APIRequestContext): Promise<Mine> {
  const res = await api.get("/api/v1/me/dictation");
  expect(res.ok(), `GET /me/dictation: ${res.status()}`).toBe(true);
  return (await res.json()) as Mine;
}

async function messageCount(api: APIRequestContext, id: string): Promise<number> {
  const res = await api.get(`/api/v1/conversations/${id}/messages`);
  expect(res.ok(), `GET messages: ${res.status()}`).toBe(true);
  return ((await res.json()) as { messages: unknown[] }).messages.length;
}

/** A toast `text` is on screen. Before a second change, `waitOutToasts` first. */
async function expectToast(page: Page, text: string): Promise<void> {
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: text }).first()).toBeVisible({
    timeout: 10_000,
  });
}

async function waitOutToasts(page: Page): Promise<void> {
  await page.mouse.move(0, 0);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
}

/** A select's popup has closed (its options leave the page). */
async function expectPopupClosed(page: Page): Promise<void> {
  await expect(page.getByRole("listbox")).toHaveCount(0);
}

/** axe in light and dark on `root`, every control named, no sideways scroll, 44 px targets on phones. */
async function pageChecks(page: Page, root: string, label: string): Promise<void> {
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, root);
  await page.emulateMedia({ colorScheme: "light" });
  expect(await unnamedControls(page), `${label}: unnamed controls`).toEqual([]);
  await expectNoSidewaysScroll(page, label);
  await expectTouchTargets(page, root);
}

/** Clicks `mic` and waits until it records: pressed, the timer past 0:00, five level bars, Done enabled. */
async function startRecording(page: Page, scope: Locator, mic: Locator): Promise<void> {
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await mic.click();
  await expect(mic).toHaveAttribute("aria-pressed", "true");
  const bar = scope.getByTestId("dictation-bar");
  await expect(bar.getByTestId("dictation-done")).toBeEnabled({ timeout: 15_000 });
  await expect(bar.getByTestId("dictation-timer")).not.toHaveText("0:00", { timeout: 10_000 });
  await expect(bar.getByTestId("dictation-level")).toHaveCount(5);
  const synthetic = await page.evaluate(
    () => (window as unknown as { __ocwSyntheticMic?: boolean }).__ocwSyntheticMic === true,
  );
  // Review IN-09: on Linux (CI) Chromium's fake capture device must answer; the tone may only stand in elsewhere.
  expect(
    synthetic && process.platform === "linux",
    "Chromium's fake capture device did not answer on Linux: the capture path is broken",
  ).toBe(false);
  if (synthetic) {
    test.info().annotations.push({
      type: "microphone",
      description: "synthetic tone (Chromium's fake device did not answer in time)",
    });
  }
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  mobile = test.info().project.name === "mobile";
  tag = mobile ? "390" : "1440";
  run = `${tag}-${Date.now().toString(36)}`;
  admin = await apiAs(ADMIN);
  await ensureMember(admin, DARA, "developer");
  dara = await apiAs(DARA);
  // A clean start for a retry: dictation off, Spanish for the organization, Dara on the organization default.
  const off = await admin.put("/api/v1/dictation/settings", {
    data: { engine: null, defaultLanguage: "es" },
  });
  expect(off.ok(), await off.text()).toBe(true);
  const lang = await dara.put("/api/v1/me/dictation-preferences", { data: { language: null } });
  expect(lang.ok(), await lang.text()).toBe(true);
  channelId = (await freshChannel(admin, [dara], "wzd")).id;
  device = await startFakeDevice(dara, { name: `E2E Dictation ${run}`, projectName: `wzd-${run}` });
  sessionId = await startSessionAs(dara, device.projectId, { title: `Dictation ${run}` });
  await waitIdle(dara, sessionId);
});

test.afterAll(async () => {
  for (const c of contexts) await c.close().catch(() => undefined);
  if (sessionId) {
    for (const api of [dara, admin]) {
      const res = await api
        ?.post(`/api/v1/work-sessions/${sessionId}/archive`, { data: {} })
        .catch(() => null);
      if (res?.ok()) break;
    }
  }
  await device?.stop().catch(() => undefined);
  await admin?.put("/api/v1/dictation/settings", { data: { engine: null } }).catch(() => undefined);
  await dara?.put("/api/v1/me/dictation-preferences", { data: { language: null } }).catch(() => undefined);
  await dara?.dispose();
  await admin?.dispose();
});

test("the admin turns dictation on with Groq and a key of its own, which never comes back", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const page = await open(browser, ADMIN, false);
  await page.goto(`${BASE_URL}/settings/dictation`);
  const card = page.getByTestId("dictation-settings-card");
  await expect(card.getByTestId("dictation-status")).toHaveText(
    "Off. Choose an engine to turn dictation on for everyone.",
    { timeout: 30_000 },
  );
  if (!mobile) {
    const entry = page.getByTestId("settings-nav-dictation").filter({ visible: true }).first();
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute("aria-current", "page");
  }

  // ---- no whisper service in e2e: Off, Groq and OpenAI only, and one line says where Self-hosted Whisper comes from
  await expect(card.getByTestId("dictation-self-hosted-missing")).toHaveText(SELF_HOSTED_MISSING);
  expect((await settingsOf(admin)).json.selfHosted.available).toBe(false);
  await card.getByTestId("dictation-engine").click();
  await expect(page.getByRole("option")).toHaveText(["Off", "Groq", "OpenAI"]);
  await page.getByRole("option", { name: "Groq", exact: true }).click();
  await expectPopupClosed(page);
  await expect(card.getByTestId("dictation-model")).toHaveText("Whisper Large v3 Turbo");
  await expect(card.getByTestId("dictation-cost")).toHaveText(GROQ_COST);

  // ---- a key of its own, saved once, shown back only as its last 4 characters
  await card.getByTestId("dictation-key-source-own").click();
  await expect(card.getByTestId("dictation-key-source-own")).toHaveAttribute("aria-checked", "true");
  await card.getByTestId("dictation-api-key").fill(KEY);
  await card.getByTestId("dictation-save").click();
  await expectToast(page, "Saved");
  await expect(card.getByTestId("dictation-key-saved")).toHaveText("••••••••real");
  await expect(card.getByTestId("dictation-api-key")).toHaveCount(0);
  await expect(card.getByTestId("dictation-status")).toHaveText("On · Groq · Whisper Large v3 Turbo");
  const held = await page.evaluate(
    (key) =>
      [...document.querySelectorAll("input, textarea")].some((el) => (el as HTMLInputElement).value === key),
    KEY,
  );
  expect(held, "no field keeps the key after Save").toBe(false);
  const saved = await settingsOf(admin);
  expect(saved.json).toMatchObject({
    engine: "groq",
    model: "whisper-large-v3-turbo",
    keys: { groq: { source: "own", hint: "real" } },
  });
  expect(saved.text).not.toContain(KEY);

  await waitOutToasts(page);
  await pageChecks(page, '[data-testid="dictation-settings-card"]', "settings dictation");
  await captureReview(page, `07131115-settings-dictation-${tag}`);
});

/** Chooses `name` in Settings › Dictation language and waits for its "Saved". */
async function chooseLanguage(page: Page, select: Locator, name: string): Promise<void> {
  await waitOutToasts(page);
  await select.click();
  await page.getByRole("option", { name, exact: true }).click();
  await expectPopupClosed(page);
  await expectToast(page, "Saved");
  await expect(select).toHaveText(name);
}

test("a member who speaks English dictates into the chat composer, and nothing is sent", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const page = await open(browser, DARA, true);
  await page.goto(`${BASE_URL}/settings/dictation-language`);
  const card = page.getByTestId("dictation-language-card");
  const select = card.getByTestId("dictation-language");
  await expect(select).toHaveText("Organization default (Spanish)", { timeout: 30_000 });
  await expect(card.getByTestId("dictation-used-today")).toBeVisible();
  await select.click();
  await expect(page.getByRole("option", { name: "Detect automatically", exact: true })).toBeAttached();
  await page.keyboard.press("Escape");
  await expectPopupClosed(page);
  await pageChecks(page, '[data-testid="dictation-language-card"]', "settings dictation language");
  await captureReview(page, `07131115-settings-dictation-language-${tag}`);

  await chooseLanguage(page, select, "English");
  expect(await mineOf(dara)).toMatchObject({ language: "en", effectiveLanguage: "en" });

  // ---- her channel: mic → recording → Done inserts the English text; nothing is posted
  const before = await messageCount(dara, channelId);
  await page.goto(`${BASE_URL}/chat/${channelId}`);
  const composer = page.getByTestId("composer");
  await expect(composer).toBeVisible({ timeout: 30_000 });
  const messages = await page.getByTestId("message").count();
  const mic = page.getByTestId("dictation-button").filter({ visible: true }).first();
  await startRecording(page, page.locator("body"), mic);
  await captureReview(page, `07131115-chat-recording-${tag}`);
  await page.getByTestId("dictation-done").click();
  await expect(composer).toHaveValue(TEXT_EN, { timeout: 30_000 });
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("message")).toHaveCount(messages);
  expect(await messageCount(dara, channelId), "the dictation posted nothing").toBe(before);
  await composer.fill("");

  // ---- back on the organization default
  await page.goto(`${BASE_URL}/settings/dictation-language`);
  await expect(select).toHaveText("English", { timeout: 30_000 });
  await chooseLanguage(page, select, "Organization default (Spanish)");
  expect(await mineOf(dara)).toMatchObject({ language: null, effectiveLanguage: "es" });
});

test("in the Work Zone, Enter inserts the Spanish text without sending, and Esc cancels", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const page = await open(browser, DARA, true);
  await page.goto(`${BASE_URL}/work-zone/${sessionId}`);
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle", { timeout: 30_000 });
  const form = page.getByTestId("composer-form");
  const textarea = form.getByTestId("composer");
  const mic = form.getByTestId("dictation-button");

  // ---- mic → focus the textarea → Enter inserts; the session stays idle (nothing sent)
  await startRecording(page, form, mic);
  await textarea.focus();
  await expectNoSeriousA11y(page, '[data-testid="composer-form"]');
  await page.emulateMedia({ colorScheme: "dark" });
  await expectNoSeriousA11y(page, '[data-testid="composer-form"]');
  await page.emulateMedia({ colorScheme: "light" });
  await expectNoSidewaysScroll(page, "work zone recording");
  await expectTouchTargets(page, '[data-testid="dictation-bar"]');
  await captureReview(page, `07131115-work-zone-recording-${tag}`);
  await textarea.focus();
  await page.keyboard.press("Enter");
  await expect(textarea).toHaveValue(TEXT_ES, { timeout: 30_000 });
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("session-view")).toHaveAttribute("data-status", "idle");
  expect((await sessionAs(dara, sessionId))?.status, "the dictation sent nothing").toBe("idle");

  // ---- a second recording, cancelled with Esc, leaves the text as it was
  await startRecording(page, form, mic);
  await textarea.focus();
  await page.keyboard.press("Escape");
  await expect(form.getByTestId("dictation-bar")).toHaveCount(0);
  await expect(mic).toHaveAttribute("aria-pressed", "false");
  await expect(textarea).toHaveValue(TEXT_ES);
  expect((await mineOf(dara)).secondsUsedToday).toBeGreaterThan(0);
});
