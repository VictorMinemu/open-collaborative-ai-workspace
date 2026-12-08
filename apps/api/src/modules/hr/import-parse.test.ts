import { describe, expect, it } from "vitest";
import { workbookBytes } from "../../testing-xlsx";
import { hrParsesInFlight, parseWorkbook } from "./import-parse";

/**
 * 07.21 (HRO-04, D-25, PD-01, PD-12, ASVS V12): an uploaded workbook is read only inside a bounded child process
 * (exceljs in-memory load, no formula ever evaluated) and comes back as strings, or as one fixed code.
 */

describe("parseWorkbook", () => {
  it("reads a workbook written with exceljs back as strings through the child", async () => {
    const bytes = await workbookBytes({
      sheets: [
        {
          name: "People",
          rows: [
            ["Name", "Start", "Monthly"],
            ["Lina Sol", new Date(Date.UTC(2025, 2, 1)), 1180.5],
          ],
        },
      ],
    });
    expect(await parseWorkbook(bytes)).toEqual({
      ok: true,
      workbook: {
        sheets: [
          {
            name: "People",
            headers: ["Name", "Start", "Monthly"],
            rows: [["Lina Sol", "2025-03-01", "1180.5"]],
          },
        ],
      },
    });
    expect(hrParsesInFlight()).toBe(0);
  });
});
