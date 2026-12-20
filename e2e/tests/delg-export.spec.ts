import { randomUUID } from "node:crypto";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import {
  PERSONAL_EXPORT_LIMITS as limits,
  PersonalExportReceipt,
  PersonalExportStatus,
} from "../../packages/contracts/src/personal-export";
import { apiAs, BASE_URL, ensureMember } from "../support/actors";
import { seedChatAttachment } from "../support/agent-files";
import { compactNavigation, recordState } from "../support/delg-evidence";
import { type ArchiveExpectation, verifyPortableArchive } from "../support/delg-export";
import { beforeFirstPart, expireCopy, preparing, taskRecord } from "../support/delg-export-fixture";
import { authoredNote, provideSharedNote } from "../support/delg-sharing";
import type { MentionPayload } from "../support/fake-cell-plugin";
import { member, workspace } from "../support/files-activity";
import { askAgent, controlledCell } from "../support/files-turns";
import { putMemoryFile } from "../support/memory";
import { seedPersonalSkill } from "../support/skills";
import { API_URL } from "./env";

test.use({ trace: "off", video: "off", screenshot: "off" });
test.setTimeout(150_000);
const path = "/api/v1/me/exports";
const base = API_URL + path;
const panel = 'section[aria-labelledby="personal-export-heading"]';
const options = ["Personal memory", "My files", "My tasks", "My skills"];
const hidden = "Private planning instructions";
const note = "Orchard and greenhouse dates.";
const memory = "Remember the winter lunch menu.";
const title = "Orchard notes.txt";
const headers = { origin: BASE_URL };
type Owner = Awaited<ReturnType<typeof workspace>>;
const ui = (page: Page) => page.locator(panel);
const button = (page: Page, name: string) => ui(page).getByRole("button", { name, exact: true });
const cue = (page: Page, label: string) => ui(page).getByRole("heading", { name: label, exact: true });
async function openPanel(page: Page) {
  await page.goto(`${BASE_URL}/settings/profile`);
  await compactNavigation(page);
  await page.getByRole("button", { name: "Download my data", exact: true }).click();
  await expect(cue(page, "Download my data")).toBeVisible();
}
async function start(page: Page, code = 202) {
  const pending = page.waitForResponse((r) => r.url() === base && r.request().method() === "POST", {
    timeout: 25_000,
  });
  await button(page, "Prepare ZIP").click();
  const response = await pending;
  expect(response.status()).toBe(code);
  expect(response.headers()["cache-control"]).toContain("no-store");
  return response;
}
async function generate(page: Page) {
  const response = await start(page);
  const job = PersonalExportStatus.parse(await response.json());
  expect(job.status).toBe("queued");
  return job.id;
}
async function readStatus(page: Page, id: string) {
  const result = await page.request.get(`${base}/${id}`, { headers });
  expect(result.ok()).toBe(true);
  return PersonalExportStatus.parse(await result.json());
}
async function available(page: Page, id: string) {
  await expect(cue(page, "Ready to download")).toBeVisible({ timeout: 45_000 });
  const result = await readStatus(page, id);
  if (result.status !== "ready") throw new Error("Expected a published private copy");
  return result;
}
async function denied(api: APIRequestContext, id: string) {
  expect((await api.get(`${path}/${id}`)).status()).toBe(404);
  for (const action of ["receipt", "cancel"]) {
    const denied = await api.post(`${path}/${id}/${action}`, { data: {} });
    expect(denied.status()).toBe(404);
    expect(denied.headers()["content-disposition"]).toBeUndefined();
  }
}

