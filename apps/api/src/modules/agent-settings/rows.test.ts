import { describe, expect, it } from "vitest";
import { distinctNames, fitsOneCard, reviewRows, type SettingsFact } from "./rows";

const fact = (over: Partial<SettingsFact> = {}): SettingsFact => ({
  key: "group:1",
  label: "Group: Spain",
  parts: [
    ["Name", "Spain"],
    ["Currency", "EUR"],
    ["Route", ""],
  ],
  ...over,
});

describe("what a settings card says", () => {
  it("shows only what moves, before and after", () => {
    expect(reviewRows([fact()], [fact()])).toEqual([]);
    expect(
      reviewRows(
        [fact()],
        [
          fact({
            parts: [
              ["Currency", "USD"],
              ["Route", "Direct"],
            ],
          }),
        ],
      ),
    ).toEqual([{ label: "Group: Spain", value: "Currency: EUR → USD · Route: none → Direct" }]);
  });

  it("says new, removed and every item of a list", () => {
    expect(reviewRows([], [fact({ items: ["2031-01-01 New Year"] })])).toEqual([
      { label: "Group: Spain", value: "New · Currency: EUR · + 2031-01-01 New Year" },
    ]);
    expect(reviewRows([fact({ items: ["a"] })], [fact({ items: ["b"] })])).toEqual([
      { label: "Group: Spain", value: "+ b · Remove a" },
    ]);
    expect(reviewRows([fact()], [])).toEqual([{ label: "Group: Spain", value: "Removed" }]);
  });

  it("never drops or shortens a value: it takes more rows, and too many rows do not fit a card", () => {
    const items = Array.from({ length: 100 }, (_, i) => `day ${i} ${"x".repeat(60)}`);
    const rows = reviewRows([fact({ items: [] })], [fact({ label: "H".repeat(90), items })]);
    const text = rows.map((r) => r.value).join(" ");
    for (const item of items) expect(text).toContain(item);
    for (const row of rows) {
      expect(row.label.length).toBeLessThanOrEqual(60);
      expect(row.value.length).toBeLessThanOrEqual(500);
    }
    expect(fitsOneCard(rows)).toBe(false);
    const long = reviewRows([fact({ items: [] })], [fact({ items: ["y".repeat(1100)] })]);
    expect(long.map((r) => r.value).join("")).toContain("y".repeat(400));
    expect(long.reduce((n, r) => n + (r.value.match(/y/g)?.length ?? 0), 0)).toBe(1100);
  });

  it("compares what a value stands for, not its name: two people with one name are a change, a rename is not", () => {
    const payer = (name: string, id: string) => fact({ parts: [["Payer", name, id]] });
    expect(reviewRows([payer("Ada", "1")], [payer("Ada", "2")])).toEqual([
      { label: "Group: Spain", value: "Payer: Ada → a different one, also called Ada" },
    ]);
    expect(reviewRows([payer("Ada", "1")], [payer("Ada Fernhill", "1")])).toEqual([]);
    const days = (who: string, value: string) =>
      fact({ parts: [[`${who}, days`, value, undefined, "group-1:days"]] });
    expect(reviewRows([days("Spain (2)", "22")], [days("Spain", "22")])).toEqual([]);
    expect(reviewRows([days("Spain (2)", "22")], [days("Spain", "23")])[0]?.value).toBe(
      "Spain, days: 22 → 23",
    );
    expect(
      distinctNames([
        { id: "c", name: "Ada" },
        { id: "b", name: "Spain" },
        { id: "a", name: "Ada" },
      ]),
    ).toEqual(
      new Map([
        ["a", "Ada"],
        ["b", "Spain"],
        ["c", "Ada (2)"],
      ]),
    );
  });

  it("says the new order of a list whose order counts, only when it moved", () => {
    const list = (...items: string[]) => fact({ items, ordered: true });
    expect(reviewRows([list("a", "b")], [list("b", "a")])).toEqual([
      { label: "Group: Spain", value: "Order: b, a" },
    ]);
    expect(reviewRows([list("a", "b")], [list("a", "b", "c")])).toEqual([
      { label: "Group: Spain", value: "+ c" },
    ]);
    expect(reviewRows([list("a", "b")], [list("c", "a", "b")])).toEqual([
      { label: "Group: Spain", value: "+ c · Order: c, a, b" },
    ]);
  });

  it("says in full a name its label had to shorten", () => {
    const label = `Group: ${"N".repeat(80)}`;
    for (const rows of [
      reviewRows([], [fact({ label })]),
      reviewRows([fact({ label })], []),
      reviewRows([fact({ label })], [fact({ label, parts: [["Currency", "USD"]] })]),
    ])
      expect(rows[0]?.value).toContain(label);
  });
});
