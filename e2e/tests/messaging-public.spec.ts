import { expect, test } from "@playwright/test";
import {
  account,
  button,
  capture,
  disconnect,
  fixture,
  member,
  root,
  settings,
  step,
} from "../support/messaging";
import { peer } from "../support/messaging-control";
import { ledger } from "../support/messaging-ledger";
import {
  access,
  assign,
  botConnection,
  cell,
  consent,
  enable,
  openThread,
  operator,
  personalBot,
  profile,
  selectAccount,
  teamBot,
  threads,
  waitThread,
} from "../support/messaging-profiles";

const eventual = { timeout: 20_000 };
test("only public information reaches the bounded model and offline opt outs win", async ({
  browser,
}, info) => {
  const f = await fixture(browser, info);
  const { admin, page } = f;
  const agent = await teamBot(admin);
  const bridge = await cell();
  try {
    const initial = await peer.modelStats();
    const link = await step("Connect a public web fixture", () => f.linked("whatsapp", "public"));
    const { id } = link;
    const scope = await step("Check public pricing and purpose", async () => {
      await expect(page.getByText(/No verified price/)).toBeVisible();
      const p = await profile(page, agent, "Entry information", { contactLimit: 2 });
      const version = (await account(admin, id)).revision;
      const bad = await admin.post(root + "/accounts/" + id + "/profiles", {
        data: {
          expectedRevision: version,
          agentId: agent,
          scope: { ...p.scope, model: { ...p.scope.model, modelId: "absent-price" } },
        },
      });
      expect(bad.status()).toBe(400);
      await enable(page, admin, id);
      return p;
    });
    await step("Reject unrelated questions and private requests", async () => {
      await peer.events(id, ["unknown"], 2);
      await peer.events(id, ["private"], 3);
      await expect
        .poll(
          async () => (await threads(admin, id)).filter((t) => t.reason === "purpose" && t.waiting).length,
          eventual,
        )
        .toBe(2);
      expect((await peer.modelStats()).calls).toBe(initial.calls);
      expect((await peer.stats(id)).sends).toBe(0);
    });
    await step("Test a model asking for a new destination", async () => {
      await peer.model("unsafe");
      await peer.events(id, ["ticket"], 4);
      await waitThread(admin, id, (t) => t.reason === "answer_review" && t.waiting);
      expect((await peer.stats(id)).sends).toBe(0);
      await peer.model("ok");
      const profiles = await admin.get(root + "/accounts/" + id + "/profiles");
      expect((await profiles.json()).profiles[0].id === scope.id).toBe(true);
    });
    await step("Stop a generation on an offline batch", async () => {
      await peer.model("pause");
      await peer.events(id, ["ticket"]);
      await expect.poll(async () => (await peer.modelStats()).held, eventual).toBe(1);
      await peer.events(id, ["offline-baja"]);
      const row = await waitThread(admin, id, (t) => t.suppressed);
      expect(row.fresh).toBe(false);
      await peer.model("ok");
      await expect.poll(async () => (await ledger(id)).charged, eventual).toBe(2);
      expect(await ledger(id)).toMatchObject({
        submitted: 0,
        attempts: 0,
        suppressed: 1,
        stopped: 1,
        modelAudits: 2,
        unsafeAudits: 0,
        spent: 8,
      });
      await openThread(page, row.id);
      const note = page.getByText(/Only this contact can opt back in/);
      await expect(note).toBeVisible();
      if (info.project.name === "mobile")
        await expect.poll(() => note.locator("..").evaluate((card) => card.clientWidth)).toBeGreaterThan(350);
      await capture(page, info, "messaging-suppressed", note.locator(".."));
      expect((await peer.stats(id)).sends).toBe(0);
    });
    await step("Ignore replayed opt in and require a fresh event", async () => {
      await peer.events(id, ["offline-alta", "ticket"]);
      await expect.poll(async () => (await peer.stats(id)).remaining).toBe(0);
      await peer.events(id, ["alta"]);
      await waitThread(admin, id, (t) => !t.suppressed && !t.fresh && !t.waiting);
      expect((await peer.modelStats()).calls).toBe(initial.calls + 2);
      expect((await peer.stats(id)).sends).toBe(0);
      await peer.events(id, ["ticket"]);
      await expect.poll(async () => (await ledger(id)).submitted, eventual).toBe(1);
      expect(await peer.stats(id)).toMatchObject({ sends: 1, disclosures: 1 });
      expect(await ledger(id)).toMatchObject({
        held: 0,
        spent: 12,
        charged: 3,
        attempts: 1,
        deliveryAudits: 1,
        modelAudits: 3,
      });
      await peer.events(id, ["ticket"]);
      await waitThread(admin, id, (t) => t.reason === "budget" && t.waiting);
      expect((await peer.modelStats()).calls).toBe(initial.calls + 3);
    });
    await step("Stop before submission after connection loss", async () => {
      await peer.model("pause");
      await peer.events(id, ["ticket"], 6);
      await expect.poll(async () => (await peer.modelStats()).held, eventual).toBe(1);
      await selectAccount(page, link.label);
      await disconnect(page, false);
      await peer.model("ok");
      await expect.poll(async () => (await ledger(id)).charged, eventual).toBe(4);
      expect(await ledger(id)).toMatchObject({ attempts: 1, submitted: 1, unsafeAudits: 0 });
      expect((await peer.modelStats()).leaks).toBe(0);
      expect(bridge.toolCallRequests).toHaveLength(0);
    });
  } finally {
    await peer.model("ok");
    await bridge.stop();
    await f.close();
  }
});

