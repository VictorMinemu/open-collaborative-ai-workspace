import { randomUUID, sign } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { type APIRequestContext, type Browser, expect, type Page } from "@playwright/test";
import {
  CreateSignInProfile,
  SignInProfileSaved,
  signInCreateAction,
  signInRemoveAction,
  signInShareAction,
} from "../../packages/contracts/src/signin-profile";
import { ADMIN, API_URL } from "../tests/env";
import { apiAs, BASE_URL, createChannel, ensureMember, openAs, SAM } from "./actors";
import { IMAP_PORT, MAIL_HOST, SMTP_PORT, sendTestMail } from "./automation-triggers";
import { freshTeamBot } from "./bot-tools";
import { sessionsOf } from "./browser-signin";
import { cellToken } from "./cell-token";
import { postAs } from "./chat";
import { FakeCellPlugin, type MentionPayload } from "./fake-cell-plugin";
import { checkPrivateBrowser, installCopyGuard } from "./keys-browser";
import { evidencePair } from "./keys-private";
import { checkedControl } from "./keys-test";
import { contextOf } from "./live-view";
import { confirmChange, createFixtureKey, grantFixtureKey, ownerProof } from "./owner-actions";
import {
  connectFakeSites,
  enableBotSandbox,
  enableSandboxOrg,
  reservePrivateBotNetworks,
  resume,
  useFakeSites,
} from "./sandbox";
import { asSuperuser } from "./superuser";
import { workSignInsOf } from "./work-zone-browser";

const profiles = "/api/v1/browser/sign-ins";
const origin = "https://signin.ocw.test";
const address = "person@signin.ocw.test";
const other = "other@signin.ocw.test";
const sender = "service@signin.ocw.test";
const requireApi = createRequire(join(import.meta.dirname, "..", "..", "apps", "api", "package.json"));
interface SyntheticMember {
  username: string;
  password: string;
  enrollment: string;
  shared: { username: string; password: string };
  mailKey?: string;
}

/** The private runner creates this pair after it owns its isolated project. The tests
 * accept only those local registrations. Nothing is loaded from a user profile. */
function syntheticMember(mail: boolean): SyntheticMember {
  const { OCW_KEYS_RUN_DIR: dir, OCW_KEYS_RUN_ID: id, OCW_KEYS_BLOCK: block } = process.env;
  if (
    !dir ||
    !id ||
    !/^\w{12}$/.test(id) ||
    !block ||
    process.env.OCW_KEYS_PRIVATE !== "1" ||
    process.env.OCW_KEYS_SIGNIN !== "1" ||
    process.env.OCW_E2E_SANDBOX !== "real" ||
    process.env.OCW_E2E_ENV_FILE !== join(dir, ".env") ||
    statSync(dir).mode & 0o077 ||
    readFileSync(join(dir, "claimed"), "utf8") !== id ||
    (mail &&
      (process.env.OCW_E2E_MAIL !== "1" ||
        IMAP_PORT !== Number(block) * 100 + 94 ||
        SMTP_PORT !== IMAP_PORT + 1))
  )
    throw Error("Missing isolated sign-in fixture");
  const path = join(dir, "signin-person.json");
  if (statSync(path).mode & 0o077) throw Error("Invalid private fixture permissions");
  const local = JSON.parse(readFileSync(path, "utf8")) as SyntheticMember;
  if (
    local.username !== address ||
    local.shared.username !== "group@signin.ocw.test" ||
    local.password === local.shared.password ||
    !/^[a-f0-9]{40}$/.test(local.enrollment) ||
    !!local.mailKey !== mail
  )
    throw Error("Invalid test registration");
  return local;
}

async function register(api: APIRequestContext, password: string, input: unknown) {
  const data = CreateSignInProfile.parse(input);
  const headers = await ownerProof(api, password, await signInCreateAction(data));
  const result = await api.post(profiles, { data, headers });
  expect(result.status()).toBe(201);
  return { ...SignInProfileSaved.parse(await result.json()), alias: data.alias };
}
type Saved = Awaited<ReturnType<typeof register>>;
async function withdraw(api: APIRequestContext, password: string, p: Saved, scope: "share" | "remove") {
  const data =
    scope === "share"
      ? { expectedRevision: p.revision, recipientIds: [] as string[] }
      : { expectedRevision: p.revision };
  const action =
    scope === "share"
      ? await signInShareAction(p.id, { expectedRevision: p.revision, recipientIds: [] })
      : await signInRemoveAction(p.id, p.revision);
  const headers = await ownerProof(api, password, action);
  const res = await api.post(`${profiles}/${p.id}/${scope}`, { data, headers });
  expect(res.status()).toBe(200);
  p.revision = SignInProfileSaved.parse(await res.json()).revision;
}

