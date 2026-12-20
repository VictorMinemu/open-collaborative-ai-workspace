import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type FrameLocator, type Page, test } from "@playwright/test";
import { inspectionExample, sampleVisit } from "../../packages/contracts/src/mini-app-examples";
import { miniAppLimits } from "../../packages/contracts/src/mini-app-limits";
import { appThemes, captureApp, openPanel, proposeNote, saveNote } from "../support/mini-app-captures";
import { appClient, arrangeRows, raceChanges } from "../support/mini-app-client";
import { parseAppCsv, watchMount } from "../support/mini-app-data";
import { publishFor, startAppWorkspace } from "../support/mini-apps";

async function proposeReport(page: Page, frame: FrameLocator, report: string) {
  await frame.getByRole("button", { name: "View visit" }).click();
  await frame.getByLabel("Pre-report", { exact: true }).fill(report);
  await frame.getByRole("button", { name: "Save pre-report" }).click();
  await expect(page.getByRole("dialog", { name: "Confirm change" })).toContainText(report);
}

async function readExport(page: Page, retain: boolean) {
  await page.getByRole("button", { name: "Export CSV" }).click();
  const dialog = page.getByRole("dialog", { name: "Export CSV" });
  await expect(dialog.getByRole("checkbox", { name: "Site" })).toBeChecked();
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download CSV", exact: true }).click();
  const data = await readFile(await (await download).path(), "utf8");
  const rows = parseAppCsv(data);
  expect(rows[0]).toEqual(["Site", "Visit date", "Pre-report", "Priority", "Status"]);
  expect(rows).toHaveLength(2);
  expect(rows[1]?.[0]).toBe("Text: =1+2");
  const dir = process.env.OCW_E2E_SCREENSHOT_DIR;
  if (retain && dir) await writeFile(join(dir, "0737-quoted-export.csv"), data, { mode: 0o600 });
}

