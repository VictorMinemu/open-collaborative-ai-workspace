import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { chromium } from "@playwright/test";
import { allowPublicOutput, privateStep } from "../browser/private-signin.mjs";
import { privateFixturePage } from "./fake-site.mjs";

const origin = "https://signin.ocw.test";
const command = (contextId, generation, intent = "suspend") => ({
  contextId,
  generation,
  intent,
  origin,
  serviceId: "ocw-signin-fixture",
  serviceRevision: 1,
  expiresAt: new Date(Date.now() + 115000).toISOString(),
});
test("the source drops late frames, snapshot commands and download events before acknowledging a private operation", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
    const page = await context.newPage();
    // Intercept every request in this dedicated profile. No real site, network,
    // recording, image, or trace is involved in this fixture.
    await context.route("**/*", (route) =>
      route.fulfill({ contentType: "text/html", body: privateFixturePage() }),
    );
    await page.goto(`${origin}/login`);
    const ctx = {
      id: randomUUID(),
      page,
      context,
      takeover: true,
      navCount: 1,
      pendingNav: new Set(),
      pendingDownloads: 0,
      downloads: new Map(),
      refs: new Set(["a"]),
      humanInput: false,
    };
    const generation = randomUUID();
    const command1 = command(ctx.id, generation);
    const wait = Promise.withResolvers();
    const original = ctx.outputEpoch ?? 0;
    assert.equal(allowPublicOutput(ctx, original), true);
    const suspended = privateStep(ctx, command1, () => wait.promise);
    assert.equal(allowPublicOutput(ctx, original), false);
    await assert.rejects(privateStep(ctx, { ...command1, intent: "sign_in" }, async () => {}));
    wait.resolve();
    assert.deepEqual(await suspended, { generation, status: "suppressed" });
    assert.equal(ctx.refs.size, 0);
    const marker = randomUUID();
    await page.getByLabel("Synthetic field").fill(marker);
    // The fixture mirrors the field on the page. Only the epoch gate may
    // permit a public producer to run. Never inspect or capture its content.
    let published = 0;
    const publish = () => {
      if (allowPublicOutput(ctx, original)) published++;
    };
    publish();
    const result = await privateStep(ctx, { ...command1, intent: "sign_in" }, async () => {});
    assert.deepEqual(result, { generation, status: "confirmed" });
    assert.equal(JSON.stringify(result).includes(marker), false);
    publish();
    assert.equal(published, 0);
    await assert.rejects(privateStep(ctx, { ...command1, intent: "sign_in" }, async () => {}));
    await assert.rejects(
      privateStep(ctx, { ...command1, generation: randomUUID(), intent: "hand_back" }, async () => {}),
    );
    await page.goto("https://other.test/");
    await assert.rejects(privateStep(ctx, { ...command1, intent: "hand_back" }, async () => {}));
    await context.close();
    assert.equal(allowPublicOutput(ctx, original), false);
  } finally {
    await browser.close();
  }
});

test("navigation during a delayed suspension, a closed page and an unsupported operation fail without any output", async () => {
  const page = { url: () => `${origin}/login`, frames: () => [{}], isClosed: () => false };
  const make = () => ({
    id: randomUUID(),
    page,
    context: { pages: () => [page] },
    takeover: true,
    navCount: 1,
    pendingDownloads: 0,
    pendingNav: new Set(),
    downloads: new Map(),
    refs: new Set(),
  });
  for (const attack of [
    "change",
    "crash",
    "unknown",
    "unheld",
    "expired",
    "wrong-context",
    "wrong-service",
  ]) {
    const ctx = make();
    const input = command(ctx.id, randomUUID());
    if (attack === "unknown") input.intent = "other";
    if (attack === "unheld") ctx.takeover = false;
    if (attack === "expired") input.expiresAt = new Date(0).toISOString();
    if (attack === "wrong-context") input.contextId = randomUUID();
    if (attack === "wrong-service") input.serviceRevision++;
    await assert.rejects(
      privateStep(ctx, input, async () => {
        if (attack === "change") ctx.navCount++;
        if (attack === "crash") ctx.page = { ...page, isClosed: () => true };
      }),
    );
    assert.notEqual(ctx.privateOperation?.state, "suppressed");
  }
});