// Frames are counted at receipt. The journey never decodes or retains a frame,
// private message or response, even when an assertion fails.
function countFrames(page: Page) {
  const counts = new Map<string, number>();
  page.on("websocket", (ws) => {
    const path = new URL(ws.url()).pathname;
    if (!path.startsWith("/api/v1/live/browser/")) return;
    const id = path.split("/").at(-1);
    if (!id) return;
    ws.on("framereceived", (frame) => {
      if (Buffer.isBuffer(frame.payload)) counts.set(id, (counts.get(id) ?? 0) + 1);
    });
  });
  return (id: string) => counts.get(id) ?? 0;
}
async function createScene(browser: Browser, project: string, mail: boolean) {
  const local = syntheticMember(mail);
  const admin = await apiAs(ADMIN);
  const samId = await ensureMember(admin, SAM, "developer");
  const sam = await apiAs(SAM);
  const main = await openAs(browser, SAM, project);
  const observer = await openAs(browser, ADMIN, project);
  const page = main.page;
  await page.addInitScript(installCopyGuard);
  const frames = countFrames(page);
  const passive = countFrames(observer.page);
  const cell = new FakeCellPlugin({ apiUrl: API_URL, token: cellToken(), autoAck: true, autoReply: false });
  const bot = `Sample ${project}`;
  async function shutdown() {
    await cell.stop();
    await Promise.all([main.context.close(), observer.context.close(), sam.dispose(), admin.dispose()]);
  }
  try {
    await enableSandboxOrg(admin);
    await resume(admin);
    const botId = await freshTeamBot(admin, bot);
    await reservePrivateBotNetworks(admin, botId, project);
    await enableBotSandbox(admin, botId, { sandbox: true, browser: true });
    const dm = await sam.post(`/api/v1/agents/${botId}/dm`);
    expect(dm.ok()).toBe(true);
    const { dmId } = (await dm.json()) as { dmId: string };
    await cell.start();
    const base = { origin, expiresAt: new Date(Date.now() + 3600000).toISOString() };
    const personal = await register(sam, SAM.password, {
      ...base,
      alias: `My dashboard ${project}`,
      kind: "personal",
      username: local.username,
      password: local.password,
      ...(mail ? {} : { factor: { kind: "fixture_totp", enrollment: local.enrollment } }),
    });
    const grant = async (alias: string) =>
      register(admin, ADMIN.password, {
        ...base,
        alias,
        kind: "shared",
        ...local.shared,
        recipientIds: [samId],
      });
    const shared = await grant(`Team dashboard ${project}`);
    const work = await workSignInsOf(sam);
    const observed = await admin.get(profiles);
    expect(observed.ok()).toBe(true);
    expect((await observed.text()).includes(personal.id)).toBe(false);
    await observer.page.goto(`${BASE_URL}/settings/keychain`);
    await expect(observer.page.getByText(shared.alias, { exact: true })).toBeVisible();
    await expect(observer.page.getByText(personal.alias, { exact: true })).toHaveCount(0);
    await page.goto(`${BASE_URL}/settings/keychain`);
    const list = page.locator('section[aria-labelledby="saved-sign-ins"]');
    await expect(list.getByText(personal.alias, { exact: true })).toBeVisible();
    await expect(list.getByText(shared.alias, { exact: true })).toBeVisible();
    await checkPrivateBrowser(page, [SAM.password]);
    if (!mail) await evidencePair(list, "profiles-list", project);
    await page.goto(`${BASE_URL}/chat/dm/${dmId}`);
    await expect(page.getByTestId("composer")).toBeVisible();
    return {
      admin,
      sam,
      samId,
      project,
      local,
      botId,
      dmId,
      work,
      cell,
      page,
      personal,
      shared,
      grant,
      frames,
      passive,
      shutdown,
    };
  } catch (e) {
    await shutdown();
    throw e;
  }
}
type Scene = Awaited<ReturnType<typeof createScene>>;

