import { renderToStaticMarkup as render } from "react-dom/server";
import { expect, it } from "vitest";
import { Allowance, eur, micros, windowLabel } from "./schedule-limits";

it("converts only exact positive amounts without binary rounding", () => {
  for (const amount of ["0.000001", "999999.199999", "0.10", "1", "1000000"])
    expect(micros(eur(micros(amount)!))).toBe(micros(amount));
  expect(micros("0.000001")).toBe(1);
  expect(micros("3.759")).toBe(3759000);
  for (const invalid of ["", "0", "-2", "1e3", "1.0000001", "0,01", "1000000.000001"])
    expect(micros(invalid)).toBeNull();
});
it("shows the server decision, overnight windows, holds and the next opening independently of local DST", () => {
  expect(windowLabel({ day: 6, start: "22:00", end: "04:00" })).toContain("overnight");
  const empty = render(<Allowance data={{ available: false, canEnable: false }} />);
  expect(empty).toContain("No verified price");
  expect(empty).not.toContain("Enable automatic replies");
  const data = {
    available: true as const,
    canEnable: false,
    open: false,
    next: "2026-03-29T01:00:00Z",
    day: "2026-03-28",
    zone: "Europe/Madrid",
    tariffRevision: 1,
    providerRevision: "fake",
    spent: 11,
    held: 15921,
    remaining: 0,
    admitted: 1,
    remainingCount: 3,
  };
  const html = render(<Allowance data={data} />);
  for (const label of ["Next opening", "Europe/Madrid", "Held", "0.015921", "Budget exhausted"])
    expect(html).toContain(label);
});
