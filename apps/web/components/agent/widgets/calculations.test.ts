import { expect, it } from "vitest";
import { aligned, measures, project } from "./calculations";
import { emailLink } from "./mail";

const series = {
  name: "Sales",
  unit: "€",
  rows: [
    { label: "Jan", value: 60 },
    { label: "Feb", value: 40 },
  ],
};
const costs = {
  ...series,
  name: "Costs",
  rows: [
    { label: "Jan", value: 20 },
    { label: "Feb", value: 30 },
  ],
};
it("computes reported measures and fixed-cost scenarios without mutating input", () => {
  expect(measures(series)).toEqual({
    sum: 100,
    mean: 50,
    min: 40,
    max: 60,
    first: 60,
    last: 40,
    change: -20,
    count: 2,
  });
  expect(project(series, 10, 20, costs)).toMatchObject({ total: 132, delta: 32, profit: 82 });
  expect(project(series, -100, 0, costs)?.margin).toBeNull();
  expect(project(series, 10, 0, { ...costs, unit: "$" })).toBeNull();
  expect(project({ ...series, unit: "%" }, 5, 0)).toBeNull();
  expect(aligned(series, { ...costs, rows: [...costs.rows].reverse() })).toBe(false);
});
it("uses a single encoded address and keeps body text out of mail headers", () => {
  const draft = { to: "a+work@example.test", subject: "Hi & bcc=friend", body: "A\n&cc=other" };
  expect(emailLink(draft)).toBe(
    "mailto:a%2Bwork@example.test?subject=Hi%20%26%20bcc%3Dfriend&body=A%0D%0A%26cc%3Dother",
  );
  expect(emailLink({ ...draft, to: "" })).toBeNull();
  expect(emailLink({ ...draft, subject: "x\rbcc:x" })).toBeNull();
  expect(emailLink({ ...draft, body: "\ud800" })).toBeNull();
});