async function request(s: Scene, sequence: number, site = origin, review = false) {
  const { page, sam, admin, cell, dmId, botId } = s;
  const posted = await postAs(sam, dmId, `Check the sample dashboard ${sequence}`);
  const offset = cell.events.length;
  const ev = await cell.waitFor(
    (e) => e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message?.id === posted.id,
    30000,
  );
  const turn = ev.data as unknown as MentionPayload;
  if (sequence === 1) {
    await cell.sandbox(turn, "ocw_sandbox_exec", { argv: ["true"] });
    await useFakeSites(admin);
    connectFakeSites();
  }
  await cell.browser(turn, "ocw_browser_close", {});
  const host = new URL(site).host;
  expect(await cell.browser(turn, "ocw_browser_open", { url: `${site}/login` })).toBe(`opened ${host}`);
  expect(await cell.browser(turn, "ocw_browser_snapshot", {})).toContain(
    site === origin ? "Local dashboard" : "Sign in to Panel",
  );
  expect(
    await cell.browser(turn, "ocw_browser_signin", { reason: "This dashboard requires your approval." }),
  ).toBe(`sign-in requested for ${host}`);
  await cell.reply(turn, "Please use the sign-in card.");
  const card = page
    .getByTestId("agent-card")
    .filter({ has: page.getByTestId("signin-card") })
    .last();
  await expect(card.getByTestId("signin-open")).toBeVisible({ timeout: 20000 });
  if (review) await evidencePair(card, "signin-waiting", s.project);
  await card.getByTestId("signin-open").click();
  const surface = page.getByTestId(s.project === "mobile" ? "live-full" : "live-expanded");
  const live = surface.getByTestId("live-view");
  await expect(live).toHaveAttribute("data-state", "controlling", { timeout: 20000 });
  const context = await contextOf(live);
  await expect.poll(() => s.frames(context), { timeout: 20000 }).toBeGreaterThan(0);
  const passive = await admin.get(`/api/v1/agents/${botId}/browser`);
  expect(passive.ok() || [403, 404].includes(passive.status())).toBe(true);
  expect((await passive.text()).includes(context)).toBe(false);
  await surface.getByRole("button", { name: "Sign in privately" }).click();
  const privateView = page.getByTestId("secure-signin");
  await expect(privateView).toBeVisible();
  return { turn, card, privateView, context, review, offset };
}
type Request = Awaited<ReturnType<typeof request>>;

