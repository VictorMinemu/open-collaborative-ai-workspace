import { expect, test } from "@playwright/test";
import { checkOpaque, packagedViewer } from "./support/mini-app";

test("installed Files separates a cookie-free HTML frame from the bundled PDF renderer", async () => {
  test.setTimeout(180000);
  await packagedViewer(async ({ main, open, files, seed, checks, observed }) => {
    const path = `/agent/${seed.agentId}/files/saved`;
    checks[0] = 7;
    await open(path);
    await expect(main.getByTestId("agent-page")).toHaveAttribute("data-page", "files", { timeout: 15000 });
    await expect(main.getByRole("heading", { level: 1, name: "Files" })).toBeVisible();
    checks[0] = 8;
    await open(`${path}/${seed.htmlId}`);
    const holder = main.getByTestId("html-preview");
    await expect(holder).toBeVisible({ timeout: 15000 });
    checks[0] = 9;
    await expect(
      holder.contentFrame().getByRole("heading", { name: "Quarter review", exact: true }),
    ).toBeVisible({ timeout: 12000 });
    await checkOpaque(holder);
    const old = main.frames().find((frame) => frame.url().startsWith(`${files}?t=fpv1.`));
    if (!old) throw new Error();
    const first = await observed();
    expect(first.files).toBeGreaterThan(0);
    expect(first.viewer).toBe(0);
    checks[0] = 10;
    await seed.reviseHtml();
    await main.getByTestId("html-reload").click();
    await expect(
      holder.contentFrame().getByRole("heading", { name: "Updated review", exact: true }),
    ).toBeVisible({ timeout: 12000 });
    await expect.poll(() => old.isDetached()).toBe(true);
    await checkOpaque(holder);
    const second = await observed();
    expect(second.files).toBeGreaterThan(first.files);
    checks[0] = 11;
    const current = main.frames().find((frame) => frame.url().startsWith(`${files}?t=fpv1.`));
    if (!current || current === old || current.isDetached()) throw new Error();
    checks[0] = 110;
    await seed.withdrawHtml();
    // The owner's saved_file.deleted event removes the entire preview,
    // including Reload. Require the live unavailable state without a click.
    checks[0] = 111;
    await expect(main.getByTestId("files-unavailable")).toBeVisible({ timeout: 15000 });
    checks[0] = 112;
    await expect(main.getByTestId("html-reload")).toHaveCount(0);
    await expect(holder).toHaveCount(0);
    checks[0] = 113;
    await expect.poll(() => current.isDetached()).toBe(true);
    checks[0] = 114;
    await expect.poll(() => main.frames().some((frame) => frame.url().startsWith(`${files}?`))).toBe(false);
    checks[0] = 12;
    await open(`${path}/${seed.reportId}`);
    const pdf = main.getByTestId("pdf-viewer");
    await expect(pdf).toBeVisible({ timeout: 15000 });
    checks[0] = 13;
    await expect(pdf.locator("canvas").first()).toBeVisible({ timeout: 15000 });
    await expect(main.getByTestId("pdf-broken")).toHaveCount(0);
    await expect(main.locator("iframe")).toHaveCount(0);
    const final = await observed();
    expect(final.files).toBe(second.files);
    expect(final.viewer).toBe(0);
    expect(final.loaded).toBeGreaterThanOrEqual(2);
    checks[0] = 14;
  });
});
