import { expect, type Page, type Response } from "@playwright/test";
import { WORK_SESSION_GRAINS as G } from "../../packages/contracts/src/permissions";
import { WorkSessionDetail, WorkSessionDiff } from "../../packages/contracts/src/work-session";
import { expectNoSeriousA11y } from "../support/a11y";
import { BASE_URL } from "../support/actors";
import { test } from "../support/keys-test";
import { expectNoSidewaysScroll } from "../support/layout";
import { hideDetails, onPhone, showDetails } from "../support/session-controls";
import {
  accessFixture,
  heldRead,
  marker,
  privateFile,
  privateText,
  watchSession,
} from "../support/work-zone-access";
import { API_URL } from "./env";

test.use({ trace: "off", screenshot: "off", video: "off" });
const timeout = 30_000;
const first = "Review the sample";
const next = "Check one more example";

// Return counts to the private reporter, including on assertion failure.
const count = (page: Page, id: string, n: number) =>
  expect.poll(() => page.getByTestId(id).count(), { timeout, message: id }).toBe(n);

async function answered(page: Page, text: string) {
  await expect
    .poll(() => page.getByTestId("assistant-message").filter({ hasText: text }).count(), { timeout })
    .toBe(1);
  await expect
    .poll(
      async () => Number((await page.getByTestId("session-view").getAttribute("data-status")) === "idle"),
      { timeout },
    )
    .toBe(1);
}

async function submit(page: Page, text: string) {
  await page.getByTestId("composer").fill(text);
  await page.getByTestId("send-prompt").click({ timeout });
  await answered(page, text);
}

async function visiblePatch(page: Page) {
  await count(page, "changes-panel", 1);
  await expect.poll(() => page.getByTestId("changed-file").count(), { timeout }).toBeGreaterThan(0);
  await count(page, "changed-file", 1);
  await count(page, "file-diff", 1);
  await expect
    .poll(() => page.getByTestId("file-diff").filter({ hasText: marker, visible: true }).count(), { timeout })
    .toBe(1);
  await expect
    .poll(() => page.getByTestId("changed-file").filter({ hasText: privateFile }).count(), { timeout })
    .toBe(1);
  // A phone keeps the strip in the prompt options; its bar carries the number of files instead.
  await count(page, "footer-diffstat", onPhone(page) ? 0 : 1);
  await count(page, "changes-card", 1);
  await expect
    .poll(
      () =>
        page
          .getByTestId("session-header")
          .getByTestId(/^(?:tab|open|bar)-changes$/u)
          .filter({ hasText: "1" })
          .count(),
      { timeout },
    )
    .toBe(1);
}

async function masked(page: Page) {
  for (const id of [
    "changes-card",
    "changes-panel",
    "file-diff",
    "changed-file",
    "footer-diffstat",
    "open-diff",
    "refresh-diff",
    "tab-changes",
    "open-changes",
    "bar-changes",
  ])
    await count(page, id, 0);
  await expect
    .poll(
      () =>
        page.evaluate(
          (needles) => needles.filter((s) => document.body.textContent?.includes(s)).length,
          privateText,
        ),
      { timeout },
    )
    .toBe(0);
  await expect
    .poll(
      () =>
        page
          .getByTestId("session-footer")
          .filter({ hasText: /\bmain\b/u })
          .count(),
      { timeout },
    )
    .toBe(0);
}