async function privateSources(owner: Owner) {
  const { api, bot, userId } = owner;
  const saved = await authoredNote(api, note, title);
  await authoredNote(api, "Do not include the private system prompt.", "Restricted item.txt");
  const scope = await api.post("/api/v1/memory/scopes", { data: { kind: "personal", agentId: bot.id } });
  expect(scope.ok()).toBe(true);
  const { id } = (await scope.json()) as { id: string };
  // Each personal scope starts with a system-authored root. Only the
  // member-authored sibling may enter the copy.
  expect((await api.get(`/api/v1/memory/scopes/${id}/file?path=MEMORY.md`)).ok()).toBe(true);
  await putMemoryFile(api, id, "Recipes.md", memory);
  const { skillId, seq } = await seedPersonalSkill(api, {
    name: "seasonal-notes",
    title: "Seasonal notes",
    description: "Summarize the current harvest.",
    body: "# Seasonal notes\n\nSummarize this season's crop.\n",
  });
  const file = await api.get(`/api/v1/skills/${skillId}/versions/${seq}/files/SKILL.md`);
  expect(file.ok()).toBe(true);
  const { text } = (await file.json()) as { text: string };
  expect(typeof text).toBe("string");
  const cell = await controlledCell();
  try {
    await cell.ackAll();
    const turn = await askAgent(cell, api, bot.dmId, "Summarize the next planting dates.");
    const fields = { agentId: bot.id, eventId: turn.eventId };
    const started = await cell.request<{ ok: boolean; taskId: string }>("POST", "/tasks/start", {
      ...fields,
      goal: hidden,
    });
    expect(started.body.ok, "Creating a private task").toBe(true);
    const done = await cell.request<{ ok: boolean }>("POST", "/tasks/finish", {
      ...fields,
      summary: "Prepared the dates for winter.",
      outcome: "done",
    });
    expect(done.body.ok, "Finishing the private task").toBe(true);
    await cell.reply(turn, "Winter dates are ready.");
    await cell.turnDone(turn, "replied");
    return { saved, task: await taskRecord(userId, started.body.taskId), skill: text, seq };
  } finally {
    await cell.stop();
  }
}
async function replay(api: APIRequestContext, id: string, receipt: string) {
  const result = await api.post(`${base}/${id}/download`, {
    headers: {
      ...headers,
      "sec-fetch-site": "same-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "iframe",
      "content-type": "application/x-www-form-urlencoded",
    },
    data: `receipt=${receipt}`,
    maxRedirects: 0,
  });
  expect([403, 404, 409]).toContain(result.status());
  expect(result.headers()["content-disposition"]).toBeUndefined();
  expect(result.headers()["content-type"]).not.toContain("application/zip");
}
async function download(
  page: Page,
  current: Extract<PersonalExportStatus, { status: "ready" }>,
  expected: Omit<ArchiveExpectation, "cutoff" | "categories">,
) {
  const route = `${base}/${current.id}`;
  const proof = page.waitForResponse(
    (r) => r.url() === `${route}/receipt` && r.request().method() === "POST",
    { timeout: 15_000 },
  );
  const form = page.waitForRequest((r) => r.url() === `${route}/download`, { timeout: 15_000 });
  const saved = page.waitForEvent("download", { timeout: 20_000 });
  await button(page, "Download ZIP").click();
  const [response, request, disk] = await Promise.all([proof, form, saved]);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect(request.method()).toBe("POST");
  expect(request.headers()["content-type"]).toBe("application/x-www-form-urlencoded");
  expect(request.redirectedFrom()).toBeNull();
  const received = PersonalExportReceipt.safeParse(await response.json());
  if (!received.success) throw new Error("Missing one-time download response");
  const { receipt } = received.data;
  expect(request.postData() === `receipt=${receipt}`).toBe(true);
  expect(disk.suggestedFilename()).toBe("personal-data.zip");
  expect(disk.url() === `${route}/download`).toBe(true);
  expect(await disk.failure()).toBeNull();
  await expect(ui(page)).toContainText("Download requested");
  await expect(page.locator("input[name=receipt]")).toHaveCount(0);
  const chunks: Buffer[] = [];
  let bytes = 0;
  const stream = await disk.createReadStream();
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Unexpected download data");
    bytes += chunk.length;
    if (bytes > current.bytes || bytes > 2 * 1024 * 1024) throw new Error("Unexpected download size");
    chunks.push(chunk);
  }
  const totals = verifyPortableArchive(Buffer.concat(chunks), {
    ...expected,
    categories: current.categories,
    cutoff: current.cutoff,
    sha256: current.sha256,
    bytes: current.bytes,
  });
  expect(totals.entries).toBe(expected.entries.length);
  await expect
    .poll(async () => {
      const value = await readStatus(page, current.id);
      return value.status === "ready" && value.transfer === "completed";
    })
    .toBe(true);
  expect(
    await page.evaluate(async () => {
      const leaked = (value: string) => value.includes("px1.");
      if (
        leaked(location.href) ||
        leaked(document.documentElement.outerHTML) ||
        JSON.stringify(localStorage).includes("px1.") ||
        JSON.stringify(sessionStorage).includes("px1.")
      )
        return true;
      if (!("caches" in window)) return false;
      for (const key of await caches.keys()) {
        const cache = await caches.open(key);
        if ((await cache.keys()).some((r) => new URL(r.url).pathname.startsWith("/api/v1/me/exports")))
          return true;
      }
      return false;
    }),
  ).toBe(false);
  await replay(page.request, current.id, receipt);
}