test("owner consent and civil hours apply before each attempt", async ({ browser }, info) => {
  const f = await fixture(browser, info);
  const { admin, page } = f;
  const owner = await f.as(await member(admin, "developer"));
  const agent = await personalBot(owner.api);
  const bridge = await cell();
  try {
    const start = await peer.modelStats();
    const link = await step("Connect a personal purpose", () => f.linked("telegram", "public"));
    const profileRow = await step("Request a bounded revision", () =>
      profile(page, agent, "Guest desk", { personal: true, closed: true, zone: "America/New_York" }),
    );
    await step("Refuse operator self approval", async () => {
      const response = await admin.post(root + "/consents/" + profileRow.id, {
        data: { expectedRevision: profileRow.revision, decision: "approved" },
      });
      expect([403, 404]).toContain(response.status());
      await expect(button(page, "Enable automatic replies")).toHaveCount(0);
      await consent(owner.page, link.label);
      await selectAccount(page, link.label);
      await enable(page, admin, link.id);
      await expect(page.getByText(/Closed · America\/New_York/)).toBeVisible();
    });
    await step("Handle a human request and opt out while closed", async () => {
      const id = link.peerId;
      await peer.events(id, ["ticket", "baja", "alta"]);
      await peer.events(id, ["persona", "ticket"], 2);
      await peer.events(id, ["ticket"], 3);
      await waitThread(admin, link.id, (t) => t.person && t.waiting);
      await waitThread(admin, link.id, (t) => t.reason === "closed" && t.waiting);
      expect(await ledger(link.id)).toMatchObject({ suppressed: 1, turns: 0, attempts: 0 });
      expect((await peer.modelStats()).calls).toBe(start.calls);
      expect((await peer.stats(id)).sends).toBe(0);
    });
    await step("Withdraw an approved scope", async () => {
      await consent(owner.page, link.label, false);
      expect((await account(admin, link.id)).automatic).toBe(false);
      await peer.events(link.peerId, ["ticket"], 4);
      await waitThread(admin, link.id, (t) => t.route === "unassigned" && t.waiting);
      expect((await ledger(link.id)).attempted).toBe(0);
      expect((await peer.stats(link.peerId)).sends).toBe(0);
    });
  } finally {
    await bridge.stop();
    await f.close();
  }
});

