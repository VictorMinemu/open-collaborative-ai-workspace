import { describe, expect, it } from "vitest";
import { columnName, cycleSort, detectHeader, displayRows, markMatch, rowsAsTsv } from "./table-model";

const rows = [
  ["Name", "Fee"],
  ["Café", "100"],
  ["B", "2"],
  ["Café", "10"],
];
describe("the Files table page", () => {
  it("cycles numeric and date sorts and restores source order", () => {
    const asc = cycleSort(null, 1);
    const desc = cycleSort(asc, 1);
    expect(cycleSort(desc, 1)).toBeNull();
    expect(cycleSort(desc, 0)).toEqual({ column: 0, direction: "ascending" });
    const options = { header: true, page: 0, filter: "" };
    expect(displayRows(rows, { ...options, sort: asc }).page.map((r) => r.number)).toEqual([3, 4, 2]);
    expect(displayRows(rows, { ...options, sort: desc }).page.map((r) => r.number)).toEqual([2, 4, 3]);
    expect(
      displayRows(
        [
          ["Name", "Date"],
          ["later", "2025-03-01"],
          ["first", "2024-12-01"],
        ],
        { ...options, sort: asc },
      ).page[0]?.number,
    ).toBe(3);
  });
  it("finds, marks and counts accented matches, with the source row numbers and a header switch", () => {
    expect(detectHeader(rows)).toBe(true);
    expect(
      detectHeader([
        ["1", "2"],
        ["3", "4"],
      ]),
    ).toBe(false);
    const view = displayRows(rows, { header: true, page: 0, filter: "cafe", sort: null });
    expect(view.count).toBe("2 of 3 rows");
    expect(markMatch("El café", "CAFE")).toEqual(["El ", "café", ""]);
    expect(rowsAsTsv(view.page)).toBe("Café\t100\nCafé\t10");
    expect(displayRows(rows, { header: false, page: 0, filter: "", sort: null }).page[0]?.number).toBe(1);
    expect(columnName(26)).toBe("AA");
  });
  it("shows at most a hundred rows and clamps the page after filtering", () => {
    const rows = Array.from({ length: 4312 }, (_, i) => [i < 48 ? "café" : "B", String(i)]);
    const view = displayRows(rows, { header: false, page: 42, filter: "CAFÉ", sort: null });
    expect(view.page).toHaveLength(48);
    expect(view.count).toBe("48 of 4,312 rows");
    expect(displayRows(rows, { header: false, page: 2, filter: "", sort: null }).page).toHaveLength(100);
  });
});
