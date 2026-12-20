import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { ReviewChoice, reviewChoiceLabel, reviewChoices } from "./review-receipt";

const option = (name: string) => ({ id: randomUUID(), name });
const key = (value: string) => value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");

it("reserves visible names before adding a description to an ambiguous recipient", () => {
  const rows = [option("Morgan"), option("MORGAN"), option("Morgan · Team"), option("Ｍorgan · Team （2）")];
  const labels = reviewChoices(rows, () => "Team");
  expect(labels.map((choice) => ReviewChoice.parse(choice).id)).toEqual(rows.map((row) => row.id));
  expect(new Set(labels.map((choice) => key(reviewChoiceLabel(choice)))).size).toBe(rows.length);
  expect(labels.slice(2)).toEqual(rows.slice(2));
  expect(labels.map(reviewChoiceLabel)).toEqual([
    "Morgan · Team (3)",
    "MORGAN · Team (4)",
    "Morgan · Team",
    "Ｍorgan · Team （2）",
  ]);
});

it("checks other visible labels and labels already generated in this exact list", () => {
  const rows = [option("Sam"), option("Sam"), option("Sam")];
  const details = ["Editor", "Editor (2)", "Editor"];
  const labels = reviewChoices(rows, (row) => details[rows.indexOf(row)] ?? "", ["sam · editor (3)"]);
  expect(labels.map(reviewChoiceLabel)).toEqual(["Sam · Editor", "Sam · Editor (2)", "Sam · Editor (4)"]);
  expect(reviewChoices(rows.slice(0, 1), () => "Editor")).toEqual(rows.slice(0, 1));
});