test("the final euro is reserved once and an uncertain delivery is never retried", async ({
  browser,
}, info) => {
  const f = await fixture(browser, info);
  const { page, admin } = f;
  const op = await operator(admin);
  const viewer = await f.as(op);
  const agent = await teamBot(admin);
  const bridge = await cell();
  try {
    const start = await peer.modelStats();
    await page.goto(settings);
    const link = await step("Create a ticket account", () => f.create("telegram", "public"));
    await access(page, [op]);
    const bot = await botConnection(page, admin, link.id);
    await step("Set an exact euro ceiling", async () => {
      await profile(page, agent, "Ticket desk", { eur: "0.000076" });
      await enable(page, admin, link.id);
      await peer.events(bot.id, ["unknown"], 5);
      await peer.events(bot.id, ["private"], 6);
      await expect
        .poll(
          async () => (await threads(admin, link.id)).filter((t) => t.reason === "purpose").length,
          eventual,
        )
        .toBe(2);
      expect((await peer.modelStats()).calls).toBe(start.calls);
    });
    await step("Hold the last affordable request", async () => {
      await peer.model("pause");
      await peer.mode(bot.id, "unknown");
      await Promise.all([peer.events(bot.id, ["ticket"], 1), peer.events(bot.id, ["ticket"], 2)]);
      await expect.poll(async () => (await peer.modelStats()).held, eventual).toBe(1);
      await waitThread(admin, link.id, (t) => t.reason === "budget" && t.waiting);
      expect(await ledger(link.id)).toMatchObject({
        held: 76,
        spent: 0,
        admitted: 1,
        attempted: 1,
        charged: 0,
      });
      await selectAccount(page, link.label);
      const section = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "Automatic replies", exact: true }) });
      await expect(section.getByText("€0.000076")).toBeVisible();
      await capture(page, info, "messaging-limits", section);
      await peer.model("ok");
      await expect.poll(async () => (await ledger(link.id)).uncertain, eventual).toBe(1);
      expect(await ledger(link.id)).toMatchObject({
        held: 0,
        spent: 4,
        charged: 1,
        attempts: 1,
        submitted: 0,
        deliveryAudits: 1,
        modelAudits: 1,
        unsafeAudits: 0,
      });
      expect((await peer.modelStats()).calls).toBe(start.calls + 1);
    });
    await step("Review an ambiguous outcome without resending", async () => {
      const row = await waitThread(admin, link.id, (t) => t.reason === "unknown" && t.waiting);
      await openThread(viewer.page, row.id);
      await assign(viewer.page, "Claim");
      await expect(viewer.page.getByText("Outcome unknown", { exact: true })).toBeVisible({
        timeout: 10_000,
      });
      await expect(viewer.page.getByLabel("Private reply")).toBeDisabled();
      await button(viewer.page, "Acknowledge").click();
      await expect(viewer.page.getByText("Outcome unknown · Reviewed")).toBeVisible({ timeout: 10_000 });
      await expect(viewer.page.getByLabel("Private reply")).toBeEnabled();
      await peer.mode(bot.id, "ok");
      await peer.events(bot.id, ["ticket"], 3);
      await expect
        .poll(
          async () => (await threads(admin, link.id)).filter((t) => t.reason === "budget").length,
          eventual,
        )
        .toBe(2);
      expect(await ledger(link.id)).toMatchObject({
        attempts: 1,
        uncertain: 1,
        reviewed: 1,
        submitted: 0,
        unsafeAudits: 0,
      });
      expect(await peer.stats(bot.id)).toMatchObject({ sends: 1, disclosures: 1 });
      expect((await peer.modelStats()).leaks).toBe(0);
      await disconnect(page);
      expect((await ledger(link.id)).uncertain).toBe(1);
    });
  } finally {
    await peer.model("ok");
    await bridge.stop();
    await f.close();
  }
});
