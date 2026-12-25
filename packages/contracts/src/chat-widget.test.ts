import { expect, it } from "vitest";
import { messageRows, readWidget } from "./chat-widget";

const wrap = (value: unknown) => `\x60\x60\x60ocw-widget\n${JSON.stringify(value)}\n\x60\x60\x60`;
const work = { source: "requests", person: "Álex", days: 30, views: ["summary", "status", "trend"] };
it("accepts only a single bounded read-only recipe", () => {
  expect(readWidget(wrap(work))).toEqual(work);
  for (const value of [
    { ...work, action: "send" },
    { ...work, url: "https://example.org" },
    { ...work, days: -1 },
    { ...work, views: ["summary", "summary"] },
    { ...work, views: [] },
    { ...work, person: "<img>" },
    { ...work, rows: [42] },
  ])
    expect(readWidget(wrap(value))).toBeNull();
  for (const text of [
    wrap(work) + wrap(work),
    `before${wrap(work)}`,
    `${wrap(work)}\nAviso para A: text`,
    "\x60\x60\x60ocw-widget\n{",
  ])
    expect(readWidget(text)).toBeNull();
});
it("derives signed values from literal, unique source points with consistent units", () => {
  const prompt = "Dibuja enero 18,5 %, febrero -2 %, marzo 0 %";
  expect(messageRows(prompt, ["enero 18,5 %", "febrero -2 %", "marzo 0 %"])).toEqual({
    unit: "%",
    rows: [
      { label: "enero", value: 18.5 },
      { label: "febrero", value: -2 },
      { label: "marzo", value: 0 },
    ],
  });
  for (const points of [
    ["enero 18"],
    ["enero 18,5"],
    ["febrero 2 %"],
    ["enero 19 %"],
    ["enero 18,5 %", "enero 18,5 %"],
    ["nero 18,5 %"],
  ])
    expect(messageRows(prompt, points)).toBeNull();
  expect(messageRows("Q1: 420, Q2: 83", ["Q1: 42"])).toBeNull();
  expect(messageRows("Ventas 5 €, Gastos 8 %", ["Ventas 5 €", "Gastos 8 %"])).toBeNull();
  expect(messageRows("Enero 22, Enero 32", ["Enero 22"])).toBeNull();
});