for (const theme of appThemes) {
  test(
    "compares a stale save without overwriting the winning projection in " + theme,
    async ({ browser }, info) => {
      test.setTimeout(150_000);
      const w = await startAppWorkspace(browser, info.project.name, theme);
      try {
        const { reader, owner } = w;
        const details = await publishFor(w, inspectionExample);
        const scope = details.summary.scope;
        const seed = await appClient(owner, scope);
        const row = await seed.run({
          op: "ocw.db.create",
          alias: "visits",
          values: { ...sampleVisit, site: "=1+2" },
        });
        await seed.close();
        if (row.kind !== "saved") throw new Error("Expected an authorized visit.");
        const observed = watchMount(reader.page);
        const author = await openPanel(owner, details);
        const peer = await openPanel(reader, details);
        await expect(peer.frame.getByText("=1+2", { exact: true })).toBeVisible();
        await saveNote(author.frame, owner.page, "Call the site supervisor");
        await expect(peer.frame.getByText("Call the site supervisor", { exact: true })).toBeVisible();
        await expect(peer.frame.getByRole("button", { name: "Save note" })).toHaveCount(0);
        const other = await appClient(reader, scope);
        const theirNotes = await other.run({ op: "ocw.db.query", alias: "notes", query: {} });
        if (theirNotes.kind !== "page" || !theirNotes.rows[0]) throw new Error("Missing authorized note.");
        const original = theirNotes.rows[0];
        expect(original.editable).toBe(false);
        const refused = await other.send({
          op: "ocw.db.update",
          alias: "notes",
          id: original.id,
          version: original.version,
          values: { note: "Unowned change" },
          unset: [],
        });
        expect(refused.status()).toBe(404);
        expect((await refused.text()).includes("Call the site supervisor")).toBe(false);
        await other.close();
        await proposeReport(owner.page, author.frame, "Prepared by the facilities lead");
        await captureApp(owner.page, "save-confirm", theme);
        await proposeReport(reader.page, peer.frame, "Awaiting the maintenance checklist");
        const race = await raceChanges(owner.page, reader.page, "ocw.db.update");
        expect(race.error).toEqual({ kind: "error", code: "conflict" });
        expect(race.saved).toEqual({ kind: "saved", id: row.id, version: 2 });
        const latest =
          race.winner === reader.page
            ? "Awaiting the maintenance checklist"
            : "Prepared by the facilities lead";
        await race.loser.getByRole("button", { name: "Review latest" }).click();
        const compare = race.loser.getByRole("dialog", { name: "Someone saved changes first." });
        await expect(compare).toContainText("Latest · " + latest);
        await expect(compare).toContainText("Your entry · ");
        await captureApp(race.loser, "conflict", theme);
        await compare
          .getByRole("button", { name: "Close", exact: true })
          .filter({ hasText: "Close" })
          .click();
        const verify = await appClient(reader, scope);
        const live = await verify.run({ op: "ocw.db.get", alias: "visits", id: row.id });
        expect(live).toMatchObject({ kind: "page", rows: [{ version: 2, values: { report: latest } }] });
        await verify.close();
        await expect.poll(() => observed(peer.mountId)).toEqual([1, 2]);
        await readExport(race.winner, theme === "light" && info.project.name === "desktop");
        test.info().annotations.push({ type: "mini-app-control", description: "ordered-cas" });
      } finally {
        await w.close();
      }
    },
  );

  test("preserves one final row slot and a safe recovery in " + theme, async ({ browser }, info) => {
    test.setTimeout(420_000);
    const w = await startAppWorkspace(browser, info.project.name, theme);
    try {
      const { reader, owner } = w;
      const details = await publishFor(w, inspectionExample);
      const scope = details.summary.scope;
      await arrangeRows(owner, scope, miniAppLimits.rows - 1);
      const author = await openPanel(owner, details);
      const peer = await openPanel(reader, details);
      await proposeNote(author.frame, owner.page, "Book the last visit");
      await proposeNote(peer.frame, reader.page, "Schedule a follow-up");
      const race = await raceChanges(owner.page, reader.page, "ocw.db.create");
      expect(race.error).toEqual({ kind: "error", code: "quota" });
      const client = await appClient(owner, scope);
      const page = await client.run({
        op: "ocw.db.query",
        alias: "visits",
        query: { count: true, limit: 1 },
      });
      expect(page).toMatchObject({ kind: "page", count: miniAppLimits.rows - 1 });
      const notes = await client.run({ op: "ocw.db.query", alias: "notes", query: {} });
      if (notes.kind !== "page") throw new Error("Expected a follow-up projection.");
      expect(notes.rows).toHaveLength(1);
      expect(notes.rows[0]?.id).toBe(race.saved.id);
      await client.close();
      await expect(
        race.loser.getByRole("alert").filter({ hasText: "This change exceeds the app limit." }),
      ).toBeVisible();
      await captureApp(race.loser, "quota", theme);
      await race.loser.getByRole("button", { name: "Edit entry" }).click();
      await expect(race.loser.getByRole("button", { name: "Edit entry" })).toHaveCount(0);
      test.info().annotations.push({ type: "mini-app-control", description: "quota-boundary" });
    } finally {
      await w.close();
    }
  });
}

test("personal follow-ups stay private on every fresh mount", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const w = await startAppWorkspace(browser, info.project.name);
  try {
    const source = structuredClone(inspectionExample);
    source.manifest.collections[1]!.mode = "personal";
    const details = await publishFor(w, source);
    const one = await openPanel(w.owner, details);
    const other = await openPanel(w.reader, details);
    await saveNote(one.frame, w.owner.page, "Private appointment");
    await saveNote(other.frame, w.reader.page, "Independent appointment");
    const client = await appClient(w.reader, details.summary.scope);
    const entries = await client.run({ op: "ocw.db.query", alias: "notes", query: {} });
    if (entries.kind !== "page") throw new Error("Missing the actor's projection.");
    expect(entries.rows.map((row) => row.values.note)).toEqual(["Independent appointment"]);
    await client.close();
    await expect(other.frame.locator("body")).not.toContainText("Private appointment");
    await expect(one.frame.locator("body")).not.toContainText("Independent appointment");
    test.info().annotations.push({ type: "mini-app-control", description: "personal-scope" });
  } finally {
    await w.close();
  }
});
