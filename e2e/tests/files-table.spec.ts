import { expect, test } from "@playwright/test";
import { ENCRYPTED_WORKBOOK, workbookBytes } from "../../apps/api/src/testing-xlsx.ts";
import { ensureMember, openAs } from "../support/actors";
import { captureThemes, member, savedText, workspace } from "../support/files-activity";

const spreadsheet = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

test("Files opens only your workbook and keeps sorting, filtering and source edits in one viewer", async ({
  browser,
}) => {
  test.setTimeout(200_000);
  const space = await workspace(browser, "tables");
  const { open, page } = space;
  const field = (id: string) => page.getByTestId(id);
  const grid = field("table-grid");
  try {
    const rows = Array.from({ length: 4312 }, (_, i) => [
      i % 90 === 0
        ? "Café de los Andes"
        : ["Brisa Norte", "Mercado Río", "Luna Textiles", "Sol Studio", "Punto Azul"][i % 5]!,
      14000 + i,
      "2026-11-" + String((i % 28) + 1).padStart(2, "0"),
      ["Sales", "Accounts", "Design"][i % 3]!,
      Math.round((((i * 1647) % 14301) + 100) * 1.08),
      i % 7 === 0 ? "Due" : "Paid",
    ]);
    const book = await workbookBytes({
      sheets: [
        { name: "Sales", rows: [["Client", "Invoice", "Date", "Team", "Amount", "Status"], ...rows] },
        {
          name: "Costs",
          rows: [
            ["Supplier", "Total"],
            ["Brisa", 245],
          ],
        },
        {
          name: "Tax",
          rows: [
            ["Region", "Rate"],
            ["North", 0.19],
          ],
        },
        { name: "Totals", rows: [["Sales"], [{ formula: "SUM(Sales!E2:E4313)", result: 4063012 }]] },
        {
          name: "Rates",
          rows: [
            ["Country", "Rate"],
            ["CO", 1.01],
          ],
          state: "hidden",
        },
      ],
    });
    const { url } = await open({
      name: "Monthly sales.xlsx",
      bytes: Buffer.from(book),
      contentType: spreadsheet,
    });
    await expect(grid).toBeVisible({ timeout: 30000 });
    await expect(field("table-sheet")).toHaveCount(4);
    await expect(field("table-header-switch")).toHaveAttribute("aria-checked", "true");
    const sort = field("table-sort").nth(1);
    await sort.click();
    await sort.click();
    await expect(sort.locator("..")).toHaveAttribute("aria-sort", "descending");
    await expect(field("table-pager")).toContainText("Page 1 of 44");
    await captureThemes(page, "table-book");
    await field("table-pager").getByRole("button", { name: "Next" }).click();
    await expect(field("table-pager")).toContainText("Page 2 of 44");
    await field("table-filter").fill("café");
    await expect(field("table-count")).toHaveText("48 of 4,312 rows");
    await expect(grid.locator("mark").first()).toHaveText("Café");
    if (space.project === "desktop") {
      await grid.getByRole("gridcell").first().press("Enter");
      await expect(field("table-cell-popover")).toBeVisible();
    }
    await captureThemes(page, "table-filter");
    await page.keyboard.press("Escape");
    await field("table-filter").fill("");
    await field("table-show-hidden").click();
    const hidden = field("table-sheet").last();
    await expect(hidden).toHaveAttribute("data-hidden", "true");
    await hidden.click();
    await expect(grid).toContainText("Country");
    await expect(field("table-count")).toHaveText("1 row");
    await captureThemes(page, "table-hidden-sheets");
    await field("table-show-hidden").click();
    await field("table-header-switch").click();
    await expect(field("table-sort").first()).toHaveText("A");
    await expect(grid.getByRole("gridcell").first()).toHaveText("Client");
    await captureThemes(page, "table-header-off");

    const csv =
      "Client;Region;Amount\nCafé de los Andes;South;1.045,40\nMercado Río;East;754,75\nPunto Azul;North;651,30\n";
    await open(savedText("Receipts.csv", csv, "text/csv"));
    await expect(grid).toContainText("1.045,40");
    await field("file-mode-source").click();
    await expect(field("file-mode-table")).toBeVisible();
    await expect(field("file-mode-edit")).toBeVisible();
    await captureThemes(page, "table-csv-source");
    await field("file-mode-table").click();
    await expect(grid).toBeVisible();
    await open(savedText("Draft.csv", 'Client,Rate\n"Unclosed,0.85', "text/csv"));
    await expect(field("table-parse-error")).toContainText("line 2");
    await field("table-parse-error").getByRole("button").click();
    await expect(grid).toBeVisible();

    const columns = Array.from({ length: 202 }, (_, i) => "Store " + (i + 1)).join(",");
    await open(
      savedText(
        "All stores.csv",
        columns +
          "\n" +
          ["148", "171", "193", "201", "232"].map((n) => (n + ",").repeat(200) + n).join("\n") +
          "\n" +
          "9".repeat(1_050_000),
        "text/csv",
      ),
    );
    await expect(field("table-truncated")).toContainText("200 columns", { timeout: 20000 });
    await captureThemes(page, "table-truncated");

    await open({ name: "Encrypted.xlsx", bytes: Buffer.from(ENCRYPTED_WORKBOOK), contentType: spreadsheet });
    await expect(page.getByText(/protected with a password/)).toBeVisible({ timeout: 15000 });
    await expect(field("table-download")).toBeVisible();
    await captureThemes(page, "table-protected");

    const mia = member("table-reader", "Mia Luna");
    await ensureMember(space.admin, mia, "standard");
    const reader = await openAs(browser, mia, space.project);
    try {
      await reader.page.goto(url);
      await expect(reader.page.getByTestId("app-shell")).toBeVisible();
      await expect(reader.page.getByText("Monthly sales.xlsx")).toHaveCount(0);
      await expect(reader.page.getByTestId("table-grid")).toHaveCount(0);
    } finally {
      await reader.context.close();
    }
  } finally {
    await space.close();
  }
});
