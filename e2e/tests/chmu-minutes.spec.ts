import { expect, type Page, test } from "@playwright/test";
import { openAs, SAM } from "../support/actors";
import { controlMeetings, meetingApi, meetingWorld, modelAction } from "../support/chmu-meeting-world";
import { fixtureAudio } from "../support/chmu-meetings";
import { expectNoSidewaysScroll } from "../support/layout";
import { shot } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
test.setTimeout(160000);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
test("a recording becomes a private reviewed draft and only the approved fields reach the current project audience", async ({
  browser,
}, info) => {
  const f = await meetingWorld();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  try {
    const room = await f.channel();
    await f.open(page);
    const accounts = page.getByLabel("Recording account");
    await accounts.selectOption(f.other);
    await expect(button(page, "Select recording")).toBeVisible();
    await accounts.selectOption(f.work);
    await expect(page.getByText(/· No generated transcript$/u)).toBeVisible();
    await expect(button(page, "Select recording")).toHaveCount(1);
    await expectNoSidewaysScroll(page);
    await shot(page, "M/recordings-" + info.project.name);
    await button(page, "Select recording").click();
    await expect(page.getByRole("heading", { name: /Design review.*Work/u })).toBeVisible();
    await modelAction(page, "Generate minutes");
    await expect(page.getByRole("heading", { name: "Review minutes", exact: true })).toBeVisible({
      timeout: 30000,
    });
    await expect(page.getByText(/No tasks have been assigned/u)).toBeVisible();
    const summary = "Review our private project schedule.";
    await page.getByLabel("Summary 1").fill(summary);
    await page.getByLabel("Owner", { exact: true }).fill("Riley");
    await page.getByLabel("Due date", { exact: true }).fill("2030-09-08");
    await expectNoSidewaysScroll(page);
    await shot(page, "M/review-" + info.project.name);
    await button(page, "Discard changes").click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.getByLabel("Summary 1")).toHaveValue(summary);
    const saved = page.waitForResponse(
      (r) => r.url().endsWith(meetingApi + "/drafts") && r.request().method() === "POST",
    );
    await button(page, "Save reviewed draft").click();
    const response = await saved;
    expect(response.status()).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const draft = meetingApi + "/drafts/" + id;
    for (const actor of [f.owner, f.revoked]) expect((await actor.get(draft)).status()).toBe(404);
    await button(page, "Close").click();
    await button(page, "Reviewed drafts").click();
    await page
      .getByRole("button", { name: /Review our private project schedule/u })
      .first()
      .click();
    await expect(page.getByLabel("Owner", { exact: true })).toHaveValue("Riley");
    const share = button(page, "Share in a project channel");
    await share.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Project channel").selectOption(room.id);
    await dialog.getByRole("button", { name: "Review post", exact: true }).click();
    const publish = dialog.getByRole("button", { name: "Publish to channel", exact: true });
    await expect(publish).toBeVisible();
    await expect(dialog).toContainText(summary);
    await expect(dialog).not.toContainText("Riley");
    await expect(dialog).toContainText("2 people");
    await expectNoSidewaysScroll(page);
    await shot(page, "M/confirm-" + info.project.name);
    await room.include(f.revokedId);
    await publish.click();
    await dialog.getByRole("button", { name: "Review changes", exact: true }).click();
    await expect(dialog).toContainText("3 people");
    const published = page.waitForResponse((r) => r.url().endsWith(draft + "/publish"));
    await publish.click();
    expect((await published).status()).toBe(200);
    await expect(share).toBeFocused();
    const link = page.getByRole("link", { name: "View post in #" + room.name, exact: true });
    await expect(link).toHaveAttribute("href", new RegExp("^/chat/" + room.id + "\\?m=", "u"));
    const posted = await link.getAttribute("href");
    await button(page, "Delete draft").click();
    await dialog.getByRole("button", { name: "Delete draft", exact: true }).click();
    await expect(page.getByText("Draft deleted.", { exact: true }).first()).toBeVisible();
    expect((await f.peer.get(draft)).status()).toBe(404);
    await page.goto(new URL(posted!, page.url()).href);
    await expect(page.getByText(summary, { exact: false }).first()).toBeVisible();
    expect((await controlMeetings()).transcriptions).toBe(f.initial.transcriptions);
  } finally {
    await context.close();
    await f.close();
  }
});

test("long synthetic audio requires a separate confirmation to retry the failed part and forgets the review on access loss", async ({
  browser,
}, info) => {
  const f = await meetingWorld();
  const { page, context } = await openAs(browser, SAM, info.project.name);
  const config = "/api/v1/dictation/settings";
  try {
    expect((await f.owner.put(config, { data: { engine: "self_hosted" } })).ok()).toBe(true);
    await f.open(page);
    await button(page, "Upload audio").click();
    const choose = page.getByLabel("Choose audio file");
    const input = { name: "sample.wav", mimeType: "audio/wav", buffer: fixtureAudio(301, "retry") };
    await choose.setInputFiles(input);
    await expect(page.getByText(/5 min 1 s · 2 parts/u)).toBeVisible();
    expect((await controlMeetings()).transcriptions).toBe(f.initial.transcriptions);
    await shot(page, "M/consent-" + info.project.name);
    await button(page, "Process audio").click();
    const retry = button(page, "Retry this part");
    await expect(retry).toBeVisible({ timeout: 50000 });
    await expect(page.getByText(/Part 2 of 2/u)).toBeVisible();
    await expect(page.getByText(/charged again/u)).toBeVisible();
    expect((await controlMeetings()).transcriptions - f.initial.transcriptions).toBe(2);
    await shot(page, "M/recovery-" + info.project.name);
    await retry.click();
    await expect(page.getByRole("heading", { name: "Audio processed" })).toBeVisible();
    expect((await controlMeetings()).transcriptions - f.initial.transcriptions).toBe(3);
    await modelAction(page, "Generate minutes");
    await expect(page.getByLabel("Summary 1")).toBeVisible();
    await button(page, "Discard changes").click();
    await page.getByRole("dialog").getByRole("button", { name: "Discard", exact: true }).click();
    await page.getByLabel("Recording account").selectOption(f.work);
    await button(page, "Select recording").click();
    await modelAction(page, "Generate minutes");
    await expect(page.getByLabel("Summary 1")).toBeVisible();
    await controlMeetings({ revision: 2 });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(
      page.getByText("These notes are no longer available.", { exact: true }).first(),
    ).toBeVisible();
    await expect(page.getByLabel("Summary 1")).toHaveCount(0);
  } finally {
    await f.owner.put(config, { data: { engine: null } });
    await context.close();
    await f.close();
  }
});