async function hold(s: Scene, r: Request, p: Saved) {
  await r.privateView.getByRole("button", { name: new RegExp(p.alias) }).click();
  await expect(r.privateView.getByRole("status")).toContainText("Private control until");
  const before = s.frames(r.context);
  await r.privateView.getByRole("button", { name: "Keep control" }).click();
  await expect(r.privateView.getByRole("button", { name: "Keep control" })).toBeEnabled();
  expect(await s.cell.browser(r.turn, "ocw_browser_snapshot", {})).toBe("refused (paused)");
  expect(s.frames(r.context)).toBe(before);
  expect(s.passive(r.context)).toBe(0);
  return { ...r, before, p };
}
type Held = Awaited<ReturnType<typeof hold>>;
async function use(s: Scene, h: Held) {
  await h.privateView.getByRole("button", { name: "Continue with this sign-in" }).click();
  await confirmChange(s.page, SAM.password);
}
async function factor(s: Scene, h: Held) {
  const input = h.privateView.getByLabel("Second factor for this service");
  await expect(input).toBeVisible();
  const { TOTP, Secret } = requireApi("otpauth") as {
    Secret: { fromHex: (enrollment: string) => unknown };
    TOTP: new (input: { secret: unknown; digits: number }) => { generate(): string };
  };
  // This one enrolled test application uses a 30-second time step. Keep enough
  // time for the person to complete the separate workspace confirmation.
  const remaining = 30000 - (Date.now() % 30000);
  if (remaining < 8000) await new Promise((resolve) => setTimeout(resolve, remaining + 100));
  const response = new TOTP({ secret: Secret.fromHex(s.local.enrollment), digits: 8 }).generate();
  await input.fill(response);
  await h.privateView.getByRole("button", { name: "Confirm the second factor" }).click();
  await confirmChange(s.page, SAM.password);
}
async function closed(context: string) {
  await expect
    .poll(
      async () =>
        (
          await asSuperuser("select 1 from app.browser_contexts where id=$1 and closed_at is not null", [
            context,
          ])
        ).rowCount,
      { timeout: 20000 },
    )
    .toBe(1);
}
async function finish(s: Scene, h: Held) {
  await expect(h.privateView.getByText("Sign-in complete.", { exact: false })).toBeVisible();
  await h.privateView.getByRole("button", { name: "Return control", exact: true }).click();
  await expect(h.privateView).toBeHidden({ timeout: 20000 });
  await expect(h.card.getByTestId("signin-card")).toHaveAttribute("data-status", "signed_in", {
    timeout: 20000,
  });
  const close = s.page.getByTestId("live-close");
  if (await close.isVisible()) await close.click();
  await closed(h.context);
  const derived = await asSuperuser<{ id: string }>(
    `select c.id from app.browser_contexts c join app.browser_sessions b on c.session_id=b.id
 where b.profile_id=$1 and b.profile_revision=$2 and b.user_id=$3 and b.agent_id=$4 and c.id<>$5
 and c.closed_at is null and c.private_generation is null and b.expires_at>now()`,
    [h.p.id, h.p.revision, s.samId, s.botId, h.context],
  );
  checkedControl("permitted", derived.rowCount === 1);
  const live = derived.rows[0];
  if (!live) throw Error("Missing clean browser");
  expect(s.frames(h.context)).toBe(h.before);
  checkedControl("refused", s.passive(h.context) === 0);
  await s.cell.turnDone(h.turn, "replied");
  const resumed = await s.cell.waitFor(
    (e) =>
      s.cell.events.indexOf(e) >= h.offset &&
      e.type === "agent.card_action.v1" &&
      (e.data as { cardAction?: { signIn?: { status?: string } } }).cardAction?.signIn?.status ===
        "signed_in" &&
      (e.data as { agent?: { id?: string } }).agent?.id === s.botId,
    20000,
  );
  for (const privateValue of [
    h.p.id,
    h.p.alias,
    s.local.password,
    s.local.enrollment,
    s.local.shared.password,
  ]) {
    expect(s.cell.events.some((e) => JSON.stringify(e).includes(privateValue))).toBe(false);
  }
  await checkPrivateBrowser(s.page, [SAM.password]);
  if (h.review) await evidencePair(h.card, "signin-complete", s.project);
  const continuation = resumed.data as unknown as MentionPayload;
  await s.cell.reply(continuation, "The local dashboard is ready.");
  await s.cell.turnDone(continuation, "replied");
  return live.id;
}
async function returned(s: Scene, h: Held, how: "stop" | "reload" | "cancel" | "withdraw" | "manual") {
  if (how === "stop") {
    expect((await s.sam.post(`/api/v1/agent-turns/${h.turn.eventId}/stop`)).ok()).toBe(true);
  } else if (how === "reload") await s.page.reload();
  else if (how === "withdraw") await withdraw(s.admin, ADMIN.password, h.p, "share");
  else if (how === "cancel") await h.privateView.getByRole("button", { name: "Cancel", exact: true }).click();
  await closed(h.context);
  expect(s.frames(h.context)).toBe(h.before);
  checkedControl("refused", s.passive(h.context) === 0);
  expect((await sessionsOf(s.sam)).filter((x) => x.agentId === s.botId)).toHaveLength(0);
  await s.cell.turnDone(h.turn, how === "stop" ? "stopped" : "replied");
  await s.page.goto(`${BASE_URL}/chat/dm/${s.dmId}`);
  await expect(s.page.getByTestId("composer")).toBeVisible();
}
async function revoked(s: Scene, live: string) {
  await closed(live);
  expect((await sessionsOf(s.sam)).filter((x) => x.agentId === s.botId)).toHaveLength(0);
  expect(await workSignInsOf(s.sam)).toEqual(s.work);
}
export async function exercisePrivateSignin(browser: Browser, project: string) {
  const s = await createScene(browser, project, false);
  try {
    const approved = await hold(s, await request(s, 1, origin, true), s.personal);
    await use(s, approved);
    await factor(s, approved);
    const live = await finish(s, approved);
    await withdraw(s.sam, SAM.password, s.personal, "remove");
    await revoked(s, live);
    const group = await hold(s, await request(s, 2), s.shared);
    await use(s, group);
    const groupLive = await finish(s, group);
    await withdraw(s.admin, ADMIN.password, s.shared, "share");
    await revoked(s, groupLive);
    const temporary = await s.grant(`Temporary dashboard ${project}`);
    for (const [i, how] of (["cancel", "reload", "stop", "withdraw"] as const).entries()) {
      const pending = await hold(s, await request(s, i + 3), temporary);
      if (how === "withdraw") await use(s, pending);
      await returned(s, pending, how);
    }
    const manual = await request(s, 7, "http://panel.fake.test:8080");
    await expect(manual.privateView.getByText(/No saved sign-in is available here/)).toBeVisible();
    await expect(manual.privateView.getByText(temporary.alias)).toHaveCount(0);
    await manual.privateView.getByRole("button", { name: "Take control manually" }).click();
    await expect(manual.privateView).toBeHidden();
    await s.page.getByTestId("live-close").click();
    await s.cell.turnDone(manual.turn, "replied");
    expect(await workSignInsOf(s.sam)).toEqual(s.work);
    await withdraw(s.admin, ADMIN.password, s.shared, "remove");
    await withdraw(s.admin, ADMIN.password, temporary, "remove");
  } finally {
    await s.shutdown();
  }
}

