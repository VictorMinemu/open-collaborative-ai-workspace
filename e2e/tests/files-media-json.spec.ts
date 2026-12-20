import { expect, test } from "@playwright/test";
import { captureThemes, savedText, workspace } from "../support/files-activity";
import { chartVideo, chime, documentFile } from "../support/files-media";
import { fakeSandboxd } from "../support/sandbox";

test("native players load metadata and pause, with a download when the codec fails", async ({ browser }) => {
  test.setTimeout(120000);
  const { page, open, close } = await workspace(browser, "players");
  try {
    await open(chime());
    const audio = page.locator("audio");
    await expect(audio).toHaveJSProperty("duration", 7, { timeout: 15000 });
    await audio.evaluate(async (el: HTMLAudioElement) => {
      el.muted = true;
      await el.play();
      el.pause();
    });
    await captureThemes(page, "media-audio");
    await open(await chartVideo(page));
    const video = page.locator("video");
    await expect(video).toHaveJSProperty("videoWidth", 960, { timeout: 15000 });
    await video.evaluate(async (el: HTMLVideoElement) => {
      el.muted = true;
      await el.play();
      await new Promise((resolve) => el.requestVideoFrameCallback(resolve));
      el.pause();
    });
    await captureThemes(page, "media-video");
    await open(savedText("Clip.mov", "Unsupported QuickTime recording", "video/quicktime"));
    const failure = page.getByTestId("media-unplayable");
    await expect(failure).toContainText("This browser can't play this file");
    await expect(failure.getByRole("button", { name: "Download" })).toBeVisible();
    await captureThemes(page, "media-unplayable");
  } finally {
    await close();
  }
});

test("the converter returns a pending preview, then a real PDF or a sandbox explanation", async ({
  browser,
}) => {
  test.skip(process.env.OCW_E2E_SANDBOX === "real", "Exercises deterministic fake broker failure controls.");
  test.setTimeout(120000);
  const { page, open, close } = await workspace(browser, "office");
  const broker = fakeSandboxd();
  try {
    const pattern = "**/api/v1/files/document?*";
    const ready = Promise.withResolvers<void>();
    let first = true;
    await page.route(pattern, async (route) => {
      // Hold only the next poll until both captures of the real 202 response have completed.
      if (!first) await ready.promise;
      first = false;
      await route.continue();
    });
    try {
      await open(documentFile("Sales review.docx"));
      await expect(page.getByTestId("document-converting")).toBeVisible();
      await captureThemes(page, "word-converting");
    } finally {
      ready.resolve();
    }
    await expect(page.getByTestId("document-preview-note")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("pdf-viewer").locator("canvas").first()).toBeVisible({ timeout: 15000 });
    await captureThemes(page, "word-pdf");
    await page.unroute(pattern);
    await broker.conversionFailure("unavailable");
    await open(documentFile("Regional plan.docx"));
    await expect(page.getByTestId("document-no-sandbox")).toBeVisible({ timeout: 15000 });
    await captureThemes(page, "word-no-sandbox");
  } finally {
    await broker.conversionFailure(null);
    await close();
  }
});

test("inspect a JSON path, switch representations and locate malformed input without losing the source", async ({
  browser,
}) => {
  test.setTimeout(120000);
  const { page, open, close } = await workspace(browser, "json");
  const field = (name: string) => page.getByTestId("json-" + name);
  try {
    const report = {
      title: "Quarterly sales",
      team: "Finance",
      notes: "Summarize adjustments and follow up on the three outstanding invoices. ".repeat(9),
      reviewed: false,
      totals: { invoices: 48, amount: 78200, currency: "EUR" },
      months: ["October", "November", "December"],
    };
    await open(savedText("Sales.json", JSON.stringify(report), "application/json"));
    await field("node").filter({ hasText: "Finance" }).click();
    await expect(field("path-bar")).toContainText("$.team");
    await expect(field("show-all")).toBeVisible();
    await captureThemes(page, "json-tree");
    await field("show-all").click();
    await expect(field("show-all")).toHaveText("Show less");
    await field("mode-formatted").click();
    await expect(field("formatted")).toContainText("Quarterly sales");
    await captureThemes(page, "json-formatted");
    await field("mode-raw").click();
    await expect(field("raw")).toContainText("Quarterly sales");
    await open(
      savedText(
        "Draft.json",
        '{\n  "name": "South",\n  "active": true,\n  "amount": ?\n}',
        "application/json",
      ),
    );
    await expect(field("invalid")).toContainText("line 4, column");
    await expect(field("raw")).toContainText("South");
    await captureThemes(page, "json-invalid");
    await field("invalid").getByRole("button").click();
    await expect(field("raw").locator("pre > span").nth(3)).toBeFocused();
    await open(
      savedText(
        "Events.jsonl",
        '{"event":"invoice paid","count":11}\n{"event":"missing value",}\n{"event":"invoice sent","count":14}\n{"event":"invoice pending","count":4}\n',
        "application/x-ndjson",
      ),
    );
    await expect(field("lines")).toContainText("Line 2: not valid JSON");
    await field("lines").locator("summary").first().click();
    await expect(field("tree")).toContainText("invoice paid");
    await captureThemes(page, "json-lines");
  } finally {
    await close();
  }
});