test("the four-category copy contains only the member’s work, and a changed source or expiry ends delivery", async ({
  browser,
}) => {
  const owner = await workspace(browser, "delg-copy");
  const colleague = member(`copy-peer-${randomUUID().slice(-8)}`, "Ben Alvarez");
  await ensureMember(owner.admin, colleague, "developer");
  const peer = await apiAs(colleague);
  try {
    const { page, api, admin, userId } = owner;
    const { saved, task, skill, seq } = await privateSources(owner);
    const outside = "Shared by a colleague for review.";
    const incoming = await provideSharedNote(peer, api, userId, outside);
    await openPanel(page);
    const prepare = button(page, "Prepare ZIP");
    for (const label of options)
      await expect(ui(page).getByRole("button", { name: new RegExp(`^${label}`) })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    await recordState(page, "export", "select", panel, async () => {
      await expect(prepare).toBeEnabled();
      if ([390, 1440].includes(page.viewportSize()?.width ?? 0)) {
        await expect(ui(page).getByText(/ZIP with a JSON manifest/)).toBeInViewport({ ratio: 0.95 });
        await expect(prepare).toBeInViewport({ ratio: 0.95 });
      }
    });
    for (const label of options)
      await ui(page)
        .getByRole("button", { name: new RegExp(`^${label}`) })
        .click();
    await expect(prepare).toBeDisabled();
    for (const label of options)
      await ui(page)
        .getByRole("button", { name: new RegExp(`^${label}`) })
        .click();
    let job = "";
    await beforeFirstPart(async () => {
      job = await generate(page);
      await expect.poll(() => preparing(userId, job), { timeout: 22_000 }).toBe(true);
      await recordState(page, "export", "preparing", panel, async () => {
        await expect(ui(page)).toContainText("Preparing your copy");
        await expect(ui(page)).not.toContainText("Waiting to start");
        await expect(button(page, "Cancel preparation")).toBeEnabled();
      });
      expect(await preparing(userId, job)).toBe(true);
    });
    const current = await available(page, job);
    expect(current.categories).toEqual(["files", "memory", "skills", "tasks"]);
    expect(current.included).toBe(4);
    const excluded: ArchiveExpectation["excluded"] = [
      { reason: "sensitive", count: 1 },
      { reason: "unverified", count: 1 },
    ];
    expect(current.excluded).toEqual(excluded);
    await expect(ui(page)).not.toContainText("Restricted item");
    await expect(ui(page)).not.toContainText(incoming.file.name);
    await recordState(page, "export", "ready", panel, () =>
      expect(button(page, "Download ZIP")).toBeEnabled(),
    );
    for (const actor of [peer, admin]) await denied(actor, job);
    expect((await api.post(`${path}/${job}/receipt`, { data: {} })).status()).toBe(404);
    await download(page, current, {
      excluded,
      entries: [
        { category: "files", revision: 1, content: note },
        { category: "memory", revision: 1, content: memory },
        { category: "tasks", revision: 1, content: task },
        { category: "skills", revision: seq, content: skill, skillPath: "SKILL.md" },
      ],
      forbidden: [
        outside,
        incoming.file.name,
        hidden,
        "Restricted item",
        "system prompt",
        "MEMORY.md",
        userId,
        owner.bot.id,
        saved.id,
      ],
    });
    // The server can finish streaming before the owner's panel sees the completed transfer.
    await expect(ui(page)).toContainText("The server sent the ZIP.");
    await expect(button(page, "Download ZIP")).toBeEnabled();
    const edited = await api.patch(`/api/v1/me/saved-files/${saved.id}`, {
      data: { expectedVersion: saved.version, content: "The greenhouse date has changed." },
    });
    expect(edited.ok()).toBe(true);
    const [refusal] = await Promise.all([
      page.waitForResponse((r) => r.url() === `${base}/${job}/receipt` && r.request().method() === "POST", {
        timeout: 15000,
      }),
      button(page, "Download ZIP").click(),
    ]);
    expect(refusal.status()).toBe(409);
    expect(refusal.headers()["cache-control"]).toContain("no-store");
    const changed = ui(page).getByText("An item changed. Prepare a new copy.", { exact: true });
    await expect(changed).toBeVisible({ timeout: 12_000 });
    await expect(ui(page).getByRole("alert")).toHaveCount(0);
    await expect(button(page, "Download ZIP")).toHaveCount(0);
    // Repeat through this exact browser session. Inspect only the refusal,
    // without waiting for the browser debugger to buffer the prior response.
    const refusedAgain = await page.request.post(`${base}/${job}/receipt`, { headers, data: {} });
    expect(refusedAgain.status()).toBe(409);
    expect((await refusedAgain.text()).includes("px1.")).toBe(false);
    await recordState(page, "export", "changed", panel, () => expect(changed).toBeVisible());
    for (const label of options.filter((label) => label !== "My files"))
      await ui(page)
        .getByRole("button", { name: new RegExp(`^${label}`) })
        .click();
    await button(page, "Choose individual items").click();
    await expect(prepare).toBeDisabled();
    await ui(page)
      .getByRole("button", { name: /^Orchard notes/ })
      .click();
    await expect(ui(page)).not.toContainText("Restricted item");
    await expect(ui(page)).not.toContainText(incoming.file.name);
    const replacement = await generate(page);
    expect(replacement).not.toBe(job);
    const retry = await available(page, replacement);
    expect(retry.included).toBe(1);
    expect(retry.excluded).toEqual([]);
    await download(page, retry, {
      excluded: [],
      entries: [{ category: "files", revision: 2, content: "The greenhouse date has changed." }],
      forbidden: [note, hidden, outside],
    });
    await expireCopy(userId, replacement);
    // The regular status refresh withdraws the button even without a click.
    // The original session must also be refused at the delivery boundary.
    await expect(ui(page)).toContainText("Your copy expired.", { timeout: 40_000 });
    const expired = await page.request.post(`${base}/${replacement}/receipt`, { headers, data: {} });
    expect(expired.status()).toBe(409);
    expect(expired.headers()["content-disposition"]).toBeUndefined();
    expect((await expired.text()).includes("px1.")).toBe(false);
    await expect(ui(page).getByRole("alert")).toHaveCount(0);
    await expect(button(page, "Download ZIP")).toHaveCount(0);
    await recordState(page, "export", "expired", panel, () => expect(prepare).toBeEnabled());
    expect((await readStatus(page, replacement)).status).toBe("expired");
  } finally {
    await peer.dispose();
    await owner.close();
  }
});

test("an oversized private upload requires a deliberate smaller selection, with cancellation and later removal", async ({
  browser,
}) => {
  const owner = await workspace(browser, "delg-limits");
  const cell = await controlledCell();
  try {
    const { bot, api, page, userId } = owner;
    await cell.ackAll();
    const { messageId } = await seedChatAttachment(api, bot.dmId, {
      name: "Harvest log.txt",
      contentType: "text/plain",
      bytes: Buffer.alloc(limits.itemBytes + 1, 65),
    });
    const event = await cell.waitFor(
      (e) => e.type === "agent.mention.v1" && (e.data as unknown as MentionPayload).message?.id === messageId,
      30000,
    );
    const turn = event.data as unknown as MentionPayload;
    await cell.reply(turn, "The harvest log is available.");
    await cell.turnDone(turn, "replied");
    await authoredNote(api, note, title);
    await openPanel(page);
    await start(page, 413);
    const warning = cue(page, "Choose fewer categories or items");
    await expect(warning).toBeVisible();
    await recordState(page, "export", "limited", panel, () => expect(warning).toBeVisible());
    for (const label of options.filter((label) => label !== "My files"))
      await ui(page)
        .getByRole("button", { name: new RegExp(`^${label}`) })
        .click();
    await button(page, "Choose individual items").click();
    await expect(ui(page)).not.toContainText("Harvest log");
    await ui(page)
      .getByRole("button", { name: /^Orchard notes/ })
      .click();
    let id = "";
    await beforeFirstPart(async () => {
      id = await generate(page);
      await expect.poll(() => preparing(userId, id), { timeout: 22_000 }).toBe(true);
      const removing = page.waitForRequest((r) => r.url() === `${base}/${id}/cancel`, { timeout: 10_000 });
      await button(page, "Cancel preparation").click();
      await removing;
    });
    await expect(ui(page)).toContainText("Copy removed.");
    expect((await readStatus(page, id)).status).toBe("cancelled");
    await button(page, "Choose individual items").click();
    await ui(page)
      .getByRole("button", { name: /^Orchard notes/ })
      .click();
    const retry = await generate(page);
    expect((await available(page, retry)).included).toBe(1);
    await button(page, "Remove copy").click();
    await expect(ui(page)).toContainText("Copy removed.");
    expect((await readStatus(page, retry)).status).toBe("cancelled");
    expect((await page.request.post(`${base}/${retry}/receipt`, { headers, data: {} })).status()).toBe(409);
  } finally {
    await cell.stop();
    await owner.close();
  }
});