async function mailbox(s: Scene) {
  const channel = await createChannel(s.sam, `deliveries-${s.project}`, "private");
  expect(
    (await s.sam.post(`/api/v1/channels/${channel}/members`, { data: { kind: "agent", id: s.botId } })).ok(),
  ).toBe(true);
  const key = await createFixtureKey(s.sam, SAM.password, {
    data: {
      scope: "personal",
      kind: "basic",
      name: `Fixture inbox ${s.project}`,
      username: address,
      password: randomUUID(),
      allowedHosts: [`${MAIL_HOST}:${IMAP_PORT}`],
      agentIds: [s.botId],
    },
  });
  expect(key.status()).toBe(201);
  const { id: keyId } = (await key.json()) as { id: string };
  const run = await s.sam.post("/api/v1/automations", {
    data: {
      name: `Inbox ${s.project}`,
      agentId: s.botId,
      instructions: "Review ordinary inbound requests.",
      trigger: {
        kind: "mail",
        mailbox: {
          vaultItemId: keyId,
          host: MAIL_HOST,
          port: IMAP_PORT,
          folder: "INBOX",
          pollIntervalMinutes: 5,
        },
      },
      target: { kind: "channel", conversationId: channel },
      inbound: { action: "post", askBot: false, config: {} },
    },
  });
  expect(run.status()).toBe(201);
  const find = async () =>
    (
      await asSuperuser<{ id: string }>(
        "select id from app.mailboxes where vault_item_id=$1 and uid_validity is not null and status='active'",
        [keyId],
      )
    ).rows[0]?.id;
  await expect.poll(find, { timeout: 60000 }).toBeTruthy();
  const box = await find();
  if (!box) throw Error("Missing mailbox");
  return { box, keyId };
}
type Delivery = "ordinary" | "unrelated" | "wrong sender" | "stale" | "revoked" | "cancelled" | "expired";
async function approveMail(s: Scene, h: Held, box: string) {
  await use(s, h);
  await h.privateView.getByRole("button", { name: "Approve this email check" }).click();
  await confirmChange(s.page, SAM.password);
  await expect(h.privateView.getByText(/Check only when the delivery has arrived/)).toBeVisible();
  // The synthetic sender is a separate process from the broker. Read only the
  // current delivery reference from the disposable outbox, never message contents.
  const current = await asSuperuser<{ correlation: string }>(
    `select r.correlation from app.signin_mail_receipts r
 join app.signin_private_holds h on r.generation=h.generation
 where h.context_id=$1 and h.closed_at is null and r.user_id=$2 and r.mailbox_id=$3 and r.consumed_at is null`,
    [h.context, s.samId, box],
  );
  const binding = current.rows[0]?.correlation;
  if (!binding || current.rowCount !== 1) throw Error("Missing delivery");
  return binding;
}
async function localDelivery(s: Scene, binding: string, variant: Delivery) {
  const key = s.local.mailKey;
  if (!key || process.env.OCW_E2E_MAIL !== "1") throw Error("Missing local sender");
  const id = randomUUID();
  const at = Date.now() - (variant === "stale" ? 120000 : 0);
  const content = JSON.stringify(["ocw.signin.mail.v1", sender, address, binding, id, at]);
  const mail = requireApi("nodemailer") as {
    createTransport(config: Record<string, unknown>): {
      sendMail(event: Record<string, unknown>): Promise<unknown>;
      close(): void;
    };
  };
  const transport = mail.createTransport({
    host: "127.0.0.1",
    port: SMTP_PORT,
    secure: false,
    ignoreTLS: true,
  });
  try {
    await transport.sendMail({
      from: variant === "wrong sender" ? other : sender,
      to: variant === "unrelated" ? other : address,
      subject: "OCW sign-in event",
      text: "Synthetic confirmation event only.",
      headers: {
        "X-OCW-SignIn": binding,
        "X-OCW-Delivery": id,
        "X-OCW-Issued": String(at),
        "X-OCW-Proof": sign(null, Buffer.from(content), key).toString("base64url"),
      },
    });
  } finally {
    transport.close();
  }
}
async function mailCounts(box: string, subject: string) {
  const result = await asSuperuser<{ total: number; ordinary: number }>(
    `select count(*)::int total,count(*) filter(where subject=$2)::int ordinary from app.automation_events where mailbox_id=$1`,
    [box, subject],
  );
  return result.rows[0];
}
export async function exercisePrivateMail(browser: Browser, project: string) {
  const s = await createScene(browser, project, true);
  try {
    const { box, keyId } = await mailbox(s);
    const recipient = await hold(s, await request(s, 1), s.shared);
    await use(s, recipient);
    await returned(s, recipient, "manual");
    expect(
      (await asSuperuser("select 1 from app.signin_mail_receipts where mailbox_id=$1", [box])).rowCount,
    ).toBe(0);
    const subject = `Sample order ${project}`;
    const schedule = () => asSuperuser("update app.mailboxes set next_poll_at=now() where id=$1", [box]);
    const variants = [
      "wrong sender",
      "stale",
      "unrelated",
      "expired",
      "cancelled",
      "ordinary",
      "revoked",
    ] as const;
    for (const [index, variant] of variants.entries()) {
      const h = await hold(s, await request(s, index + 2), s.personal);
      const binding = await approveMail(s, h, box);
      if (variant === "cancelled") {
        await returned(s, h, "cancel");
        await localDelivery(s, binding, variant);
        continue;
      }
      if (variant === "ordinary")
        await sendTestMail(address, { subject, text: "Local order for inspection" });
      await localDelivery(s, binding, variant);
      if (variant === "expired") {
        const expired = await asSuperuser(
          "update app.signin_mail_receipts set created_at=now()-interval '121 seconds',expires_at=now()-interval '1 second' where correlation=$1 and mailbox_id=$2",
          [binding, box],
        );
        expect(expired.rowCount).toBe(1);
      }
      if (variant === "revoked") {
        const updated = await grantFixtureKey(s.sam, SAM.password, keyId, 1, []);
        expect(updated.ok()).toBe(true);
      }
      if (variant === "ordinary") await schedule();
      await h.privateView.getByRole("button", { name: "Check delivery" }).click();
      if (variant === "ordinary") {
        const page = await finish(s, h);
        await expect
          .poll(() => mailCounts(box, subject), { timeout: 120000, intervals: [2000] })
          .toEqual({ total: 1, ordinary: 1 });
        const session = (await sessionsOf(s.sam)).find((row) => row.agentId === s.botId);
        if (!session) throw Error("Missing derived session");
        expect((await s.sam.delete(`/api/v1/browser-sessions/${session.id}`)).status()).toBe(204);
        await revoked(s, page);
      } else await returned(s, h, "manual");
      expect(
        (
          await asSuperuser("select 1 from app.stream_events where payload::text like '%'||$1||'%' limit 1", [
            binding,
          ])
        ).rowCount,
      ).toBe(0);
    }
    expect(await mailCounts(box, subject)).toEqual({ total: 1, ordinary: 1 });
    await withdraw(s.sam, SAM.password, s.personal, "remove");
    await withdraw(s.admin, ADMIN.password, s.shared, "remove");
  } finally {
    await s.shutdown();
  }
}