test("only the viewer losing Changes drops late patches and keeps the conversation", async ({
  browser,
}, info) => {
  test.setTimeout(210_000);
  const project = info.project.name;
  const mobile = project === "mobile";
  await accessFixture(browser, project, async (f) => {
    const { reader, peer, id, path } = f;
    const page = reader.page;
    const url = API_URL + path;
    await submit(peer.page, first);
    await answered(page, first);
    const peerSummaries = peer.seen.summaries;
    const readerSummaries = reader.seen.summaries;
    await f.checkReaders();
    await expect.poll(() => peer.seen.summaries, { timeout }).toBeGreaterThan(peerSummaries);
    await expect.poll(() => reader.seen.summaries, { timeout }).toBeGreaterThan(readerSummaries);
    for (const tab of [peer.page, page]) {
      await count(tab, "changes-card", 1);
      // A diff stat can arrive before the authorized file listing. Check the actual
      // projection before using the button so a pending render cannot consume Enter.
      const authorized = () => tab.getByTestId("changes-card").filter({ hasText: privateFile }).count();
      if (tab === peer.page) await expect.poll(authorized, { timeout }).toBe(1);
      else await expect.poll(authorized, { timeout }).toBe(1);
      const open = tab.getByTestId("open-diff");
      if (mobile) await open.tap({ timeout });
      else {
        await open.focus();
        await open.press("Enter");
      }
      const panel = () => tab.getByTestId("changes-panel").count();
      if (tab === peer.page) await expect.poll(panel, { timeout }).toBe(1);
      else await expect.poll(panel, { timeout }).toBe(1);
      const files = () => tab.getByTestId("changed-file").count();
      if (tab === peer.page) await expect.poll(files, { timeout }).toBeGreaterThan(0);
      else await expect.poll(files, { timeout }).toBeGreaterThan(0);
      expect(await files()).toBe(1);
      await visiblePatch(tab);
    }
    const delivered = reader.seen.changed;
    const reads = reader.seen.diffReads;
    const diff = await heldRead(page, `${url}/diff`, (body) => {
      const result = WorkSessionDiff.safeParse(body).data;
      return (
        result?.files.length === 1 && result.files[0]?.path === privateFile && result.patch.includes(marker)
      );
    });
    try {
      const summaries = reader.seen.summaries;
      await page.getByRole("button", { name: "Refresh changes" }).click({ timeout });
      await diff.ready();
      await expect.poll(() => reader.seen.summaries, { timeout }).toBeGreaterThan(summaries);
      reader.seen.allowSummary = false;
      expect(reader.seen.diffReads).toBe(reads + 1);
      const currentRights = (body: unknown) => {
        const result = WorkSessionDetail.safeParse(body).data;
        return (
          result?.session.id === id &&
          result.viewerCan?.includes(G.DIFF_VIEW) === false &&
          result.viewerCan.includes(G.PROMPT) &&
          result.session.branch === null &&
          result.session.diffStat === null
        );
      };
      const detail = await heldRead(page, url, currentRights);
      let responses = 0;
      let accepted = 0;
      const observeDetail = async (response: Response) => {
        if (response.url() !== url || response.request().method() !== "GET" || response.status() !== 200)
          return;
        responses++;
        if (currentRights(await response.json().catch(() => undefined))) accepted++;
      };
      page.on("response", observeDetail);
      try {
        await f.withdraw();
        await expect.poll(() => reader.seen.changed, { timeout }).toBeGreaterThan(delivered);
        await detail.ready();
        // The earlier patch has already been authorized. The replacement rights are still in transit.
        await masked(page);
        await answered(page, first);
        await visiblePatch(peer.page);
        const patch = await diff.release();
        expect(patch.delivered + patch.cancelled).toBe(1);
        await masked(page);
        expect(reader.seen.diffReads).toBe(reads + 1);
        // The org and personal notifications can supersede one another. Check the
        // actual browser response, including a replacement issued after release.
        expect(responses).toBe(0);
        const refreshed = await detail.release();
        expect(refreshed.held).toBeGreaterThan(0);
        expect(refreshed.delivered + refreshed.cancelled).toBe(refreshed.held);
        await expect.poll(() => responses, { timeout }).toBeGreaterThan(0);
        await expect.poll(() => accepted, { timeout }).toBeGreaterThan(0);
      } finally {
        page.off("response", observeDetail);
        await detail.release();
      }
    } finally {
      await diff.release();
    }

    const current = await test.step("Read the session as the participant", () => f.currentReader());
    expect(Number(current.session.id === id)).toBe(1);
    expect(Number(current.viewerCan?.includes(G.PROMPT))).toBe(1);
    expect(Number(current.viewerCan?.includes(G.DIFF_VIEW))).toBe(0);
    expect(Number(current.session.branch === null)).toBe(1);
    expect(Number(current.session.diffStat === null)).toBe(1);
    await test.step("Recheck the list and refused changes", () => f.checkWithdrawal(current));
    await masked(page);
    await visiblePatch(peer.page);
    if (mobile) await page.keyboard.press("Escape");
    await submit(page, next);
    await answered(peer.page, next);
    await visiblePatch(peer.page);
    await masked(page);
    expect(reader.seen.subscriptions).toBe(1);
    expect(peer.seen.subscriptions).toBe(1);
    expect(reader.seen.revoked).toBe(0);

    // An ordinary tool may be expanded without restoring raw output from the device.
    await page.getByTestId("turn-summary").first().click({ timeout });
    await page.getByTestId("tool-group").first().getByRole("button").first().click({ timeout });
    await page.getByTestId("tool-card").first().getByRole("button").click({ timeout });
    await count(page, "tool-details", 1);
    await masked(page);
    const viewport = page.viewportSize();
    if (!viewport) throw Error("Expected a fixed viewport");
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ reducedMotion: "reduce", colorScheme });
      await expectNoSeriousA11y(page, '[data-testid="session-header"]', { requireAxe: true });
      await expectNoSidewaysScroll(page);
    }
    await page.setViewportSize({ width: 320, height: viewport.height });
    await expectNoSidewaysScroll(page);
    const previous = await page.evaluate(() => {
      const style = document.documentElement.style;
      const original = style.fontSize;
      style.fontSize = "200%";
      return original;
    });
    await expectNoSidewaysScroll(page);
    await masked(page);
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, previous);
    await page.setViewportSize(viewport);
    await showDetails(page);
    await expect
      .poll(() => page.getByTestId(mobile ? "open-queue" : "tab-queue").count(), { timeout })
      .toBe(1);
    await masked(page);
    await hideDetails(page);
    expect(reader.seen.diffReads).toBe(reads + 1);
    const before = reader.seen.changed;
    reader.seen.allowSummary = true;
    await f.restore();
    await expect.poll(() => reader.seen.changed, { timeout }).toBeGreaterThan(before);
    await count(page, "changes-card", 1);
    if (mobile) await page.getByTestId("open-diff").tap({ timeout });
    await visiblePatch(page);
    expect(reader.seen.diffReads).toBeGreaterThan(reads + 1);
    await visiblePatch(peer.page);

    // The second tab has a genuine authorized history response, but no session subscription yet.
    const late = await page.context().newPage();
    const handoff = watchSession(late, id, reader.userId);
    const history = await heldRead(late, url, (body) => {
      const result = WorkSessionDetail.safeParse(body).data;
      return (
        result?.session.id === id &&
        result.prompts.length === 2 &&
        result.viewerCan?.includes(G.DIFF_VIEW) === true
      );
    });
    try {
      await late.goto(`${BASE_URL}/work-zone/${id}`, { waitUntil: "domcontentloaded" });
      await history.ready();
      expect(handoff.subscriptions).toBe(0);
      reader.seen.allowSummary = false;
      await f.remove();
      await expect.poll(() => reader.seen.revoked, { timeout }).toBe(1);
      await count(page, "session-access-lost", 1);
      await history.release();
      await expect
        .poll(
          () =>
            late
              .getByTestId("session-access-lost")
              .or(late.getByText("Session not found", { exact: true }))
              .count(),
          { timeout },
        )
        .toBe(1);
      for (const tab of [late, page]) {
        await count(tab, "composer", 0);
        await count(tab, "assistant-message", 0);
        await masked(tab);
      }
      expect(handoff.subscriptions).toBe(0);
      expect(handoff.deliveries + handoff.leaked).toBe(0);
      await late.reload();
      await expect
        .poll(() => late.getByText("Session not found", { exact: true }).count(), { timeout })
        .toBe(1);
      expect(
        await late.evaluate(
          (title) => Number(document.title.includes(title) || document.body.textContent?.includes(title)),
          f.title,
        ),
      ).toBe(0);
    } finally {
      await history.release();
      await late.close();
    }
    await visiblePatch(peer.page);
    const afterLoss = reader.seen.deliveries;
    if (mobile) await peer.page.keyboard.press("Escape");
    await submit(peer.page, "Confirm the final result");
    expect(reader.seen.deliveries).toBe(afterLoss);
    await count(page, "session-view", 0);
    await count(page, "session-reopen", 0);
    reader.seen.allowSummary = true;
    await f.reinstate();
    await count(page, "session-reopen", 1);
    await count(page, "session-view", 0);
    const reopen = page.getByTestId("session-reopen");
    await reopen.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    expect(
      await reopen.evaluate((node) =>
        Number(node === document.activeElement && node.matches(":focus-visible")),
      ),
    ).toBe(1);
    await page.keyboard.press("Enter");
    await answered(page, "Confirm the final result");
    await expect.poll(() => reader.seen.subscriptions, { timeout }).toBe(2);
    await count(page, "changes-card", 1);
    expect(peer.seen.subscriptions).toBe(1);
  });
});
